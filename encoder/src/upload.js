'use strict';

// Выгрузка профиля на CDN: rsync в <tmpDir>/<hls_id>.<profile>.<rand>/, затем ssh-команда finalize,
// которая на CDN атомарно переносит папку в /srv/hls/<hls_id>/<profile>/ (сторона CDN — T1, infra/cdn/).
// Задание «звук» (§18) — то же для папок xN/: <hls_id>.<profile>.a<rand>/, затем finalize-audio.
// Режим local — то же самое в локальную папку (проверка без CDN и без rsync).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { run, lastLine } = require('./proc');

function sshOpts(u) {
  // ключ CDN — только из known_hosts (его кладёт install.sh): незнакомый или сменившийся хост — отказ, а не доверие
  const o = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=30'];
  if (u.sshKey) o.push('-i', u.sshKey);
  if (u.sshPort) o.push('-p', String(u.sshPort));
  return o;
}

const q = (s) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);

function fill(tpl, vars) {
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}

function tmpName(hlsId, profile) {
  return `${hlsId}.${profile}.${crypto.randomBytes(4).toString('hex')}`;
}

/** Временная папка задания «звук»: <hls_id>.<profile>.a<rand> (§18). */
function audioTmpName(hlsId, profile) {
  return `${hlsId}.${profile}.a${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Путь назначения rsync. Он считается от корня rrsync у hls-upload (на CDN это уже /srv/hls/.tmp/),
 * поэтому по умолчанию — просто имя папки; «.tmp/<имя>» дал бы /srv/hls/.tmp/.tmp/<имя> и rsync exit 11.
 */
function rsyncTarget(tmpDir, name) {
  const base = String(tmpDir || '').replace(/^(\.\/)+|\/+$/g, '');
  return base && base !== '.' ? `${base}/${name}` : name;
}

/**
 * Строка rsync --info=progress2: «  1,234,567,890  45%   11.20MB/s    0:01:23  (xfr#3, to-chk=2/9)».
 * → { progress: 0..1, eta_s, speed } или null. Время в строке — оставшееся (в последней, 100%, — затраченное).
 */
function parseRsyncProgress(line) {
  const m = /^\s*[\d,.]+\s+(\d{1,3})%\s+(\S+\/s)\s+(\d+):(\d\d):(\d\d)/.exec(String(line || ''));
  if (!m) return null;
  const pct = Math.min(100, Number(m[1]));
  return { progress: pct / 100, eta_s: pct >= 100 ? 0 : Number(m[3]) * 3600 + Number(m[4]) * 60 + Number(m[5]), speed: m[2] };
}

// Коды rsync, после которых имеет смысл повторить: 10 — сокет, 12 — оборван поток (в т. ч. rrsync занят другим сеансом),
// 30 — тайм-аут, 35 — тайм-аут соединения, 255 — ssh не соединился
// запуск rsync/ssh; тесты подменяют (_setRun)
let runImpl = run;
const _setRun = (f) => { runImpl = f || run; };

const RSYNC_NET_CODES = new Set([10, 12, 30, 35, 255]);

const pause = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const onAbort = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** Файлы и папки внутри dir (пути через «/», относительно dir); у файлов — размер. Ссылки и прочее пропускаются. */
function listTree(dir) {
  const files = [];
  const dirs = [];
  const walk = (rel) => {
    for (const ent of fs.readdirSync(rel ? path.join(dir, rel) : dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) { dirs.push(r); walk(r); } else if (ent.isFile()) files.push({ path: r, size: fs.statSync(path.join(dir, r)).size });
    }
  };
  walk('');
  return { files, dirs };
}

/**
 * Делит файлы на n частей близкого объёма: от крупных к мелким, каждый — в самую лёгкую часть.
 * → [{ files: [путь], bytes }], без пустых частей (файлов меньше n — частей меньше).
 */
function splitParts(files, n) {
  const parts = Array.from({ length: Math.max(1, Math.min(n, files.length)) }, () => ({ files: [], bytes: 0 }));
  const sorted = [...files].sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const f of sorted) {
    let p = parts[0];
    for (const x of parts) if (x.bytes < p.bytes) p = x;
    p.files.push(f.path);
    p.bytes += f.size;
  }
  return parts.filter((p) => p.files.length);
}

/** rsync содержимого srcDir в <name>/ и ssh-команда cmdTpl; ответ CDN — «ok <hls_id>/<profile> <байт>». */
async function rsyncFinalize(cfg, srcDir, name, cmdTpl, hlsId, profile, { signal, log, onProgress }) {
  const u = cfg.upload;
  const tmp = rsyncTarget(u.tmpDir, name);
  const e = [u.sshBin, ...sshOpts(u)].map(q).join(' ');
  // cwd = папка профиля, источник «./»: без букв дисков (cwRsync/MSYS иначе принимают «C:» за хост).
  // --info=progress2 — общий прогресс по всем файлам (для админки); --no-inc-recursive — общий объём известен сразу.
  // --timeout: без данных дольше этого обе стороны выходят. Без него приёмник на CDN после оборванной выгрузки (перезапуск
  // воркера, обрыв сети) ждал вечно и держал место: все следующие подключения падали с exit 12 (23.11, до kill на CDN)
  const io = Math.max(30, Number(u.ioTimeoutS ?? 120));
  const base = ['-a', '--partial', `--timeout=${io}`, '--chmod=D755,F644', '--info=progress2', '--no-inc-recursive', '-e', e];
  const dest = `${u.ssh}:${tmp}/`;

  // Несколько потоков (SM_UPLOAD_STREAMS): одно соединение до CDN упирается в ~40–55 Мбит/с, несколько — складываются
  // (vast → CDN 25.11: 1 поток 51, 4 — 146, 8 — 174 Мбит/с). Файлы делятся на части близкого объёма, каждая — свой rsync
  // со списком на stdin (--files-from=- --from0, пути относительно «./») в одну и ту же папку; rrsync на CDN без блокировки
  // (-no-lock), поэтому одновременные сеансы не мешают друг другу. Перед параллельной выгрузкой создаём дерево папок одним
  // быстрым rsync (0 байт), иначе два rsync одновременно делают mkdir одной папки и падают с EEXIST (exit 11).
  const streams = Math.max(1, Math.floor(Number(u.streams ?? 1)) || 1);
  let jobs;
  let dirsJob = null;
  if (streams > 1) {
    const { files, dirs } = listTree(srcDir);
    const parts = splitParts(files, streams);
    if (parts.length > 1) {
      dirsJob = {
        label: 'dirs', bytes: 0,
        args: [...base, '--files-from=-', '--from0', './', dest], input: ['.', ...dirs].join('\0') + '\0'
      };
      jobs = parts.map((p, k) => ({
        label: `${k + 1}/${parts.length}`, bytes: p.bytes,
        args: [...base, '--files-from=-', '--from0', './', dest], input: p.files.join('\0') + '\0'
      }));
    }
  }
  if (!jobs) jobs = [{ label: '', bytes: 1, args: [...base, './', dest], input: undefined }];

  // общий прогресс — по объёму частей; оставшееся время — у самой долгой
  const total = jobs.reduce((s, j) => s + j.bytes, 0) || 1;
  const prog = jobs.map(() => ({ progress: 0, eta_s: 0 }));
  const report = (k, p) => {
    prog[k] = p;
    if (!onProgress) return;
    if (jobs.length === 1) return onProgress(p);
    onProgress({
      progress: jobs.reduce((s, j, i) => s + j.bytes * prog[i].progress, 0) / total,
      eta_s: Math.max(...prog.map((x) => x.eta_s)), speed: p.speed
    });
  };

  // Сетевой сбой (обрыв, тайм-аут, ssh, занятый rrsync) — повтор в ту же папку: --partial докачивает с места обрыва,
  // закодированное не пропадает (раньше задание падало и фильм кодировался заново). У каждой части — свои повторы.
  // Одна часть не вышла — остальные останавливаются (ctl), задание падает целиком, как раньше.
  const attempts = Math.max(1, Number(u.retries ?? 3) + 1);
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  if (signal?.aborted) ctl.abort(); else signal?.addEventListener('abort', stop, { once: true });
  const runPart = async (job, k) => {
    const tag = job.label ? ` [${job.label}]` : '';
    for (let i = 1; ; i++) {
      log?.info(`[upload] rsync${tag} → ${dest}${i > 1 ? ` (попытка ${i} из ${attempts})` : ''}`);
      const r = await runImpl(u.rsyncBin, job.args, {
        cwd: srcDir, signal: ctl.signal, input: job.input,
        onLine: k >= 0 ? (line) => { const p = parseRsyncProgress(line); if (p) report(k, p); } : undefined
      });
      if (r.code === 0) return;
      const msg = `rsync exit ${r.code}: ${lastLine(r.stderr)}`;
      if (ctl.signal.aborted || i >= attempts || !RSYNC_NET_CODES.has(r.code)) throw new Error(msg);
      const wait = Number(u.retryDelayS ?? 15) * i;
      log?.warn(`[upload]${tag} ${msg} — повтор через ${wait} с`);
      await pause(wait * 1000, ctl.signal);
    }
  };
  if (jobs.length > 1) log?.info(`[upload] ${jobs.length} потока(ов) rsync, ${jobs.map((j) => `${(j.bytes / 1e9).toFixed(2)} ГБ`).join(' + ')}`);
  let firstErr = null; // первая настоящая причина, а не «убит» у остановленных следом соседей
  try {
    if (dirsJob) await runPart(dirsJob, -1);
    await Promise.allSettled(jobs.map((j, k) => runPart(j, k).catch((err) => { firstErr ??= err; ctl.abort(); })));
    if (firstErr) throw firstErr;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  const cmd = fill(cmdTpl, { tmp, name, hls_id: hlsId, profile });
  log?.info(`[upload] ssh ${u.ssh} ${cmd}`);
  const f = await runImpl(u.sshBin, [...sshOpts(u), '--', u.ssh, cmd], { signal, timeoutMs: 10 * 60 * 1000 });
  if (f.code !== 0) throw new Error(`finalize exit ${f.code}: ${lastLine(f.stderr)}`);
  // CDN (infra/cdn/bin/hls-finalize) отвечает «ok <hls_id>/<profile> <байт>»
  const answer = lastLine(f.stdout);
  if (!checkAnswer(answer, hlsId, profile)) throw new Error(`finalize: неожиданный ответ «${answer}»`);
  return { tmp };
}

/** «ok <hls_id>/<profile>» целым словом (не префикс другого профиля), дальше — байты. */
function checkAnswer(answer, hlsId, profile) {
  const head = `ok ${hlsId}/${profile}`;
  return answer === head || answer.startsWith(`${head} `);
}

function uploadRsync(cfg, srcDir, hlsId, profile, opts) {
  // opts.name — та же папка на CDN при повторе сохранённого задания (src/ready.js): rsync --partial докачивает
  return rsyncFinalize(cfg, srcDir, opts.name || tmpName(hlsId, profile), cfg.upload.finalizeCmd, hlsId, profile, opts);
}

/**
 * Задание «звук» (§18): в <hls_id>.<profile>.a<rand>/ — только папки xN/, затем finalize-audio <имя>.
 * srcDir — папка профиля в work, в ней ничего, кроме dirs, быть не должно.
 */
function uploadAudioRsync(cfg, srcDir, hlsId, profile, opts) {
  return rsyncFinalize(cfg, srcDir, audioTmpName(hlsId, profile), cfg.upload.finalizeAudioCmd, hlsId, profile, opts);
}

/** Эмуляция CDN в папке: <localDir>/.tmp/<name>/ → <localDir>/<hls_id>/<profile>/. */
async function uploadLocal(cfg, srcDir, hlsId, profile, { log }) {
  const root = cfg.upload.localDir;
  const name = tmpName(hlsId, profile);
  const tmp = path.join(root, '.tmp', name);
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.cpSync(srcDir, tmp, { recursive: true });
  const target = path.join(root, hlsId, profile);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) {
    const old = `${tmp}.old`;
    fs.renameSync(target, old);
    fs.renameSync(tmp, target);
    fs.rmSync(old, { recursive: true, force: true });
  } else {
    fs.renameSync(tmp, target);
  }
  log?.info(`[upload] local → ${target}`);
  return { tmp: name, target };
}

/** Эмуляция finalize-audio: каждая <localDir>/.tmp/<name>/xN/ → <localDir>/<hls_id>/<profile>/xN/ с заменой. */
async function uploadAudioLocal(cfg, srcDir, hlsId, profile, dirs, { log }) {
  const root = cfg.upload.localDir;
  const name = audioTmpName(hlsId, profile);
  const tmp = path.join(root, '.tmp', name);
  fs.mkdirSync(tmp, { recursive: true });
  for (const d of dirs) fs.cpSync(path.join(srcDir, d), path.join(tmp, d), { recursive: true });
  const profDir = path.join(root, hlsId, profile);
  fs.mkdirSync(profDir, { recursive: true });
  for (const d of dirs) {
    const target = path.join(profDir, d);
    if (fs.existsSync(target)) {
      const old = path.join(tmp, `${d}.old`);
      fs.renameSync(target, old);
      fs.renameSync(path.join(tmp, d), target);
      fs.rmSync(old, { recursive: true, force: true });
    } else {
      fs.renameSync(path.join(tmp, d), target);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  log?.info(`[upload] local → ${profDir} ${dirs.join(' ')}`);
  return { tmp: name, target: profDir };
}

function upload(cfg, srcDir, hlsId, profile, opts = {}) {
  if (cfg.upload.mode === 'local') return uploadLocal(cfg, srcDir, hlsId, profile, opts);
  return uploadRsync(cfg, srcDir, hlsId, profile, opts);
}

/** Выгрузка папок xN/ задания «звук»; dirs — список xN, кроме них в srcDir ничего нет. */
function uploadAudio(cfg, srcDir, hlsId, profile, dirs, opts = {}) {
  const extra = fs.readdirSync(srcDir).filter((e) => !dirs.includes(e));
  if (extra.length) throw new Error(`в папке выгрузки лишнее: ${extra.join(', ')}`);
  if (cfg.upload.mode === 'local') return uploadAudioLocal(cfg, srcDir, hlsId, profile, dirs, opts);
  return uploadAudioRsync(cfg, srcDir, hlsId, profile, opts);
}

module.exports = { listTree, splitParts, sshOpts, upload, uploadAudio, fill, tmpName, audioTmpName, rsyncTarget, checkAnswer, parseRsyncProgress, RSYNC_NET_CODES, _setRun };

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
  // Шифр: на CDN с AES-NI aes-gcm дешевле chacha20 (его ssh выбирает по умолчанию), а CDN упирается в процессор
  // (2 ядра, 27.11: 0 % простоя при ~93 Мбит/с). Список — по предпочтению, неизвестное серверу пропускается.
  if (u.sshCiphers) o.push('-o', `Ciphers=${u.sshCiphers}`);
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
// put-part: 255 — ssh не соединился или оборвался, 75 — CDN получил кусок не целиком (infra/cdn/bin/hls-put-part)
const PIECE_SHORT = 75;
const PIECE_NET_CODES = new Set([255, PIECE_SHORT]);
const MB = 1024 * 1024;
const PIECE_PATH_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){0,3}$/;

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

/**
 * Что из файла уже лежит в .tmp/<name>/ на CDN: ssh … part-status (infra/cdn/bin/hls-put-part --status).
 * → отрезки [начало, конец), в которых данные верны: записанные куски из журнала, а если кусков не было — начало файла,
 * докачанное rsync --partial (rsync пишет последовательно). Ошибка или старый CDN — [] (всё шлётся заново).
 */
async function partStatus(u, name, rel, total, { signal, log } = {}) {
  const r = await runImpl(u.sshBin, [...sshOpts(u), '--', u.ssh, `part-status ${name} ${rel}`], { signal, timeoutMs: 60 * 1000 })
    .catch((e) => ({ code: -1, stdout: '', stderr: e.message }));
  if (r.code !== 0) {
    log?.warn(`[upload] part-status ${rel}: exit ${r.code} ${lastLine(r.stderr)} — файл целиком`);
    return [];
  }
  return parsePartStatus(r.stdout, total);
}

/** Разбор ответа part-status: «size N», «journal 0|1», «done <смещение> <длина>». → отрезки [a, b) в пределах total. */
function parsePartStatus(text, total) {
  let size = 0;
  let journal = null;
  const done = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    let m;
    if ((m = /^size (\d+)$/.exec(line))) size = Number(m[1]);
    else if ((m = /^journal ([01])$/.exec(line))) journal = m[1] === '1';
    else if ((m = /^done (\d+) (\d+)$/.exec(line))) done.push([Number(m[1]), Number(m[1]) + Number(m[2])]);
  }
  if (journal === null) return []; // непонятный ответ — ничего не считаем готовым
  if (size > total) return [];     // файл другого размера — не наш
  const out = journal ? done.filter(([a, b]) => b <= Math.min(size, total) && a < b) : (size > 0 ? [[0, size]] : []);
  return out.sort((x, y) => x[0] - y[0]);
}

/** [a, b) целиком покрыт отрезками list (отсортированы по началу). */
function covered(list, a, b) {
  let pos = a;
  for (const [x, y] of list) {
    if (x > pos) break;
    if (y > pos) pos = y;
    if (pos >= b) return true;
  }
  return pos >= b;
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
  //
  // Куски (SM_UPLOAD_PART_MIN_MB > 0): файл от этого размера (1080p/video.m4s — до 8 ГБ) идёт не через rsync, а режется на
  // куски SM_UPLOAD_PART_MB и льётся тем же пулом из streams соединений: ssh … put-part <имя> <путь> <смещение> <длина>
  // <размер> (infra/cdn/bin/hls-put-part пишет stdin по смещению, без обрезания, склейка не нужна). Без кусков один такой
  // файл — один rsync, и остальные потоки простаивают; обрыв сети — повтор только упавшего куска, а не всего файла.
  // На CDN нужен hls-upload-shell с put-part. put-part пишет от корня .tmp/, поэтому с SM_CDN_TMP_DIR куски выключены.
  const streams = Math.max(1, Math.floor(Number(u.streams ?? 1)) || 1);
  const partMin = Math.max(0, Math.round(Number(u.partMinMb ?? 0) * MB) || 0);
  const partSize = Math.max(1, Math.round(Number(u.partMb ?? 128) * MB) || 128 * MB);
  const usePieces = partMin > 0 && tmp === name;
  let jobs;
  let dirsJob = null;
  if (streams > 1 || usePieces) {
    const { files, dirs } = listTree(srcDir);
    // путь уходит в команду ssh: только безопасные имена (как проверяет hls-put-part), остальное — rsync
    const big = usePieces ? files.filter((f) => f.size >= partMin && PIECE_PATH_RE.test(f.path)) : [];
    const small = big.length ? files.filter((f) => !big.includes(f)) : files;
    const parts = splitParts(small, streams);
    if (parts.length > 1 || big.length) {
      dirsJob = {
        kind: 'rsync', label: 'dirs', bytes: 0,
        args: [...base, '--files-from=-', '--from0', './', dest], input: ['.', ...dirs].join('\0') + '\0'
      };
      jobs = parts.map((p, k) => ({
        kind: 'rsync', label: `${k + 1}/${parts.length}`, bytes: p.bytes,
        args: [...base, '--files-from=-', '--from0', './', dest], input: p.files.join('\0') + '\0'
      }));
      // докачка: что из файла уже на CDN (прошлый запуск воркера — rsync --partial или куски), то не шлём
      const have = await Promise.all(big.map((f) => partStatus(u, name, f.path, f.size, { signal, log })));
      let skipped = 0;
      big.forEach((f, b) => {
        const n = Math.ceil(f.size / partSize);
        for (let i = 0; i < n; i++) {
          const start = i * partSize;
          const len = Math.min(partSize, f.size - start);
          if (covered(have[b], start, start + len)) { skipped += len; continue; }
          jobs.push({ kind: 'piece', label: `${f.path} ${i + 1}/${n}`, bytes: len, file: f.path, start, len, total: f.size });
        }
      });
      if (skipped) log?.info(`[upload] докачка: ${(skipped / 1e9).toFixed(2)} ГБ уже на CDN, не отправляются`);
    }
  }
  if (!jobs) jobs = [{ kind: 'rsync', label: '', bytes: 1, args: [...base, './', dest], input: undefined }];

  // общий прогресс — по объёму; у rsync-частей — из их строк прогресса, у кусков — по отправленным байтам
  const total = jobs.reduce((s, j) => s + j.bytes, 0) || 1;
  const sentBytes = jobs.map(() => 0);
  const prog = jobs.map(() => ({ progress: 0, eta_s: 0 }));
  const hasPieces = jobs.some((j) => j.kind === 'piece');
  const t0 = Date.now();
  let lastReport = 0;
  const report = (k, p, force) => {
    if (p) prog[k] = p;
    if (!onProgress) return;
    if (!hasPieces) {
      if (jobs.length === 1) return onProgress(p);
      return onProgress({
        progress: jobs.reduce((s, j, i) => s + j.bytes * prog[i].progress, 0) / total,
        eta_s: Math.max(...prog.map((x) => x.eta_s)), speed: p.speed
      });
    }
    // с кусками: оставшееся время — по средней скорости с начала выгрузки; сообщаем не чаще раза в секунду
    const now = Date.now();
    if (!force && now - lastReport < 1000) return;
    lastReport = now;
    const sent = jobs.reduce((s, j, i) => s + (j.kind === 'piece' ? sentBytes[i] : j.bytes * prog[i].progress), 0);
    const rate = sent / Math.max(0.001, (now - t0) / 1000);
    onProgress({
      progress: Math.min(1, sent / total),
      eta_s: rate > 0 ? Math.round((total - sent) / rate) : 0,
      speed: `${(rate / MB).toFixed(2)}MB/s`
    });
  };

  // Сетевой сбой (обрыв, тайм-аут, ssh, занятый rrsync) — повтор в ту же папку: --partial докачивает с места обрыва,
  // закодированное не пропадает (раньше задание падало и фильм кодировался заново). У каждой части и куска — свои повторы.
  // Одна часть не вышла — остальные останавливаются (ctl), задание падает целиком, как раньше.
  const attempts = Math.max(1, Number(u.retries ?? 3) + 1);
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  if (signal?.aborted) ctl.abort(); else signal?.addEventListener('abort', stop, { once: true });
  const once = async (job, k) => {
    if (job.kind === 'rsync') {
      const r = await runImpl(u.rsyncBin, job.args, {
        cwd: srcDir, signal: ctl.signal, input: job.input,
        onLine: k >= 0 ? (line) => { const p = parseRsyncProgress(line); if (p) report(k, p); } : undefined
      });
      return { r, retry: RSYNC_NET_CODES.has(r.code), what: 'rsync' };
    }
    sentBytes[k] = 0;
    const input = fs.createReadStream(path.join(srcDir, job.file), { start: job.start, end: job.start + job.len - 1 });
    input.on('data', (d) => { sentBytes[k] += d.length; report(k); });
    const cmd = `put-part ${name} ${job.file} ${job.start} ${job.len} ${job.total}`;
    let r = await runImpl(u.sshBin, [...sshOpts(u), '--', u.ssh, cmd], { signal: ctl.signal, input });
    // CDN отвечает «ok <длина>»; другой ответ при коде 0 — кусок не подтверждён, повторяем
    if (r.code === 0 && lastLine(r.stdout) !== `ok ${job.len}`) r = { ...r, code: PIECE_SHORT, stderr: `ответ «${lastLine(r.stdout)}»` };
    return { r, retry: PIECE_NET_CODES.has(r.code), what: 'put-part' };
  };
  const runPart = async (job, k) => {
    const tag = job.label ? ` [${job.label}]` : '';
    for (let i = 1; ; i++) {
      // о каждом куске не пишем (их десятки) — только о повторах
      if (job.kind === 'rsync' || i > 1) log?.info(`[upload] ${job.kind === 'rsync' ? 'rsync' : 'put-part'}${tag} → ${dest}${i > 1 ? ` (попытка ${i} из ${attempts})` : ''}`);
      const { r, retry, what } = await once(job, k);
      if (r.code === 0) {
        if (job.kind === 'piece') sentBytes[k] = job.len; else if (k >= 0) prog[k] = { progress: 1, eta_s: 0 };
        return;
      }
      const msg = `${what} exit ${r.code}: ${lastLine(r.stderr)}${job.kind === 'piece' ? ` [${job.label}]` : ''}`;
      if (ctl.signal.aborted || i >= attempts || !retry) throw new Error(msg);
      const wait = Number(u.retryDelayS ?? 15) * i;
      log?.warn(`[upload]${job.kind === 'piece' ? '' : tag} ${msg} — повтор через ${wait} с`);
      await pause(wait * 1000, ctl.signal);
    }
  };
  if (jobs.length > 1) {
    const gb = (b) => `${(b / 1e9).toFixed(2)} ГБ`;
    const pieces = jobs.filter((j) => j.kind === 'piece');
    const rs = jobs.filter((j) => j.kind === 'rsync');
    log?.info(`[upload] ${Math.min(streams, jobs.length)} поток(а/ов): rsync ${rs.map((j) => gb(j.bytes)).join(' + ') || '—'}`
      + (pieces.length ? `; кусков ${pieces.length} по ${(partSize / MB).toFixed(0)} МБ, ${gb(pieces.reduce((s, j) => s + j.bytes, 0))}` : ''));
  }
  let firstErr = null; // первая настоящая причина, а не «убит» у остановленных следом соседей
  try {
    if (dirsJob) await runPart(dirsJob, -1);
    // пул из streams соединений: сначала rsync-части (мелкие файлы), затем куски по порядку
    let next = 0;
    const worker = async () => {
      while (!firstErr && next < jobs.length) {
        const k = next++;
        await runPart(jobs[k], k).catch((err) => { firstErr ??= err; ctl.abort(); });
      }
    };
    await Promise.all(Array.from({ length: Math.min(streams, jobs.length) }, worker));
    if (firstErr) throw firstErr;
    if (hasPieces) report(0, null, true);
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

module.exports = { listTree, splitParts, sshOpts, upload, uploadAudio, fill, tmpName, audioTmpName, rsyncTarget, checkAnswer, parseRsyncProgress, RSYNC_NET_CODES, PIECE_NET_CODES, parsePartStatus, covered, _setRun };

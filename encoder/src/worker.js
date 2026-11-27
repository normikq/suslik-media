'use strict';

// Главный цикл: GET next → processJob → чистка; один фильм за раз; ошибки цикла не роняют процесс.

const fs = require('node:fs');
const path = require('node:path');
const { run } = require('./proc');
const { processJob, sleep } = require('./job');
const { detectTonemap, describeTonemap } = require('./tonemap');
const { READY_DIR, pruneReady, pendingReady } = require('./ready');

const ENCODER_NAME = { nvenc: 'hevc_nvenc', x265: 'libx265', x264: 'libx264' };

/** Версия ffmpeg из `ffmpeg -version` («9.0.2-full_build…» → «9.0.2»; «N-12345-g…» — сборка из git). */
function parseFfmpegVersion(text) {
  const m = /ffmpeg version (\S+)/.exec(text || '');
  if (!m) return null;
  const full = m[1];
  const num = /^n?(\d+)\.(\d+)(?:\.(\d+))?/.exec(full);
  return { full, short: num ? num[0].replace(/^n/, '') : full, major: num ? Number(num[1]) : null, minor: num ? Number(num[2]) : null };
}

function versionOk(v) {
  if (!v || v.major === null) return true; // сборка из git (N-…) — считаем свежей
  return v.major > 6 || (v.major === 6 && v.minor >= 1);
}

/**
 * Самопроверка масштаба на видеокарте: пять кадров через hwupload_cuda → scale_cuda → hevc_nvenc. → '' (работает) или причина.
 * На деле, а не по списку фильтров: нужны и фильтр, и устройство CUDA, доступное пользователю службы.
 */
async function gpuScaleSelfTest(cfg) {
  const r = await run(cfg.ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-init_hw_device', 'cuda=cu', '-filter_hw_device', 'cu',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-frames:v', '5',
    '-vf', 'format=nv12,hwupload_cuda,scale_cuda=w=320:h=180:format=yuv420p', '-c:v', 'hevc_nvenc', '-f', 'null', '-'],
  { timeoutMs: 30000 }).catch((e) => ({ code: -1, stderr: e.message }));
  if (r.code === 0) return '';
  const tail = String(r.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop();
  return `ffmpeg exit ${r.code}: ${tail || 'без сообщения'}`;
}

/** Проверки при старте: ffmpeg ≥ 6.1, нужный кодировщик и фильтры есть. */
async function checkTools(cfg, log) {
  const [ver, enc, flt, pr] = await Promise.all([
    run(cfg.ffmpeg, ['-hide_banner', '-version']).catch((e) => ({ code: -1, stdout: '', stderr: e.message })),
    run(cfg.ffmpeg, ['-hide_banner', '-encoders']).catch((e) => ({ code: -1, stdout: '', stderr: e.message })),
    run(cfg.ffmpeg, ['-hide_banner', '-filters']).catch((e) => ({ code: -1, stdout: '', stderr: e.message })),
    run(cfg.ffprobe, ['-hide_banner', '-version']).catch(() => ({ code: -1, stdout: '', stderr: '' })),
  ]);
  if (ver.code !== 0) throw new Error(`ffmpeg не запускается (${cfg.ffmpeg}): ${ver.stderr}`);
  const v = parseFfmpegVersion(ver.stdout);
  if (!v) throw new Error('не удалось разобрать версию ffmpeg');
  if (!versionOk(v)) throw new Error(`нужен ffmpeg ≥ 6.1, найден ${v.full}`);
  if (!enc.stdout.includes(ENCODER_NAME[cfg.encoder])) throw new Error(`в ffmpeg нет кодировщика ${ENCODER_NAME[cfg.encoder]}`);
  if (!/\bzscale\b/.test(flt.stdout) || !/\btonemap\b/.test(flt.stdout)) log.warn('[start] в ffmpeg нет zscale/tonemap — запасной тонмаппинг cpu не сработает');
  if (pr.code !== 0) throw new Error(`ffprobe не запускается (${cfg.ffprobe})`);
  log.info(`[start] ffmpeg ${v.full}, кодировщик ${ENCODER_NAME[cfg.encoder]}`);
  if (cfg.gpuScale && (cfg.encoder !== 'nvenc' || !cfg.hwdec)) cfg.gpuScale = false;
  if (cfg.gpuScale) {
    const why = await gpuScaleSelfTest(cfg);
    if (why) {
      cfg.gpuScale = false;
      log.warn(`[start] масштаб на CPU: самопроверка scale_cuda не прошла (${why})`);
    } else {
      log.info('[start] масштаб на видеокарте (scale_cuda)');
    }
  }
  cfg.tonemapPath = await detectTonemap(cfg, { filters: flt.stdout });
  const tmMsg = `[start] тонмаппинг: ${describeTonemap(cfg.tonemapPath)}`;
  if (cfg.tonemapPath.mode === 'cpu' && cfg.tonemapMode !== 'cpu') log.warn(tmMsg); else log.info(tmMsg);
  return v;
}

/** Один воркер на папку: pid-файл; чужой живой pid — выходим. */
function acquireLock(workDir) {
  fs.mkdirSync(workDir, { recursive: true });
  const lock = path.join(workDir, '.lock');
  let pid = 0;
  try { pid = Number(fs.readFileSync(lock, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const alive = (p) => { try { process.kill(p, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  if (pid && pid !== process.pid && alive(pid)) throw new Error(`воркер уже запущен (pid ${pid}, ${lock})`);
  fs.writeFileSync(lock, String(process.pid));
  return () => { try { if (Number(fs.readFileSync(lock, 'utf8')) === process.pid) fs.rmSync(lock); } catch { /* ignore */ } };
}

/** Метка «перезапуститься после текущего задания» (её ставит install.sh при обновлении). */
const RESTART_MARK = '.restart';

/** Чистка временных файлов (всё, кроме .lock и метки перезапуска). */
function cleanWork(workDir) {
  if (!fs.existsSync(workDir)) return;
  for (const e of fs.readdirSync(workDir)) {
    if (e === '.lock' || e === RESTART_MARK || e === READY_DIR) continue;
    fs.rmSync(path.join(workDir, e), { recursive: true, force: true });
  }
}

/**
 * Главный цикл. Конвейер (cfg.pipeline, по умолчанию да): когда задание дошло до выгрузки на CDN (ctx.beforeUpload),
 * видеокарта свободна — берётся следующее задание и кодируется, пока предыдущие выгружаются. Кодируется одно, выгружается
 * одно, остальные закодированные ждут своей очереди: их не больше cfg.uploadQueue (3), и новое не берётся, пока на диске
 * меньше cfg.minFreeGb (30 ГБ) — готовые файлы не переполнят диск. cfg.once — одно задание целиком, без конвейера.
 * processFn — для тестов (по умолчанию processJob).
 */
async function runLoop({ cfg, api, log, signal, ffmpegVersion, keepWork = false, onResult, processFn = processJob }) {
  cleanWork(cfg.workDir);
  try { pruneReady(cfg); } catch (e) { log.warn(`[resume] ${e.message}`); }
  const pipeline = cfg.pipeline !== false && !cfg.once;
  const active = new Set(); // { kind: 'video'|'audio', gpu: true — кодирует (до начала выгрузки), promise, uploading }
  const uploadMax = Math.max(1, Math.floor(Number.isFinite(cfg.uploadConcurrency) ? cfg.uploadConcurrency : 1));
  let uploading = 0;
  const uploadWaiters = [];
  const acquireUpload = () => {
    if (uploading < uploadMax) { uploading++; return Promise.resolve(); }
    return new Promise((resolve) => uploadWaiters.push(resolve));
  };
  const releaseUpload = () => {
    if (uploadWaiters.length) { uploadWaiters.shift()(); return; }
    uploading = Math.max(0, uploading - 1);
  };
  let wake = null;
  const notify = () => { if (wake) { const w = wake; wake = null; w(); } };
  const changed = () => new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      if (wake === done) wake = null;
      signal?.removeEventListener('abort', done);
      resolve();
    };
    wake = done;
    signal?.addEventListener('abort', done, { once: true });
  });
  const wait = (ms) => {
    if (!active.size) return sleep(ms, signal);
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(t);
        if (wake === done) wake = null;
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const t = setTimeout(done, ms);
      wake = done;
      signal?.addEventListener('abort', done, { once: true });
    });
  };
  // Что можно взять сейчас. Фильм: никто не кодирует фильм и не больше одного фильма в работе (второй выгружается).
  // «Звук» (§18, только процессор): одно задание сразу, параллельно с фильмом — если сервер понимает /next?kinds=.
  // Выгрузки на CDN всё равно по одной (uploadTail). → 'any' | 'video' | 'audio' | null (ждать)
  const queueMax = Math.max(1, Number.isFinite(cfg.uploadQueue) ? cfg.uploadQueue : 3);
  const minFree = (Number.isFinite(cfg.minFreeGb) ? cfg.minFreeGb : 30) * 1024 ** 3;
  const freeBytes = () => {
    try {
      if (cfg.freeBytes) return cfg.freeBytes(); // для тестов
      const s = fs.statfsSync(cfg.workDir);
      return s.bavail * s.bsize;
    } catch { return Infinity; } // не узнать — не мешаем
  };
  // кодировать можно, если видеокарта свободна, а очередь выгрузки не полна; пока что-то выгружается — ещё и место на диске
  let lowDiskLogged = false;
  const gpuFree = (list) => {
    if (list.some((x) => x.gpu)) return false;
    if (list.length === 0) return true;
    if (list.length > queueMax) return false;
    // места мало, но в .ready есть невыгруженное, которое никто здесь не выгружает (после перезапуска) — задания берём:
    // готовое пойдёт сразу в выгрузку, новое processJob отложит (deferNew). Иначе готовые ждали бы по одному
    const ok = freeBytes() >= minFree || pendingReady(cfg, { skipBusy: true }) > 0;
    if (!ok && !lowDiskLogged) log.info(`[loop] на диске меньше ${Math.round(minFree / 1024 ** 3)} ГБ — жду выгрузки на CDN`);
    lowDiskLogged = !ok;
    return ok;
  };
  // новое кодирование отложить: в .ready (свои и соседей) есть невыгруженное, а места меньше minFree → причина или null
  const deferNew = () => {
    const free = freeBytes();
    if (free >= minFree) return null;
    const n = pendingReady(cfg);
    return n ? `на диске ${(free / 1024 ** 3).toFixed(1)} ГБ, в .ready ждут выгрузки ${n}` : null;
  };
  let deferUntil = 0;
  const wants = () => {
    const list = [...active];
    const video = list.filter((x) => x.kind !== 'audio');
    const audio = list.filter((x) => x.kind === 'audio');
    // старый сервер или SM_PARALLEL_AUDIO=0 — задания любые, кодируется одно
    if (!(cfg.parallelAudio !== false && api.kindsOk)) return gpuFree(list) ? 'any' : null;
    const takeVideo = gpuFree(video);
    const takeAudio = audio.length === 0;
    if (takeVideo && takeAudio) return 'any';
    return takeVideo ? 'video' : takeAudio ? 'audio' : null;
  };
  const drain = () => Promise.all([...active].map((x) => x.promise));

  for (;;) {
    if (signal?.aborted) break;
    // обновление: дорабатываем текущие задания, новое не берём — выходим, systemd запустит уже новый код
    const mark = path.join(cfg.workDir, RESTART_MARK);
    if (fs.existsSync(mark)) {
      if (active.size) log.info('[loop] метка .restart — жду текущие задания');
      await drain();
      try { fs.rmSync(mark, { force: true }); } catch { /* ignore */ }
      log.info('[loop] метка .restart — выходим для перезапуска с новым кодом');
      return 'restart';
    }
    const want = wants();
    if (!want) { await changed(); continue; }
    // только что отпустили новое задание (defer) — не спрашивать next в цикле без паузы
    if (Date.now() < deferUntil) { await wait(deferUntil - Date.now()); continue; }
    let job = null;
    try {
      job = await api.next(want === 'any' ? undefined : want);
    } catch (e) {
      log.warn(`[next] ${e.message}`);
      await wait(cfg.errorSec * 1000);
      continue;
    }
    if (!job) {
      if (cfg.once) break;
      // занято другое задание — ждём его конца или паузу, что раньше (освободился слот — сразу спрашиваем снова)
      await wait(cfg.idleSec * 1000);
      continue;
    }
    const kind = job.type === 'audio' ? 'audio' : 'video';
    if (want !== 'any' && want !== kind) log.warn(`[next] просил ${want}, сервер дал ${kind} — беру (старый сервер?)`);
    const slot = { kind, gpu: true, uploading: false, promise: null };
    const ctx = {
      cfg, api, log, signal, ffmpegVersion, keepWork, deferNew,
      // перед выгрузкой: видеокарта свободна (цикл берёт следующее), ждём слот выгрузки (до uploadMax одновременно)
      async beforeUpload() {
        slot.gpu = false;
        notify();
        await acquireUpload();
        slot.uploading = true;
      },
      afterUpload() { if (slot.uploading) { slot.uploading = false; releaseUpload(); } },
    };
    slot.promise = (async () => {
      let res;
      try {
        res = await processFn(job, ctx);
      } catch (e) {
        // processJob сам ловит ошибки; сюда — только совсем неожиданное
        log.error('[loop]', e);
        res = { result: 'failed', error: e.message };
        await sleep(cfg.errorSec * 1000, signal);
      } finally {
        ctx.afterUpload();
        active.delete(slot);
        notify();
      }
      if (res?.result === 'deferred') deferUntil = Date.now() + Math.max(5, Number(cfg.idleSec) || 30) * 1000;
      // result cancelled (снято на сайте, §19) — без паузы, сразу следующий next
      onResult?.(res, job);
    })();
    active.add(slot);
    if (!pipeline) {
      await slot.promise;
      if (!keepWork) { try { cleanWork(cfg.workDir); } catch (e) { log.warn(`[clean] ${e.message}`); } }
      if (cfg.once) break;
    }
  }
  await drain();
}

module.exports = { runLoop, checkTools, gpuScaleSelfTest, acquireLock, cleanWork, parseFfmpegVersion, versionOk, RESTART_MARK };

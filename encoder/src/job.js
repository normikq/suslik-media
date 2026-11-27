'use strict';

// Одно задание (видео; «звук» — audiojob.js): ffprobe → отпечаток → probe → alias | wait | encode → проверка → manifest → CDN → done.
// Любая ошибка → POST failed {stage, error, retryable}. Пока идёт работа, раз в progressSec — progress (аренда).
// Сайт снял задание (§19: 410 cancelled / 404 unknown_job) → всё останавливается, failed не шлётся, результат cancelled.

const fs = require('node:fs');
const path = require('node:path');
const { ffprobeJson, normalizeProbe, mainVideo, copyCandidate, keyframeIntervalMax, firstFrameColor, COPY_MAX_KEYINT_S, badSourceUrl } = require('./probe');
const { fingerprintUrl } = require('./fingerprint');
const { buildPlan, buildFfmpegArgs, planDirs } = require('./plan');
const { tonemapPathFor } = require('./tonemap');
const { finalizeOutput } = require('./manifest');
const { upload, tmpName } = require('./upload');
const { readyKey, loadReady, saveReady, dropReady, releaseReady } = require('./ready');
const { run, lastLine } = require('./proc');
const { processAudioJob } = require('./audiojob');
const { createJobControl, cancelledResult, reportFailed } = require('./cancel');

class JobError extends Error {
  constructor(stage, msg, retryable) { super(msg); this.stage = stage; this.retryable = retryable; }
}

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const onAbort = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

/**
 * @param ctx {cfg, api, log, signal, ffmpegVersion}
 * @returns {Promise<{result:'done'|'alias'|'failed'|'aborted'|'cancelled', ...}>}
 */
async function processJob(job, ctx) {
  // задание «звук» (§18): внешние озвучки в xN/; без type — видео, как раньше
  if (job.type === 'audio') return processAudioJob(job, ctx, JobError);
  const { cfg, api, log, signal } = ctx;
  // speed — скорость кодирования ×N к длительности (ffmpeg speed), для прогноза заказов на сайте (docs/AI-ORDER.md §2.8)
  const state = { stage: 'probe', progress: 0, eta_s: null, fps: null, speed: null, profile: null };
  const jobDir = path.join(cfg.workDir, String(job.job_id).replace(/[^\w.-]/g, '_'));
  let timer = null;
  let readyId = null;
  // jsig — сигнал задания: остановка воркера или снятие на сайте; signal — только остановка воркера
  const ctl = createJobControl(signal);
  const jsig = ctl.signal;

  const sendProgress = async () => {
    if (ctl.cancelled) return;
    const body = { job_id: job.job_id, stage: state.stage, progress: Math.round(state.progress * 1000) / 1000, eta_s: state.eta_s };
    if (state.fps !== null) body.fps = state.fps;
    if (state.stage === 'encode' && state.speed > 0) {
      body.encode_speed = state.speed;
      if (state.profile) body.profile = state.profile;
    }
    try { await api.progress(body); } catch (e) {
      if (ctl.take(e)) { clearInterval(timer); return; }
      log.warn(`[progress] ${e.message}`);
    }
  };

  try {
    if (job.type !== undefined && job.type !== null && job.type !== 'video') {
      throw new JobError('probe', `неизвестный тип задания ${job.type}`, false);
    }
    if (!job.job_id || !job.mirror_url || !Number.isSafeInteger(job.size)) {
      throw new JobError('probe', 'задание без job_id/mirror_url/size', false);
    }
    const badSrc = badSourceUrl(job.mirror_url, cfg);
    if (badSrc) throw new JobError('probe', badSrc, false);
    log.info(`[job] ${job.job_id} ${job.path} (${(job.size / 1024 ** 3).toFixed(2)} ГБ, приоритет ${job.priority})`);
    if (job.size > cfg.maxSourceBytes) {
      throw new JobError('probe', `исходник ${(job.size / 1024 ** 3).toFixed(1)} ГБ больше SM_MAX_SOURCE_GB=${cfg.maxSourceBytes / 1024 ** 3}`, false);
    }
    timer = setInterval(sendProgress, cfg.progressSec * 1000);
    timer.unref?.();
    await sendProgress();
    ctl.check();

    // 1. ffprobe по зеркалу
    let raw;
    try { raw = await ffprobeJson(cfg, job.mirror_url, { signal: jsig }); } catch (e) { throw new JobError('probe', e.message, e.retryable !== false); }
    const probe = normalizeProbe(raw);
    const v = mainVideo(probe);
    if (!v) throw new JobError('probe', 'в файле нет видеодорожки', false);
    if (!probe.duration_ms) throw new JobError('probe', 'ffprobe не дал длительность', false);
    if (!v.color_transfer || v.color_transfer === 'unknown') {
      // в заголовке MKV цвета нет — смотрим первый кадр (PQ/HLG/DV в VUI и SEI)
      const fc = await firstFrameColor(cfg, job.mirror_url, v.index, { signal: jsig });
      if (fc) { v.color_transfer = fc.color_transfer === 'unknown' ? '' : fc.color_transfer; v.dovi = v.dovi || fc.dovi; }
    }
    if (copyCandidate(probe)) {
      try {
        v.keyframe_interval_max_s = await keyframeIntervalMax(cfg, job.mirror_url, v.index, cfg.keyframeProbeSec, { signal: jsig, maxAllowedS: COPY_MAX_KEYINT_S });
      } catch (e) { log.warn(`[probe] ключевые кадры: ${e.message}`); }
    }
    ctl.check();
    log.info(`[probe] ${probe.format.format_name} ${v.codec_name} ${v.width}x${v.height} ${v.pix_fmt} ${v.color_transfer || '-'} ` +
      `${Math.round((probe.format.bit_rate || 0) / 1000)} кбит/с, ${(probe.duration_ms / 60000).toFixed(1)} мин, kf_max=${v.keyframe_interval_max_s}`);

    // 2. отпечаток (Range-запросы к зеркалу)
    state.stage = 'fingerprint';
    let fingerprint;
    try { fingerprint = await fingerprintUrl(job.mirror_url, job.size, { signal: jsig }); } catch (e) { throw new JobError('fingerprint', e.message, true); }
    ctl.check();
    log.info(`[fingerprint] ${fingerprint}`);

    // 3. probe → решение сервера
    let decision;
    for (;;) {
      state.stage = 'probe';
      try {
        decision = await api.probe({ job_id: job.job_id, fingerprint, duration_ms: probe.duration_ms, format: probe.format, streams: probe.streams });
      } catch (e) {
        if (ctl.take(e)) throw e;
        throw new JobError('probe', `POST probe: ${e.message}`, true);
      }
      if (!decision || typeof decision.action !== 'string') throw new JobError('probe', 'пустой ответ probe', true);
      if (decision.action !== 'wait') break;
      const waitS = Math.max(1, Number(decision.retry_after_s) || 60);
      log.info(`[probe] wait ${waitS} с (ассет кодирует другое задание)`);
      state.stage = 'wait';
      await sleep(waitS * 1000, jsig);
      ctl.check();
      if (signal?.aborted) throw new JobError('wait', 'остановка воркера', true);
    }
    if (decision.action === 'alias') {
      // сервер сам записал алиас (§10): кодировать нечего, done не нужен
      log.info(`[probe] alias → ${decision.hls_id} shift_ms=${decision.shift_ms ?? 0}`);
      return { result: 'alias', hls_id: decision.hls_id, shift_ms: decision.shift_ms ?? 0 };
    }
    if (decision.action !== 'encode') throw new JobError('probe', `неизвестное действие ${decision.action}`, true);
    const hlsId = decision.hls_id;
    const profile = decision.profile;
    if (!/^[0-9a-f]{16}$/.test(hlsId || '')) throw new JobError('probe', `плохой hls_id ${hlsId}`, true);

    // 4. кодирование
    state.stage = 'encode';
    state.progress = 0;
    state.profile = profile;
    let plan;
    try {
      plan = buildPlan(probe, profile, raw);
      plan.tonemapPath = profile === 'v1' ? tonemapPathFor(cfg, plan) : null; // DV без базы HDR10 и без libplacebo — без повтора
    } catch (e) { throw new JobError('encode', e.message, e.retryable !== false); }
    // закодировано раньше (выгрузка упала, воркер остановили, done не прошёл) — сразу выгрузка, src/ready.js
    readyId = readyKey(hlsId, profile, fingerprint, buildFfmpegArgs(cfg, plan, 'SRC', 'OUT'));
    const saved = loadReady(cfg, readyId);
    let outDir = path.join(jobDir, profile);
    let out;
    let encodeMs = 0;
    let uploadName;
    if (saved) {
      outDir = saved.outDir;
      out = saved.out;
      uploadName = saved.tmpName;
      log.info(`[resume] ${hlsId}/${profile} закодирован раньше (${new Date(saved.at).toISOString()}) — без кодирования, сразу выгрузка`);
    } else if (ctx.deferNew?.()) {
      // Место занято закодированным, которое ещё не выгружено (например, после перезапуска воркера), — новый фильм не
      // кодируем: диск переполнится, а видеокарта не даст взять задания этих записей. Задание отпускаем без failed:
      // аренда истекает (до 10 мин), задание возвращается в очередь, попытка не тратится.
      log.info(`[defer] ${job.job_id}: ${ctx.deferNew()} — не кодирую, задание вернётся в очередь по сроку аренды`);
      return { result: 'deferred' };
    } else {
      fs.rmSync(jobDir, { recursive: true, force: true });
      for (const d of planDirs(plan)) fs.mkdirSync(path.join(outDir, d), { recursive: true });
      let args = buildFfmpegArgs(cfg, plan, job.mirror_url, outDir);
      plan.gpu = args.includes('-hwaccel_output_format');
      const videoDesc = profile === 'v1-copy'
        ? plan.video.map((t) => (t.copy ? `копия ${t.dir}` : `${t.dir}${t.sourceKeys ? ' (force_key_frames source)' : ''}`)).join(' + ')
        : `видео ${plan.video.map((t) => `${t.dir} ${t.width}x${t.height}`).join(', ')}`;
      log.info(`[encode] ${profile} ${cfg.encoder}: ${videoDesc}; ` +
        `звук ${plan.audio.length}; субтитры ${plan.subs.length}; пропущено ${plan.skipped.length}; тонмаппинг ${plan.tonemapPath || 'нет'}` +
        `${plan.dovi ? ` (DV ${plan.dovi.profile ?? '?'}${plan.dovi.needsRpu ? ', по RPU' : ''})` : ''}` +
        `; масштаб ${plan.gpu ? 'GPU' : 'CPU'}${plan.rateNote ? `; потолок: ${plan.rateNote}` : ''}`);
      const durS = probe.duration_ms / 1000;
      const t0 = Date.now();
      const kv = {};
      const encodeOnce = () => run(cfg.ffmpeg, args, {
        signal: jsig,
        tailBytes: 16384,
        onLine(line) {
          const i = line.indexOf('=');
          if (i < 0) return;
          kv[line.slice(0, i)] = line.slice(i + 1);
          if (line.startsWith('progress=')) {
            const us = Number(kv.out_time_us ?? kv.out_time_ms);
            if (Number.isFinite(us) && us > 0) {
              state.progress = Math.min(0.999, us / 1e6 / durS);
              const speed = parseFloat(kv.speed);
              state.eta_s = speed > 0 ? Math.round((durS - us / 1e6) / speed) : null;
              state.speed = speed > 0 ? Math.round(speed * 100) / 100 : null;
            }
            const fps = parseFloat(kv.fps);
            state.fps = Number.isFinite(fps) ? Math.round(fps) : null;
          }
        },
      });
      log.info(`[encode] ffmpeg ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
      let r = await encodeOnce();
      ctl.check();
      if (signal?.aborted) throw new JobError('encode', 'остановка воркера', true);
      if (r.code !== 0 && plan.gpu) {
        // путь на видеокарте не взлетел (старый ffmpeg, необычный исходник) — сразу повтор с масштабом на CPU
        log.warn(`[encode] на GPU не вышло (ffmpeg exit ${r.code}: ${lastLine(r.stderr)}) — повтор с масштабом на CPU`);
        plan.gpu = false;
        fs.rmSync(outDir, { recursive: true, force: true });
        for (const d of planDirs(plan)) fs.mkdirSync(path.join(outDir, d), { recursive: true });
        args = buildFfmpegArgs(cfg, plan, job.mirror_url, outDir);
        state.progress = 0;
        log.info(`[encode] ffmpeg ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
        r = await encodeOnce();
        ctl.check();
        if (signal?.aborted) throw new JobError('encode', 'остановка воркера', true);
      }
      if (r.code !== 0) throw new JobError('encode', `ffmpeg exit ${r.code}: ${lastLine(r.stderr)}`, true);
      encodeMs = Date.now() - t0;
      log.info(`[encode] готово за ${(encodeMs / 1000).toFixed(1)} с (${plan.tonemapPath || 'без тонмаппинга'}, масштаб ${plan.gpu ? 'GPU' : 'CPU'})`);
      state.progress = 1;
      state.eta_s = 0;
      state.fps = null;

      // 5. проверка плейлистов, субтитры, manifest.json
      state.stage = 'verify';
      try {
        out = finalizeOutput({ outDir, plan, job, hlsId, fingerprint, durationMs: probe.duration_ms, encoder: cfg.encoder, ffmpegVersion: ctx.ffmpegVersion });
      } catch (e) { throw new JobError('verify', e.message, false); }
      log.info(`[verify] ${out.bytes} байт, manifest ${out.sha256}`);
      // сохранить до выгрузки: при сбое дальше повтор задания не кодирует заново
      try {
        uploadName = tmpName(hlsId, profile);
        outDir = saveReady(cfg, readyId, outDir, { hls_id: hlsId, profile, fingerprint, out, tmpName: uploadName }).outDir;
      } catch (e) { log.warn(`[resume] не сохранил закодированное: ${e.message}`); }
    }

    // 6. CDN. Видеокарта свободна — цикл берёт следующее задание (конвейер); выгрузки идут по очереди
    state.stage = 'upload_wait'; // ждёт своей очереди на выгрузку
    state.progress = 0;
    state.eta_s = null;
    if (ctx.beforeUpload) await ctx.beforeUpload();
    state.stage = 'upload';
    ctl.check();
    const onUpload = (p) => { state.progress = Math.min(0.999, p.progress); state.eta_s = p.eta_s; };
    const upT0 = Date.now();
    try {
      await upload(cfg, outDir, hlsId, profile, { signal: jsig, log, onProgress: onUpload, name: uploadName });
    } catch (e) { throw new JobError('upload', e.message, true); } finally { ctx.afterUpload?.(); }
    ctl.check();

    const uploadMs = Date.now() - upT0;

    // 7. done. encode_speed (×N к длительности) и upload_bps — для прогноза заказов (§2.8); без кодирования (resume) — без encode_speed
    const doneBody = { job_id: job.job_id, hls_id: hlsId, profile, manifest: out.manifest, manifest_sha256: out.sha256, bytes: out.bytes };
    if (encodeMs > 0 && probe.duration_ms > 0) doneBody.encode_speed = Math.round((probe.duration_ms / encodeMs) * 100) / 100;
    if (uploadMs >= 1000 && out.bytes > 0) doneBody.upload_bps = Math.round(out.bytes / (uploadMs / 1000));
    try {
      await api.done(doneBody);
    } catch (e) {
      if (ctl.take(e)) throw e;
      throw new JobError('done', `POST done: ${e.message}`, true);
    }
    log.info(`[done] ${job.job_id} → ${hlsId}/${profile}`);
    dropReady(cfg, readyId);
    return { result: 'done', hls_id: hlsId, profile, bytes: out.bytes, manifest: out.manifest, outDir, encode_ms: encodeMs };
  } catch (e) {
    // снято на сайте: ошибка этапа после убитого ffmpeg/rsync — следствие отмены, failed не шлём
    if (ctl.take(e) || ctl.cancelled) {
      if (readyId) dropReady(cfg, readyId); // снято на сайте — сохранённое не нужно
      return cancelledResult(job, state.stage, ctl.cancelled, log);
    }
    const je = e instanceof JobError ? e : new JobError(state.stage, e.message || String(e), true);
    log.error(`[failed] ${job.job_id} ${je.stage}: ${je.message} (retryable=${je.retryable})`);
    await reportFailed(api, log, { job_id: job.job_id, stage: je.stage, error: je.message.slice(0, 500), retryable: je.retryable });
    return { result: signal?.aborted ? 'aborted' : 'failed', stage: je.stage, error: je.message, retryable: je.retryable };
  } finally {
    if (timer) clearInterval(timer);
    ctl.dispose();
    if (readyId) releaseReady(readyId); // упало — запись остаётся для повтора, но уже не «в работе»
    // после отмены папку чистим всегда (keepWork — для разбора ошибок, снятое задание разбирать нечего)
    if (!ctx.keepWork || ctl.cancelled) fs.rmSync(jobDir, { recursive: true, force: true });
  }
}

module.exports = { processJob, JobError, sleep };

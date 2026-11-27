'use strict';

// Настройки воркера — только из переменных окружения (docs/HLS.md §13).
// Домены и секреты в репозиторий не пишем: значения по умолчанию — плейсхолдеры.

const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function num(v, def) {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function bool(v, def) {
  if (v === undefined || v === '') return def;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function loadConfig(env = process.env) {
  const encoder = (env.SM_ENCODER || 'nvenc').toLowerCase();
  if (!['nvenc', 'x265', 'x264'].includes(encoder)) {
    throw new Error(`SM_ENCODER: ожидается nvenc|x265|x264, получено «${env.SM_ENCODER}»`);
  }
  const tonemapMode = (env.SM_TONEMAP || 'auto').toLowerCase();
  if (!['auto', 'libplacebo', 'cpu'].includes(tonemapMode)) {
    throw new Error(`SM_TONEMAP: ожидается auto|libplacebo|cpu, получено «${env.SM_TONEMAP}»`);
  }
  const siteUrl = (env.SM_SITE_URL || '').replace(/\/+$/, '');
  const cfg = {
    siteUrl,                                   // https://site.example.org (с путём, если сервер не в корне)
    token: env.HLS_WORKER_TOKEN || '',
    encoder,
    maxSourceBytes: num(env.SM_MAX_SOURCE_GB, 40) * 1024 ** 3,
    ffmpeg: env.SM_FFMPEG || 'ffmpeg',
    ffprobe: env.SM_FFPROBE || 'ffprobe',
    // аппаратное декодирование исходника (только с nvenc): -hwaccel cuda; без gpuScale кадры возвращаются в память для фильтров
    hwdec: bool(env.SM_HWDEC, encoder === 'nvenc'),
    // масштаб на видеокарте (с hwdec): кадры остаются в памяти GPU (-hwaccel_output_format cuda, scale_cuda) — без копий
    // через PCIe и scale на CPU; 4K→1080p в 2,3 раза быстрее (RTX 5070 Ti, 21.11). Нет scale_cuda — выключается при старте
    gpuScale: bool(env.SM_GPU_SCALE, encoder === 'nvenc'),
    // HDR → SDR: auto — libplacebo (Vulkan на видеокарте), если самопроверка при старте прошла, иначе cpu (zscale+tonemap)
    tonemapMode,
    vulkanDevice: env.SM_VULKAN_DEVICE || '',  // индекс или подстрока имени устройства Vulkan; пусто — первая не-программная
    vulkaninfo: env.SM_VULKANINFO || 'vulkaninfo',
    tonemapPath: null,                         // решение при старте (worker.checkTools → tonemap.detectTonemap)
    workDir: path.resolve(env.SM_WORK_DIR || path.join(ROOT, 'work')),
    logDir: path.resolve(env.SM_LOG_DIR || path.join(ROOT, 'logs')),
    logMaxBytes: num(env.SM_LOG_MAX_MB, 10) * 1024 * 1024,
    logKeep: num(env.SM_LOG_KEEP, 5),
    idleSec: num(env.SM_IDLE_S, 30),           // пауза после 204 от /next
    errorSec: num(env.SM_ERROR_S, 60),         // пауза после сбоя связи с сервером
    // конвейер: пока задание выгружается на CDN, следующее уже кодируется (worker.runLoop)
    pipeline: bool(env.SM_PIPELINE, true),
    // сколько закодированных заданий может ждать выгрузки (видеокарта не простаивает, пока CDN медленный)
    uploadQueue: num(env.SM_UPLOAD_QUEUE, 5),
    // сколько заданий может выгружаться на CDN одновременно (rrsync -no-lock); 1 — строго по очереди
    uploadConcurrency: num(env.SM_UPLOAD_CONCURRENCY, 5),
    // новое задание не берётся, пока закодированное ждёт выгрузки и на диске меньше этого (ГБ)
    minFreeGb: num(env.SM_MIN_FREE_GB, 30),
    parallelAudio: bool(env.SM_PARALLEL_AUDIO, true), // «звук» (процессор) параллельно с кодированием фильма (видеокарта)
    audioTracksParallel: num(env.SM_AUDIO_TRACKS_PARALLEL, 3), // дорожек одного задания «звук» одновременно
    progressSec: num(env.SM_PROGRESS_S, 2),    // progress продлевает аренду и двигает полосу в админке и окне фильма
    keyframeProbeSec: num(env.SM_KEYFRAME_PROBE_S, 600), // окно замера keyframe_interval_max_s
    reconnectDelayMax: num(env.SM_RECONNECT_DELAY_MAX, 30),
    // качество: -cq для nvenc, -crf для x265/x264
    // v1 в 10 битах (HEVC Main10, только nvenc): при том же cq на ~20% меньше и VMAF выше; с cq 23/25 — около −30% места
    // при качестве не хуже прежних 8 бит cq 21 (замер 21.11 на RTX 3060 Ti: Cyberpunk Edgerunners, Biutiful). v1-copy — 8 бит, как копия
    tenBit: bool(env.SM_10BIT, encoder === 'nvenc'),
    cq: num(env.SM_CQ, encoder === 'nvenc' ? (bool(env.SM_10BIT, true) ? 23 : 21) : 23), // верхняя ступень (или единственная)
    cq720: num(env.SM_CQ_720, NaN),             // вторая ступень (720p); пусто — 25 при 10 битах, иначе как cq
    nvencPreset: env.SM_NVENC_PRESET || 'p4', // p5 → p4 (21.11): RTX 3060 Ti упирается в NVENC — ×6,8 → ×10,3, VMAF тот же (94,8, Biutiful)
    nvencPreset720: env.SM_NVENC_PRESET_720 || 'p2', // вторая ступень: быстрее, на VMAF почти не влияет (−0,4 при cq 24)
    swPreset: env.SM_SW_PRESET || 'medium',    // x265/x264; для тестов — ultrafast
    // выгрузка на CDN
    upload: {
      mode: (env.SM_UPLOAD_MODE || 'rsync').toLowerCase(), // rsync | local
      ssh: env.SM_CDN_SSH || '',                 // hls-upload@cdn.example.org
      sshKey: env.SM_CDN_SSH_KEY || '',          // путь к закрытому ключу; пусто — ssh сам ищет
      sshPort: env.SM_CDN_SSH_PORT || '',
      // шифры ssh до CDN по предпочтению; пусто — как решит ssh. «-» в начале списка недопустим (это ключ ssh)
      sshCiphers: env.SM_CDN_SSH_CIPHERS ?? 'aes128-gcm@openssh.com,aes256-gcm@openssh.com,chacha20-poly1305@openssh.com',
      ioTimeoutS: num(env.SM_UPLOAD_IO_TIMEOUT_S, 120), // rsync --timeout: без данных дольше — обе стороны выходят
      retries: num(env.SM_UPLOAD_RETRIES, 3),   // повторы rsync после сетевого сбоя (докачка в ту же папку)
      retryDelayS: num(env.SM_UPLOAD_RETRY_S, 15), // пауза перед повтором: 15, 30, 45 с
      streams: num(env.SM_UPLOAD_STREAMS, 4),     // одновременных rsync на одну выгрузку (части близкого объёма); 1 — одним потоком
      // куски крупных файлов через put-part (infra/cdn/bin/hls-put-part): файл от partMinMb МБ — кусками по partMb МБ тем же
      // пулом из streams соединений; 0 — выключено (всё через rsync). Включать после обновления hls-upload-shell на CDN
      partMinMb: num(env.SM_UPLOAD_PART_MIN_MB, 0),
      partMb: num(env.SM_UPLOAD_PART_MB, 128),
      sshBin: env.SM_SSH || 'ssh',
      rsyncBin: env.SM_RSYNC || 'rsync',
      tmpDir: env.SM_CDN_TMP_DIR || '',         // подпапка внутри корня rrsync у hls-upload (сам корень — /srv/hls/.tmp/); пусто — прямо в корень
      // команда, которую ssh выполняет на CDN после rsync; подстановки {tmp} {name} {hls_id} {profile}
      finalizeCmd: env.SM_CDN_FINALIZE_CMD || 'finalize {name}',
      // то же для задания «звук» (§18): CDN переносит каждую xN/ в /srv/hls/<hls_id>/<profile>/xN/
      finalizeAudioCmd: env.SM_CDN_FINALIZE_AUDIO_CMD || 'finalize-audio {name}',
      localDir: env.SM_UPLOAD_LOCAL_DIR ? path.resolve(env.SM_UPLOAD_LOCAL_DIR) : '', // mode=local: «CDN» в папке
    },
    once: bool(env.SM_ONCE, false),              // одно задание и выход (для проверки)
  };
  if (!Number.isFinite(cfg.cq720)) cfg.cq720 = cfg.tenBit ? cfg.cq + 2 : cfg.cq;
  return cfg;
}

function checkConfig(cfg) {
  const errs = [];
  if (!cfg.siteUrl) errs.push('SM_SITE_URL не задан');
  if (!cfg.token) errs.push('HLS_WORKER_TOKEN не задан');
  if (cfg.upload.mode === 'rsync' && !cfg.upload.ssh) errs.push('SM_CDN_SSH не задан (или SM_UPLOAD_MODE=local)');
  if (cfg.upload.ssh && cfg.upload.ssh.startsWith('-')) errs.push('SM_CDN_SSH не может начинаться с «-»');
  if (cfg.upload.sshCiphers && !/^[A-Za-z0-9@._-]+(,[A-Za-z0-9@._-]+)*$/.test(cfg.upload.sshCiphers)) errs.push('SM_CDN_SSH_CIPHERS: список шифров через запятую');
  if (cfg.upload.mode === 'local' && !cfg.upload.localDir) errs.push('SM_UPLOAD_LOCAL_DIR не задан');
  if (!['rsync', 'local'].includes(cfg.upload.mode)) errs.push(`SM_UPLOAD_MODE: rsync|local, получено «${cfg.upload.mode}»`);
  return errs;
}

module.exports = { loadConfig, checkConfig, ROOT };

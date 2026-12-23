'use strict';

// План кодирования и аргументы ffmpeg для профилей v1 и v1-copy (docs/HLS.md §4, §5).
// Одна команда ffmpeg: исходник читается по HTTP один раз, на выходе — отдельный HLS-плейлист
// на каждую дорожку (1080p/, 720p/, a0…a7/) и subs.vtt на каждые субтитры (s0…s5/).

const path = require('node:path');
const { TEXT_SUBS, inputNetArgs, parseRate, isHdr } = require('./probe');
const { lang2, trackName } = require('./langs');
const { libplaceboFilter, vulkanArgs, doviNeedsRpu, tonemapPathFor } = require('./tonemap');

const SEG = 6;            // длина сегмента и шаг ключевых кадров, с
// звуковых дорожек исходника на сайте (было 4 — в русских раздачах оригинал обычно последний и не попадал); AAC стерео
// 128 кбит/с — ~115 МБ на 2 часа, место не жалко
const MAX_AUDIO = 8;
const MAX_SUBS = 6;
const AUDIO_BITRATE = 128000; // 160 → 128 кбит/с (21.11): стерео AAC-LC, как у внешних озвучек (audiojob.js)
const TIERS = [
  { dir: '1080p', maxW: 1920, maxH: 1080, maxrate: 7e6 },
  { dir: '720p', maxW: 1280, maxH: 720, maxrate: 4e6 },
];

const even = (x) => Math.max(2, 2 * Math.round(x / 2));

// ---- Потолок битрейта по исходнику (21.11) ----
// Копия не должна тратить столько же, сколько оригинал: потолок верхней ступени = битрейт видео исходника × доля
// по кодеку (H.264 и старше сжимают хуже HEVC), пересчитанный к размеру ступени (битрейт растёт примерно как
// пиксели^0,66: 4K → 1080p ≈ ÷2,5). «Лёгкий» исходник (потолок заметно ниже базового) — у 720p 40 % от верхней.
const SRC_RATIO = { h264: 0.7, mpeg2video: 0.5, mpeg4: 0.6, vc1: 0.6, wmv3: 0.6, hevc: 1.0, vp9: 1.0, av1: 1.2 };
const AUDIO_GUESS = { aac: 192e3, ac3: 448e3, eac3: 640e3, dts: 1509e3, truehd: 3000e3, mlp: 3000e3, flac: 1000e3, opus: 128e3,
  mp3: 192e3, mp2: 224e3, vorbis: 160e3, pcm_s16le: 1536e3, pcm_s24le: 2304e3 };
const MIN_TOP_RATE = 1.5e6;
const MIN_SECOND_RATE = 0.8e6;
const LIGHT_FRACTION = 0.85; // потолок ниже 85 % базового — исходник «лёгкий»
const SECOND_SHARE = 0.4;

/** Битрейт потока, бит/с: bit_rate ffprobe или тег BPS (mkvmerge пишет его в MKV). null — неизвестно. */
function streamBps(raw) {
  const t = raw?.tags || {};
  for (const v of [raw?.bit_rate, t.BPS, t['BPS-eng'], t.bps]) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/** Битрейт видео исходника: у дорожки, иначе общий минус звук (по тегам или по типичному для кодека). null — неизвестно. */
function sourceVideoBps(probe, raw = {}) {
  const rawById = new Map((raw.streams || []).map((s) => [s.index, s]));
  const v = probe.streams.find((s) => s.codec_type === 'video');
  if (!v) return null;
  const own = v.bit_rate || streamBps(rawById.get(v.index));
  if (own) return own;
  const total = Number(probe.format?.bit_rate);
  if (!Number.isFinite(total) || total <= 0) return null;
  let audio = 0;
  for (const a of probe.streams.filter((s) => s.codec_type === 'audio')) {
    audio += streamBps(rawById.get(a.index)) || AUDIO_GUESS[a.codec_name] || 256e3;
  }
  const rest = total - audio;
  return rest > total * 0.2 ? rest : null; // звук «съел» почти всё — оценке не верим
}

/** Потолки ступеней по исходнику: меняет tier.maxrate, у верхней — capped. → описание для журнала или ''. */
function applySourceCaps(video, v, disp, srcBps) {
  if (!srcBps || !video.length) return '';
  const ratio = SRC_RATIO[v.codec_name] ?? 0.7;
  const srcPix = Math.max(1, disp.w * disp.h);
  const top = video[0];
  if (top.copy) {
    // v1-copy: верхняя — копия (без потолка); «лёгкая» копия — 720p 40 % от её битрейта
    const second = video.find((t) => t.secondary);
    const eq = srcBps * ratio;
    if (second && eq < 7e6 * LIGHT_FRACTION) second.maxrate = Math.round(Math.min(second.maxrate, Math.max(MIN_SECOND_RATE, eq * SECOND_SHARE)));
    return second ? `источник ${(srcBps / 1e6).toFixed(1)} Мбит/с → 720p до ${(second.maxrate / 1e6).toFixed(1)}` : '';
  }
  const base = top.maxrate;
  const eqTop = srcBps * ratio * Math.pow(Math.min(1, (top.width * top.height) / srcPix), 0.66);
  top.maxrate = Math.round(Math.min(base, Math.max(MIN_TOP_RATE, eqTop)));
  const light = top.maxrate < base * LIGHT_FRACTION;
  for (const t of video.slice(1)) {
    if (light) t.maxrate = Math.round(Math.min(t.maxrate, Math.max(MIN_SECOND_RATE, top.maxrate * SECOND_SHARE)));
  }
  return `источник ${(srcBps / 1e6).toFixed(1)} Мбит/с ${v.codec_name} → ` + video.map((t) => `${t.dir} до ${(t.maxrate / 1e6).toFixed(1)}`).join(', ');
}

// Что NVDEC декодирует наверняка (кадры сразу в памяти GPU). Остальное (H.264 10 бит, 4:2:2, MPEG-4 ASP…) — масштаб на CPU
const NVDEC_OK = {
  h264: ['yuv420p', 'yuvj420p'],
  hevc: ['yuv420p', 'yuvj420p', 'yuv420p10le'],
  av1: ['yuv420p', 'yuv420p10le'],
  vp9: ['yuv420p', 'yuv420p10le'],
  mpeg2video: ['yuv420p'],
};

/**
 * Можно ли весь видеотракт держать на видеокарте (plan.gpu): nvenc + hwdec + gpuScale, без тонмаппинга (у него свои пути)
 * и исходник из NVDEC_OK. Черезстрочное — bwdif_cuda.
 */
function gpuPathOk(cfg, plan, tm) {
  if (cfg.encoder !== 'nvenc' || !cfg.hwdec || !cfg.gpuScale || tm) return false;
  if (plan.profile === 'v1-copy' && plan.video.every((t) => t.copy)) return false;
  return (NVDEC_OK[plan.srcCodec] || []).includes(plan.srcPixFmt);
}

function skipReason(codec) {
  if (codec === 'hdmv_pgs_subtitle') return 'pgs';
  if (codec === 'dvd_subtitle') return 'vobsub';
  if (codec === 'dvb_subtitle' || codec === 'dvb_teletext') return 'dvb';
  return codec || 'unknown';
}

/** Размеры кадра с учётом SAR (анаморф) — в квадратных пикселях. */
function displaySize(v, raw) {
  let w = v.width;
  const h = v.height;
  const m = /^(\d+):(\d+)$/.exec(raw?.sample_aspect_ratio || '');
  if (m && Number(m[1]) > 0 && Number(m[2]) > 0 && m[1] !== m[2]) w = w * Number(m[1]) / Number(m[2]);
  return { w, h };
}

/** Ступени v1: вписать в 1920×1080 и 1280×720 без увеличения; маленький исходник — только 720p. */
function videoTiers(disp) {
  const out = [];
  for (const t of TIERS) {
    const f = Math.min(1, t.maxW / disp.w, t.maxH / disp.h);
    out.push({ dir: t.dir, width: even(disp.w * f), height: even(disp.h * f), maxrate: t.maxrate });
  }
  if (disp.w <= 1280 && disp.h <= 720) return [out[1]];
  out[1].secondary = true; // своя «лёгкая» настройка: cq720, nvencPreset720
  return out;
}

/**
 * Дорожки v1-copy (§5): верхняя — копия исходника (папка по высоте: > 720 → 1080p/, иначе 720p/),
 * при высоте > 720 — ещё 720p, перекодированная с ключевыми кадрами ровно там, где у исходника (sourceKeys).
 */
function copyTiers(v, disp) {
  const big = v.height > 720;
  const out = [{ dir: big ? '1080p' : '720p', width: v.width, height: v.height, copy: true, codec_name: v.codec_name }];
  if (big) {
    const t = TIERS[1];
    const f = Math.min(1, t.maxW / disp.w, t.maxH / disp.h);
    out.push({ dir: t.dir, width: even(disp.w * f), height: even(disp.h * f), maxrate: t.maxrate, sourceKeys: true, secondary: true });
  }
  return out;
}

/** Dolby Vision: профиль и совместимость базы из DOVI configuration record (ffprobe), null — не DV. */
function doviInfo(v, rawV) {
  if (!v.dovi) return null;
  const rec = (rawV?.side_data_list || []).find((d) => /dovi configuration/i.test(d.side_data_type || ''));
  const profile = Number.isFinite(rec?.dv_profile) ? rec.dv_profile : null;
  const compat = Number.isFinite(rec?.dv_bl_signal_compatibility_id) ? rec.dv_bl_signal_compatibility_id : null;
  return { profile, compat, needsRpu: doviNeedsRpu({ profile, compat }, v.color_transfer) };
}

/**
 * @param probe   normalizeProbe(...) (+ raw: ответ ffprobe как есть)
 * @param profile 'v1' | 'v1-copy'
 */
// ---- Порядок звуковых дорожек: оригинал → дубляж → русские студии → прочие → комментарии ----
const ORIGINAL_RE = /original|оригинал/i;
const DUB_RE = /дубл|(?:^|[\s|(\[,;:-])(?:dub|dubbing|d|пд)(?=$|[\s|)\],;:-])/i;
const COMMENT_RE = /коммент|comment/i;
const CYRILLIC_RE = /[а-яё]/i;
const isRussian = (s) => lang2(s.language) === 'ru' || (!lang2(s.language) && CYRILLIC_RE.test(s.title || ''));

/**
 * Дорожки по важности (внутри группы — как в файле). Оригинал — с пометкой «Original/Оригинал», иначе первая не
 * русская (язык указан, не комментарии и не дубляж): кодировщик не знает язык фильма, а у русских раздач оригинал
 * почти всегда отдельной английской дорожкой.
 */
function orderAudio(list) {
  const comment = (s) => COMMENT_RE.test(s.title || '');
  let original = list.find((s) => ORIGINAL_RE.test(s.title || '') && !comment(s));
  if (!original) original = list.find((s) => lang2(s.language) && !isRussian(s) && !comment(s) && !DUB_RE.test(s.title || ''));
  const rest = list.filter((s) => s !== original);
  const dubs = rest.filter((s) => isRussian(s) && !comment(s) && DUB_RE.test(s.title || ''));
  const studios = rest.filter((s) => isRussian(s) && !comment(s) && !dubs.includes(s));
  const other = rest.filter((s) => !isRussian(s) && !comment(s));
  const comments = rest.filter(comment);
  return [...(original ? [original] : []), ...dubs, ...studios, ...other, ...comments];
}

function buildPlan(probe, profile, raw = {}) {
  const rawById = new Map((raw.streams || []).map((s) => [s.index, s]));
  const v = probe.streams.find((s) => s.codec_type === 'video');
  if (!v) throw Object.assign(new Error('в файле нет видеодорожки'), { retryable: false });
  const fps = parseRate(v.avg_frame_rate) || parseRate(rawById.get(v.index)?.r_frame_rate) || 24;
  const skipped = [];

  let video;
  let rateNote = '';
  let tonemap = false;
  let dovi = null;
  if (profile === 'v1-copy') {
    video = copyTiers(v, displaySize(v, rawById.get(v.index)));
    rateNote = applySourceCaps(video, v, displaySize(v, rawById.get(v.index)), sourceVideoBps(probe, raw));
  } else if (profile === 'v1') {
    tonemap = isHdr(v);
    dovi = doviInfo(v, rawById.get(v.index));
    video = videoTiers(displaySize(v, rawById.get(v.index)));
    rateNote = applySourceCaps(video, v, displaySize(v, rawById.get(v.index)), sourceVideoBps(probe, raw));
  } else {
    throw Object.assign(new Error(`неизвестный профиль ${profile}`), { retryable: false });
  }

  const audioSrc = orderAudio(probe.streams.filter((s) => s.codec_type === 'audio'));
  const kept = audioSrc.slice(0, MAX_AUDIO);
  const audio = kept.map((s, i) => ({
    dir: `a${i}`, src_index: s.index, language: lang2(s.language), name: trackName(s.language, s.title, 'audio', i), default: false,
  }));
  for (const s of audioSrc.slice(MAX_AUDIO)) skipped.push({ src_index: s.index, reason: 'limit' });
  if (audio.length) {
    // по умолчанию — как отмечено в файле (обычно дубляж); не отмечено или не вошло — первая русская
    let defIdx = kept.findIndex((s) => s.default);
    if (defIdx < 0) defIdx = kept.findIndex((s) => isRussian(s));
    audio[defIdx >= 0 ? defIdx : 0].default = true;
  }

  const subs = [];
  for (const s of probe.streams.filter((x) => x.codec_type === 'subtitle')) {
    if (!TEXT_SUBS.has(s.codec_name)) { skipped.push({ src_index: s.index, reason: skipReason(s.codec_name) }); continue; }
    if (subs.length >= MAX_SUBS) { skipped.push({ src_index: s.index, reason: 'limit' }); continue; }
    subs.push({ dir: `s${subs.length}`, src_index: s.index, language: lang2(s.language), name: trackName(s.language, s.title, 'subtitle', subs.length), forced: !!s.forced });
  }

  return { profile, srcVideoIndex: v.index, srcCodec: v.codec_name || '', srcPixFmt: v.pix_fmt || '', fps, interlaced: /^(tt|bb|tb|bt)$/.test(rawById.get(v.index)?.field_order || ''), tonemap, dovi, video, audio, subs, skipped, rateNote };
}

function hlsOut(dir, file) {
  return [
    '-f', 'hls', '-hls_time', String(SEG), '-hls_playlist_type', 'vod', '-hls_list_size', '0',
    '-hls_segment_type', 'fmp4', '-hls_flags', 'independent_segments+single_file',
    '-hls_segment_filename', path.join(dir, file), path.join(dir, 'index.m3u8'),
  ];
}

const commonOut = ['-map_metadata', '-1', '-map_chapters', '-1', '-max_muxing_queue_size', '4096'];

/** Видео v1 в 10 битах (Main10): только nvenc и cfg.tenBit; v1-copy — 8 бит, как её копия (переключение качества внутри Main). */
const tenBitOf = (cfg, plan) => plan.profile === 'v1' && cfg.encoder === 'nvenc' && !!cfg.tenBit;

function videoEncoderArgs(cfg, tier, fps, tonemap, tenBit = false) {
  // сами по себе ключевые кадры не появятся — только принудительные: каждые 6 с (v1)
  // или ровно на ключевых кадрах исходника (720p в v1-copy, интервал у исходника до 11 с — §5)
  const gop = tier.sourceKeys ? Math.max(1000, Math.ceil(fps * 30)) : Math.max(1000, Math.ceil(fps * SEG * 2));
  const kf = ['-force_key_frames', tier.sourceKeys ? 'source' : `expr:gte(t,n_forced*${SEG})`, '-forced-idr', '1'];
  const rate = ['-maxrate', String(tier.maxrate), '-bufsize', String(tier.maxrate * 2)];
  // после тонмаппинга помечаем bt709 явно; иначе цвет берётся из кадров исходника
  const color = tonemap ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : [];
  if (cfg.encoder === 'nvenc') {
    const second = !!tier.secondary;
    const cq = second && Number.isFinite(cfg.cq720) ? cfg.cq720 : cfg.cq;
    return ['-c:v', 'hevc_nvenc', '-preset', (second && cfg.nvencPreset720) || cfg.nvencPreset, '-tune', 'hq',
      '-profile:v', tenBit ? 'main10' : 'main', '-rc', 'vbr', '-cq', String(cq), '-b:v', '0',
      // одинаковые B-кадры у всех ступеней (как по умолчанию у p4): у p2 их меньше, и метки времени 720p сдвигались
      // на 2 кадра относительно 1080p — при переключении качества рывок
      '-bf', '3', '-b_ref_mode', 'middle', ...rate, '-spatial-aq', '1', '-no-scenecut', '1', '-g', String(gop), ...kf,
      '-tag:v', 'hvc1', ...color];
  }
  if (cfg.encoder === 'x265') {
    return ['-c:v', 'libx265', '-preset', cfg.swPreset, '-profile:v', 'main', '-crf', String(cfg.cq), ...rate, ...kf,
      '-x265-params', `keyint=${gop}:min-keyint=1:scenecut=0:open-gop=0:log-level=error`, '-tag:v', 'hvc1', ...color];
  }
  // x264 — только для проверки без видеокарты (avc1)
  return ['-c:v', 'libx264', '-preset', cfg.swPreset, '-profile:v', 'high', '-crf', String(cfg.cq), ...rate, ...kf,
    '-g', String(gop), '-keyint_min', '1', '-sc_threshold', '0', '-x264-params', 'scenecut=0:open-gop=0', '-tag:v', 'avc1', ...color];
}

/**
 * Полный список аргументов ffmpeg. outDir — папка профиля (в ней 1080p/, a0/, …).
 * HDR → SDR (plan.tonemapPath, иначе tonemapPathFor):
 *   libplacebo — масштаб до верхней ступени + тонмаппинг + bt709 на видеокарте (Vulkan) за один проход;
 *   cpu        — сначала уменьшить до верхней ступени (10 бит), потом zscale+tonemap уже на 1080p.
 * Остальные ступени — scale от результата верхней.
 * Без тонмаппинга и с исходником, который декодирует NVDEC (gpuPathOk), — всё на видеокарте: scale_cuda (и bwdif_cuda),
 * кадры не уходят в память. plan.gpu === false (повтор после сбоя) — по-старому, на CPU.
 */
function buildFfmpegArgs(cfg, plan, src, outDir) {
  const args = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats'];
  const tm = plan.profile === 'v1' ? (plan.tonemapPath !== undefined ? plan.tonemapPath : tonemapPathFor(cfg, plan)) : null;
  // v1-copy: декодировать нужно только для 720p (копия идёт пакетами)
  const decodes = plan.profile === 'v1' || plan.video.some((t) => !t.copy);
  const gpu = plan.gpu !== false && gpuPathOk(cfg, plan, tm);
  if (decodes && cfg.encoder === 'nvenc' && cfg.hwdec) args.push('-hwaccel', 'cuda');
  if (gpu) args.push('-hwaccel_output_format', 'cuda');
  if (tm === 'libplacebo') args.push(...vulkanArgs(cfg.tonemapPath.device.index));
  args.push(...inputNetArgs(src, cfg), '-i', src);

  const tenBit = tenBitOf(cfg, plan);
  const pixFmt = tenBit ? 'p010le' : 'yuv420p';
  if (gpu) {
    const deint = plan.interlaced ? 'bwdif_cuda=mode=send_frame:deint=interlaced,' : '';
    const enc = plan.video.filter((t) => !t.copy);
    let graph;
    if (plan.profile === 'v1') {
      // верхняя ступень + 8 бит за один scale_cuda (тот же размер — без пересчёта), остальные — от неё
      const [top, ...rest] = enc;
      graph = `[0:${plan.srcVideoIndex}]${deint}scale_cuda=w=${top.width}:h=${top.height}:format=${pixFmt}`;
      graph += rest.length ? `,split=${enc.length}${enc.map((_, i) => `[g${i}]`).join('')};[g0]setsar=1[v0]` : ',setsar=1[v0]';
      rest.forEach((t, k) => { graph += `;[g${k + 1}]scale_cuda=w=${t.width}:h=${t.height},setsar=1[v${k + 1}]`; });
    } else {
      graph = enc.map((t) => `[0:${plan.srcVideoIndex}]${deint}scale_cuda=w=${t.width}:h=${t.height}:format=yuv420p,setsar=1[c${t.dir}]`).join(';');
    }
    args.push('-filter_complex', graph);
    let i = 0;
    for (const t of plan.video) {
      const dir = path.join(outDir, t.dir);
      if (t.copy) {
        args.push('-map', `0:${plan.srcVideoIndex}`, '-c:v', 'copy', '-tag:v', t.codec_name === 'hevc' ? 'hvc1' : 'avc1', ...commonOut, ...hlsOut(dir, 'video.m4s'));
        continue;
      }
      const label = plan.profile === 'v1' ? `[v${i++}]` : `[c${t.dir}]`;
      args.push('-map', label, ...videoEncoderArgs(cfg, t, plan.fps, false, tenBit), ...commonOut, ...hlsOut(dir, 'video.m4s'));
    }
  } else if (plan.profile === 'v1') {
    const [top, ...rest] = plan.video;
    const pre = [];
    if (plan.interlaced) pre.push('bwdif=mode=send_frame:deint=interlaced');
    if (tm === 'libplacebo') {
      // HDR (PQ/HLG, DV с RPU) → SDR bt709, уже в размере верхней ступени и нужном pixFmt
      pre.push(libplaceboFilter(top.width, top.height, pixFmt));
    } else if (tm === 'cpu') {
      // HDR (PQ/HLG, DV с базой HDR10) → SDR bt709; уменьшаем до тонмаппинга, чтобы float32 считался не на 4K
      pre.push(`scale=${top.width}:${top.height}`, 'format=yuv420p10le',
        'zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=tonemap=hable:desat=0',
        'zscale=t=bt709:m=bt709:r=tv', `format=${pixFmt}`);
    } else {
      // сначала уменьшаем до верхней ступени (чтобы 720p сжималась с 1080p, а не с 4K), потом формат
      pre.push(`scale=${top.width}:${top.height}`, `format=${pixFmt}`);
    }
    const n = plan.video.length;
    let graph = `[0:${plan.srcVideoIndex}]${pre.join(',')}`;
    graph += n > 1 ? `,split=${n}${plan.video.map((_, i) => `[s${i}]`).join('')};[s0]setsar=1[v0]` : ',setsar=1[v0]';
    rest.forEach((t, k) => { graph += `;[s${k + 1}]scale=${t.width}:${t.height},setsar=1[v${k + 1}]`; });
    args.push('-filter_complex', graph);
    plan.video.forEach((t, i) => {
      const dir = path.join(outDir, t.dir);
      args.push('-map', `[v${i}]`, ...videoEncoderArgs(cfg, t, plan.fps, plan.tonemap, tenBit), ...commonOut, ...hlsOut(dir, 'video.m4s'));
    });
  } else {
    // v1-copy: копия + (если есть) 720p из того же входа за один проход
    const enc = plan.video.filter((t) => !t.copy);
    if (enc.length) {
      const pre = plan.interlaced ? ['bwdif=mode=send_frame:deint=interlaced'] : [];
      args.push('-filter_complex', enc.map((t) =>
        `[0:${plan.srcVideoIndex}]${[...pre, 'format=yuv420p', `scale=${t.width}:${t.height}`, 'setsar=1'].join(',')}[c${t.dir}]`).join(';'));
    }
    for (const t of plan.video) {
      const dir = path.join(outDir, t.dir);
      if (t.copy) {
        const tag = t.codec_name === 'hevc' ? 'hvc1' : 'avc1';
        args.push('-map', `0:${plan.srcVideoIndex}`, '-c:v', 'copy', '-tag:v', tag, ...commonOut, ...hlsOut(dir, 'video.m4s'));
        continue;
      }
      args.push('-map', `[c${t.dir}]`, ...videoEncoderArgs(cfg, t, plan.fps, false), ...commonOut, ...hlsOut(dir, 'video.m4s'));
    }
  }

  for (const a of plan.audio) {
    args.push('-map', `0:${a.src_index}`, '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', String(AUDIO_BITRATE), '-ac', '2', '-ar', '48000',
      ...commonOut, ...hlsOut(path.join(outDir, a.dir), 'audio.m4s'));
  }
  for (const s of plan.subs) {
    args.push('-map', `0:${s.src_index}`, '-c:s', 'webvtt', ...commonOut, '-f', 'webvtt', path.join(outDir, s.dir, 'subs.vtt'));
  }
  return args;
}

/** Все папки, которые ffmpeg ожидает готовыми. */
function planDirs(plan) {
  return [...plan.video, ...plan.audio, ...plan.subs].map((x) => x.dir);
}

module.exports = { buildPlan, orderAudio, buildFfmpegArgs, planDirs, gpuPathOk, sourceVideoBps, applySourceCaps, videoTiers, SEG, AUDIO_BITRATE, MAX_AUDIO, MAX_SUBS };

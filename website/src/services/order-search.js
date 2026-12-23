"use strict";
// Поиск раздачи для заказа (docs/AI-ORDER.md §2.5, §6.4). Только сервер: разбор форматов RuTracker/Kinozal,
// MediaInfo из описания, словарь озвучек и студий, совпадение с фильмом TMDB, жёсткие фильтры и оценка.
// Общий public/searchcore.js (четыре копии на клиентах) не меняется — отсюда берутся только parse/relevance.

const sc = require("../../public/searchcore");
const { normTitle } = require("./order-parse");

const GB = 1024 * 1024 * 1024;

// ---- настройки (.env; config.js ведёт другая часть заказов) ----------------------------------
function envList(name, def) {
  return String(process.env[name] || def).split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
}
function envNum(name, def) { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : def; }
function settings() {
  return {
    providers: envList("ORDER_SEARCH_PROVIDERS", "rutracker,kinozal,rutor,nnmclub"),
    maxGb: envNum("ORDER_MAX_GB", 40),
    // раздача из нескольких сезонов: ORDER_MAX_GB — на нужный сезон, а это — на всю (AllDebrid качает её целиком)
    maxPackGb: envNum("ORDER_PACK_MAX_GB", 300),
    deadlineMs: envNum("ORDER_SEARCH_DEADLINE_MS", 8000)
  };
}

// ---- веса оценки (§2.5), переопределяются через weights ---------------------------------------
const DEFAULT_WEIGHTS = Object.freeze({
  in_library: 0,            // уже в библиотеке AllDebrid: не преимущество — решают качество и остальное
  cached: 300,              // в кэше AllDebrid (только если проверка кэша работает)
  audio_wanted: 500,        // нужная озвучка — важнее битрейта
  audio_ru: 500,            // любая русская, если пожеланий нет (важнее битрейта)
  // Full HD важнее любого перевеса в сидах (seed_max), но не русской озвучки; SD — заметно хуже 720p
  // разница соседних больше seed_max (и у 1080p ещё больше bitrate_low): сиды и низкий битрейт порядок не меняют
  res_1080: 300, res_720: 100, res_2160: -50, res_sd: -150,
  hevc_light: 120,          // HEVC 8 бит SDR ≤ hevc_light_mbps
  hevc_light_mbps: 8,
  // Битрейт видео исходника 1080p относительно нашего потолка 1080p (encoder/src/plan.js, 7 Мбит/с): запас качества
  // для перекодирования. Окно ×from…×to — главный признак, выше окна — тоже хорошо, ниже потолка — «пережатый».
  bitrate_sweet: 400, bitrate_sweet_from: 2, bitrate_sweet_to: 3, top_1080_mbps: 7,
  bitrate_high: 200,        // ≥ ×to
  bitrate_low: -80,         // меньше bitrate_low_share нашего потолка: пережатый, но всё равно лучше 720p
  bitrate_low_share: 0.75,  // обычный WEB-DL 1080p (6–7 Мбит/с) — не пережатый: иначе SD без штрафа его обходил
  audio_track_mbps: 0.5,    // оценка по размеру: вычесть столько на каждую озвучку из названия
  sdr: 60, hdr: -40, dv_no_hdr10: -150,
  webdl_bdrip: 60, remux: -120,
  gb_per_hour_free: 4,      // до стольких ГБ/ч без штрафа
  gb_per_hour: -25,         // за каждый ГБ/ч сверх
  seed: 2, seed_max: 100,
  relevance_div: 20,
  director: 100,            // режиссёр из TMDB есть в названии
  director_mismatch: -150,  // в названии другой режиссёр (ремейк)
  season_pack: -150         // нужен один сезон, а в раздаче несколько (лишние гигабайты и время)
});

// ---- словарь озвучек и студий (§6.4) -----------------------------------------------------------
const STUDIOS = [
  ["LostFilm", /lost\s*film/i], ["HDRezka", /hd\s*rezka|rezka/i], ["OnWave", /on\s*wave/i],
  ["Кубик в Кубе", /кубик\s+в\s+кубе|kubik/i], ["NewStudio", /new\s*studio/i], ["Jaskier", /jaskier/i],
  ["AlexFilm", /alex\s*film/i], ["Amedia", /amedia/i], ["Кураж-Бамбей", /кураж[\s-]*бамбей|kurazh/i],
  ["TVShows", /tv\s*shows/i], ["Red Head Sound", /red\s*head\s*sound|rhs\b/i], ["Пифагор", /пифагор/i],
  ["BaibaKo", /baibako/i], ["ColdFilm", /cold\s*film/i], ["IdeaFilm", /idea\s*film/i], ["Novamedia", /novamedia/i],
  ["SDI Media", /sdi\s*media/i], ["Невафильм", /невафильм|nevafilm/i], ["Гоблин", /гоблин|goblin|пучков/i],
  ["Сыендук", /сыендук/i], ["AniLibria", /anilibria/i], ["AniDUB", /anidub/i], ["Netflix", /netflix/i]
];
const AUTHORS = ["Гаврилов", "Володарский", "Михалёв", "Живов", "Сербин", "Горчаков", "Карцев", "Визгунов", "Дольский", "Яроцкий"];
const AUTHORS_NORM = AUTHORS.map(a => [a, normTitle(a)]);
const AUDIO_KINDS = [
  ["dub", /^(?:dub|d|дб|дубляж|дублированный|лицензия|полное\s+дублирование)$/i],
  ["mvo", /^(?:mvo|пм|p|многоголосый|профессиональный\s*\(?многоголосый\)?|закадровый\s+многоголосый)$/i],
  ["dvo", /^(?:dvo|пд|двухголосый|профессиональный\s*\(?двухголосый\)?)$/i],
  ["avo", /^(?:avo|ап|a|l1|авторский|одноголосый|vo)$/i],
  ["original", /^(?:original|оригинал|оригинальная|eng|оригинальная\s+дорожка)$/i],
  ["sub", /^(?:sub|subs|ст|субтитры|rus\s*sub|eng\s*sub)$/i]
];
const KIND_WORDS = { // слова в описании (MediaInfo) и пожеланиях
  dub: /дубл|\bdub\b|дубляж/i, mvo: /многоголос|\bmvo\b/i, dvo: /двухголос|\bdvo\b/i,
  avo: /авторск|одноголос|\bavo\b/i, original: /оригинал|original|английск|english/i, sub: /субтитр|\bsub/i
};
const RU_KINDS = new Set(["dub", "mvo", "dvo", "avo", "studio"]);
const KIND_LABEL = { dub: "дубляж", mvo: "многоголосый", dvo: "двухголосый", avo: "авторский", original: "оригинал", sub: "субтитры" };

function studioOf(text) { const hit = STUDIOS.find(([, re]) => re.test(text)); return hit ? hit[0] : null; }
function authorOf(text) { const t = normTitle(text); const hit = AUTHORS_NORM.find(([, na]) => t.includes(na)); return hit ? hit[0] : null; }

/** Одна запись озвучки из куска «MVO (LostFilm)», «ДБ», «AVO Гаврилов», «HDRezka». */
function audioToken(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const paren = /\(([^)]*)\)/.exec(s);
  const head = s.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const word = head.split(" ")[0] || "";
  for (const [kind, re] of AUDIO_KINDS) {
    if (re.test(head) || re.test(word)) {
      const extra = (paren ? paren[1] : head.slice(word.length)).trim();
      const name = extra ? (studioOf(extra) || authorOf(extra) || (kind === "avo" ? extra : null) || (/^[\p{L}\d][\p{L}\d .\-]{1,30}$/u.test(extra) && !/[,|]/.test(extra) ? extra : null)) : null;
      return name ? { kind, name } : { kind };
    }
  }
  const studio = studioOf(s);
  if (studio) return { kind: "studio", name: studio };
  const author = authorOf(s);
  if (author) return { kind: "avo", name: author };
  return null;
}
function addAudio(list, a) {
  if (!a) return list;
  const key = a.kind + "|" + normTitle(a.name || "");
  if (!list.some(x => x.kind + "|" + normTitle(x.name || "") === key)) {
    // «studio LostFilm» лишний, если уже есть «mvo LostFilm»
    if (a.kind === "studio" && list.some(x => x.name && normTitle(x.name) === normTitle(a.name))) return list;
    if (a.name) for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === "studio" && normTitle(list[i].name) === normTitle(a.name)) list.splice(i, 1);
    list.push(a);
  }
  return list;
}
function audioFromZone(zone) {
  const out = [];
  const z = String(zone || "");
  // Сначала куски со скобками целиком, чтобы «MVO (LostFilm, HDRezka)» не рвалось по запятой.
  const parts = z.split(/\s*(?:\+|\||,|;|\/)\s*(?![^(]*\))/);
  for (const p of parts) addAudio(out, audioToken(p));
  for (const [name, re] of STUDIOS) if (re.test(z)) addAudio(out, { kind: "studio", name });
  return out;
}

// ---- разбор названия раздачи --------------------------------------------------------------------
const YEAR_ONLY = /^\s*((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2}|\.{3}|н\.?\s*в\.?))?\s*$/i;
const ANY_YEAR = /(?<![\p{L}\p{N}])((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2}))?(?![\p{L}\p{N}])/u;
// «N сезон» — первым: у Kinozal «(1 сезон: 1-10 серии из 10)», и «сезон: 1-10» дало бы сезоны 1…10
const SEASON_RES = [
  /(?<![\p{L}\p{N}])(\d{1,2})(?:\s*[-–—]\s*(\d{1,2}))?\s*(?:-?й\s*)?сезон/iu,
  /(?<![\p{L}\p{N}])сезон[ыа]?\s*[:№]?\s*(\d{1,2})(?:\s*[-–—]\s*(\d{1,2}))?/iu,
  /(?<![\p{L}\p{N}])season\s*[:№]?\s*(\d{1,2})(?:\s*[-–—]\s*(\d{1,2}))?/iu,
  /(?<![\p{L}\p{N}])S(\d{1,2})(?:\s*[-–—]\s*S?(\d{1,2}))?(?=E\d|(?![\p{L}\p{N}]))/iu
];
const EP_RES = [
  /(?<![\p{L}\p{N}])сери[ияй]\s*:?\s*(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?(?:\s*(?:из|of)\s*(\d{1,3}|x+|\?+))?/iu,
  /(?<![\p{L}\p{N}])(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?\s*сери[ияйю]?(?:\s*(?:из|of)\s*(\d{1,3}|x+|\?+))?/iu,
  /(?<![\p{L}\p{N}])S\d{1,2}E(\d{1,3})(?:\s*-\s*E?(\d{1,3}))?/i,
  /(?<![\p{L}\p{N}])(?:episodes?|эпизод[ыа]?)\s*:?\s*(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?(?:\s*(?:из|of)\s*(\d{1,3}))?/iu
];
const SEASON_IN_NAME = /(?<![\p{L}\p{N}])(?:сезон[ыа]?\s*[:№]?\s*\d{1,2}(?:\s*[-–—]\s*\d{1,2})?|\d{1,2}\s*(?:-?й\s*)?сезон|season\s*\d{1,2}|S\d{1,2}(?:E\d{1,3}(?:-E?\d{1,3})?)?|сери[ияй]\s*:?\s*\d{1,3}(?:\s*[-–—]\s*\d{1,3})?(?:\s*из\s*(?:\d{1,3}|x+|\?+))?)(?![\p{L}\p{N}])/giu;
const EDITIONS = [
  ["режиссёрская", /режисс[её]рск|director'?s\s*cut/i], ["расширенная", /расширенн|extended/i],
  ["театральная", /театральн|theatrical/i], ["unrated", /unrated|без\s+цензуры/i], ["imax", /\bimax\b/i]
];
/**
 * Версия раздачи подходит к запрошенной? Режиссёрская и расширенная — одна «длинная версия»: «Властелин колец»
 * расширенной зовут режиссёрской, а на трекерах пишут Extended. Не просили — подходит любая.
 */
const ED_DIRECTOR = normTitle("режиссёрская").slice(0, 5);
const ED_EXTENDED = normTitle("расширенная").slice(0, 5);
function editionGroup(edition) {
  const k = normTitle(edition || "").slice(0, 5);
  return k === ED_DIRECTOR || k === ED_EXTENDED ? "длинная" : k;
}
function editionFits(wanted, found) {
  if (!wanted) return true;
  return !!found && editionGroup(found) === editionGroup(wanted);
}
/** Версия по названию раздачи или файла (как у раздач трекеров). */
function editionOfName(name) {
  const ed = EDITIONS.find(([, re]) => re.test(String(name || "")));
  return ed ? ed[0] : null;
}

const SOURCE = { REMUX: "Remux", BDRIP: "BDRip", BLURAY: "Blu-ray", WEBDL: "WEB-DL", WEBRIP: "WEBRip", HDTV: "HDTV", DVDRIP: "DVDRip", CAM: "CAM" };
const RES = { "4K": "2160p", "1080p": "1080p", "720p": "720p", SD: "SD" };

function seasonEpisodes(s) {
  let season = null, season_to = null, episodes = null;
  for (const re of SEASON_RES) {
    const m = re.exec(s);
    if (m) { season = +m[1]; season_to = m[2] && +m[2] > season ? +m[2] : null; break; }
  }
  for (const re of EP_RES) {
    const m = re.exec(s);
    if (m) {
      const from = +m[1], to = m[2] != null ? +m[2] : from;
      const total = m[3] && /^\d+$/.test(m[3]) ? +m[3] : null;
      if (from > 0 && to >= from) { episodes = { from, to, total }; break; }
    }
  }
  return { season, season_to, episodes };
}

// техническая пометка, с которой в имени сцены кончается название: S01, S01E02, 1080p, WEB-DL, x264…
const SCENE_TECH = /(?<![\p{L}\p{N}])(?:s\d{1,2}(?:e\d{1,3})?|\d{3,4}p|4k|uhd|web[ -]?dl|web[ -]?rip|blu[ -]?ray|bd[ -]?rip|br[ -]?rip|bd[ -]?remux|remux|hdtv|hd[ -]?rip|dvd[ -]?rip|[xh][ .]?26[45]|hevc|avc)(?![\p{L}\p{N}])/iu;

/**
 * «Mr.Robot.S01.1080p.WEB-DL», «Dune.2021.1080p.BluRay» → «Mr Robot», «Dune»: название — до первой технической пометки
 * без года перед ней. Без пометок («Blade Runner 2049», русские названия) — как было.
 */
function sceneTitle(n) {
  const spaced = String(n || "").replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  const m = SCENE_TECH.exec(spaced);
  if (!m) return n;
  const head = spaced.slice(0, m.index).replace(/[\s(\[-]*(?:19|20)\d{2}[\s)\]-]*$/u, "").trim();
  return /\p{L}{2}/u.test(head) ? head : n;
}

function cleanName(n) {
  return String(sceneTitle(n) || "").replace(SEASON_IN_NAME, " ").replace(/\([^)]*\)/g, " ").replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ").replace(/^[\s:,.\-–—|]+|[\s:,.\-–—|]+$/g, "").trim();
}

/**
 * Название раздачи → { titles, director, year, year_to, source, res, codec, hdr, dv, bit10, audio, season, season_to, episodes, edition }.
 * RuTracker: «Рус / Orig (Режиссёр) [2010, Страна, жанр, BDRip 1080p] Dub + MVO + Original + Sub»;
 * Kinozal: «Рус / Orig / 2010 / ДБ, СТ / BDRip (1080p)»; Rutor/NNM: «Рус / Orig (2010) BDRip 1080p | D, P».
 */
function parseReleaseTitle(title, tracker) {
  const s = String(title || "").replace(/\s+/g, " ").trim();
  const names = [];
  let director = null, year = null, year_to = null;
  const zone = [];

  const br = s.indexOf("[");
  const segs = (br > 0 ? s.slice(0, br) : s).split(/\s*\/\s*/);
  let lastYearSeg = -1;
  if (br < 0) segs.forEach((g, i) => { if (i > 0 && YEAR_ONLY.test(g)) lastYearSeg = i; });

  if (lastYearSeg > 0) { // Kinozal: названия / год / озвучки / качество
    for (let i = 0; i < lastYearSeg; i++) names.push(segs[i]);
    const m = YEAR_ONLY.exec(segs[lastYearSeg]);
    year = +m[1]; year_to = m[2] && /^\d+$/.test(m[2]) ? +m[2] : null;
    zone.push(segs.slice(lastYearSeg + 1).join(" / "));
  } else {
    let tailStarted = false;
    for (let i = 0; i < segs.length; i++) {
      let g = segs[i];
      if (tailStarted) { zone.push(g); continue; }
      // «(2010) BDRip 1080p» — год в скобках, дальше уже качество (Rutor, NNM)
      const yp = /\(\s*((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2}))?\s*\)/.exec(g);
      if (yp) {
        year = +yp[1]; year_to = yp[2] ? +yp[2] : null;
        zone.push(g.slice(yp.index + yp[0].length));
        g = g.slice(0, yp.index);
        tailStarted = true;
      }
      // «| D, P» — после черты озвучки
      const bar = g.indexOf("|");
      if (bar >= 0 && i === segs.length - 1) { zone.push(g.slice(bar + 1)); g = g.slice(0, bar); }
      // режиссёр — последняя скобка с буквами в последнем сегменте до «[»
      if (br > 0 && i === segs.length - 1 && !tailStarted) {
        const ps = [...g.matchAll(/\(([^()]+)\)/g)].filter(p => /\p{L}{3,}/u.test(p[1]) && !/сери|сезон|season|эпизод/i.test(p[1]));
        if (ps.length) director = ps[ps.length - 1][1].trim();
      }
      names.push(g);
    }
    if (br > 0) {
      const close = s.indexOf("]", br);
      const inside = close > br ? s.slice(br + 1, close) : s.slice(br + 1);
      const after = close > br ? s.slice(close + 1) : "";
      if (year == null) {
        const m = ANY_YEAR.exec(inside);
        if (m) { year = +m[1]; year_to = m[2] ? +m[2] : null; }
      }
      zone.push(after);
      // в скобках бывают и озвучки: «[2010, BDRip 1080p, Dub]» — берём только явные куски
      for (const piece of inside.split(/\s*,\s*/)) { const a = audioToken(piece); if (a) zone.push(piece); }
    }
  }
  if (year == null) {
    const m = ANY_YEAR.exec(s.replace(/\d{3,4}\s*[xх×]\s*\d{3,4}/g, " "));
    if (m) { year = +m[1]; year_to = m[2] ? +m[2] : null; }
  }

  const titles = [...new Set(names.map(cleanName).filter(n => normTitle(n)))];
  const zoneText = zone.join(" | ");
  const audio = audioFromZone(zoneText);

  const p = sc.parse(s, 0, "movie");
  const dv = /(?<![\p{L}\p{N}])(?:dolby\s*vision|dovi|dv)(?![\p{L}\p{N}])/iu.test(s);
  const hdr = /(?<![\p{L}\p{N}])(?:hdr10\+?|hdr10plus|hdr)(?![\p{L}\p{N}])/iu.test(s);
  const bit10 = /10[\s-]?bit|10бит|hi10p/i.test(s);
  const se = seasonEpisodes(s);
  const ed = EDITIONS.find(([, re]) => re.test(s));
  const out = {
    titles, director, year, year_to,
    source: SOURCE[p.ripType] || null, res: RES[p.resolution] || null, codec: p.codec || null,
    hdr, dv, bit10, audio, season: se.season, season_to: se.season_to, episodes: se.episodes,
    edition: ed ? ed[0] : null, tracker: tracker || null
  };
  Object.defineProperty(out, "_sc", { value: p });
  return out;
}

// ---- описание раздачи RuTracker (MediaInfo) -----------------------------------------------------
function htmlText(html) {
  return String(html || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(?:p|div|li|span|pre)>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/[ \t]+/g, " ");
}
function audioFromLine(line) {
  const out = [];
  for (const kind of ["dub", "mvo", "dvo", "avo"]) if (KIND_WORDS[kind].test(line)) { out.push({ kind }); break; }
  const studio = studioOf(line), author = authorOf(line);
  if (out.length) { if (studio || author) out[0].name = studio || author; }
  else if (studio) out.push({ kind: "studio", name: studio });
  else if (author) out.push({ kind: "avo", name: author });
  else if (KIND_WORDS.original.test(line)) out.push({ kind: "original" });
  return out;
}

/** Описание раздачи → { audio, video:{codec,width,height,fps,kbps,bit10,hdr}, mediainfo:true } или null. */
function parseRutrackerTopic(html) {
  const text = htmlText(html);
  const audio = [];
  let video = null;
  const vm = /(?:^|\n)\s*(?:Видео|Video)(?:\s*#?\d+)?\s*[:：]\s*([^\n]+)/i.exec(text);
  if (vm) {
    const v = vm[1];
    const codec = /hevc|h\.?265|x265/i.test(v) ? "HEVC" : /av1/i.test(v) ? "AV1" : /avc|h\.?264|x264/i.test(v) ? "AVC" : /xvid|divx|mpeg-?4/i.test(v) ? "OTHER" : null;
    const wh = /(\d{3,4})\s*[xх×]\s*(\d{3,4})/i.exec(v);
    const fps = /(\d{2,3}(?:[.,]\d{1,3})?)\s*(?:fps|кадр)/i.exec(v);
    const kb = /(\d[\d\s]{0,8})\s*(kbps|кбит|kb\/s|mbps|мбит)/i.exec(v);
    let kbps = kb ? +kb[1].replace(/\s/g, "") : null;
    if (kb && /^m/i.test(kb[2]) && kbps != null) kbps *= 1000;
    const hdr = /dolby\s*vision|\bdv\b|dovi/i.test(v) ? (/hdr10/i.test(v) ? "DV+HDR10" : "DV") : /hdr10\+/i.test(v) ? "HDR10+" : /hdr10|\bhdr\b|\bpq\b|smpte\s*st\s*2084/i.test(v) ? "HDR10" : /\bhlg\b/i.test(v) ? "HLG" : null;
    video = { codec, width: wh ? +wh[1] : null, height: wh ? +wh[2] : null, fps: fps ? +fps[1].replace(",", ".") : null, kbps, bit10: /10\s*-?\s*bit|10\s*бит/i.test(v), hdr };
  }
  for (const m of text.matchAll(/(?:^|\n)\s*(?:Аудио|Audio)(?:\s*#?\s*\d+)?\s*[:：]\s*([^\n]+)/gi)) {
    for (const a of audioFromLine(m[1])) addAudio(audio, a);
  }
  if (/(?:^|\n)\s*(?:Субтитры|Subtitles)\s*[:：]\s*(?!нет|отсутств)[^\n]*\S/i.test(text)) addAudio(audio, { kind: "sub" });
  if (!video && !audio.length) return null;
  return { audio, video: video || { codec: null, width: null, height: null, fps: null, kbps: null, bit10: false, hdr: null }, mediainfo: true };
}

// ---- совпадение с фильмом ------------------------------------------------------------------------
const TRANSLIT = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sh", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya" };
function latin(s) {
  return normTitle(String(s || "").normalize("NFD").replace(/\p{M}+/gu, "")).replace(/[а-я]/g, c => TRANSLIT[c] ?? c)
    .replace(/kh/g, "h").replace(/ts/g, "c").replace(/j/g, "y").replace(/w/g, "v").replace(/x/g, "ks").replace(/q/g, "k");
}
function levenshtein(a, b, max) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
function nameSimilarityNorm(x, lx, y, ly) {
  if (!x || !y) return 0;
  if (x === y) return 1;
  const allow = Math.floor(Math.max(x.length, y.length) / 8);
  if (allow > 0 && levenshtein(x, y, allow) <= allow) return 0.8;
  const a = lx ?? latin(x), b = ly ?? latin(y);
  if (a === b) return 0.7;
  const la = Math.floor(Math.max(a.length, b.length) / 8);
  if (la > 0 && levenshtein(a, b, la) <= la) return 0.6;
  return 0;
}
/** 1 — точно, 0.8 — с опечаткой (одна на 8 букв), 0.6 — по транслиту, 0 — нет. */
function nameSimilarity(a, b) {
  return nameSimilarityNorm(normTitle(a), null, normTitle(b), null);
}
function surname(name) { const w = normTitle(String(name || "").normalize("NFD").replace(/\p{M}+/gu, "")).split(" "); return w[w.length - 1] || ""; }

function prepareFilm(film) {
  const rawNames = [film.title, film.original, ...(Array.isArray(film.titles) ? film.titles : [])].filter(Boolean);
  const normNames = rawNames.map(normTitle).filter(Boolean);
  const latinNames = normNames.map(latin);
  const dirSurnames = (film.directors || []).filter(Boolean).map(surname).filter(Boolean);
  const dirLatin = dirSurnames.map(latin);
  const seqNames = [film.title, film.original].filter(Boolean).map(normTitle).filter(Boolean);
  const relQueries = [film.title, film.original].filter(Boolean).map(name => (film.year ? `${name} ${film.year}` : name));
  return { normNames, latinNames, dirSurnames, dirLatin, seqNames, relQueries };
}

/** Подходит ли разобранная раздача к фильму TMDB → { ok, confidence, why, director:"match"|"mismatch"|null }. */
function matchFilm(parsed, film, prep) {
  const pf = prep || prepareFilm(film);
  let best = 0;
  for (const t of parsed.titles || []) {
    const nt = normTitle(t);
    if (!nt) continue;
    let lt = null;
    for (let i = 0; i < pf.normNames.length; i++) {
      const nf = pf.normNames[i];
      if (nt === nf) { best = 1; break; }
      const allow = Math.floor(Math.max(nt.length, nf.length) / 8);
      if (allow > 0 && levenshtein(nt, nf, allow) <= allow) { if (0.8 > best) best = 0.8; continue; }
      if (lt === null) lt = latin(nt);
      const lf = pf.latinNames[i];
      if (lt === lf) { if (0.7 > best) best = 0.7; continue; }
      const la = Math.floor(Math.max(lt.length, lf.length) / 8);
      if (la > 0 && levenshtein(lt, lf, la) <= la && 0.6 > best) best = 0.6;
    }
    if (best === 1) break;
  }
  if (!best) return { ok: false, confidence: 0, why: "другое название", director: null };
  let confidence = best >= 1 ? 0.6 : best * 0.6;
  let why = best >= 1 ? "название совпало" : best >= 0.8 ? "название с опечаткой" : "название по транслиту";

  if (film.year && parsed.year) {
    const tv = film.type === "tv";
    const lo = film.year - 1, hi = tv ? (film.year_to ? film.year_to + 1 : Infinity) : film.year + 1;
    const ry = parsed.year, ryTo = parsed.year_to || parsed.year;
    const inRange = tv ? ryTo >= lo && ry <= hi : ry >= lo && ry <= hi;
    if (!inRange) return { ok: false, confidence: 0, why: `другой год (${parsed.year})`, director: null };
    confidence += ry === film.year ? 0.2 : 0.1;
  }

  let director = null;
  if (pf.dirSurnames.length && parsed.director) {
    const rel = normTitle(parsed.director).split(" ").filter(w => w.length >= 3);
    const relLatin = rel.map(latin);
    let hit = false;
    for (let i = 0; i < pf.dirSurnames.length && !hit; i++) {
      const sn = pf.dirSurnames[i], sl = pf.dirLatin[i];
      for (let j = 0; j < rel.length; j++) {
        if (nameSimilarityNorm(rel[j], relLatin[j], sn, sl) > 0) { hit = true; break; }
      }
    }
    director = hit ? "match" : "mismatch";
    if (hit) { confidence += 0.2; why += ", режиссёр совпал"; } else { confidence -= 0.3; why += ", другой режиссёр"; }
  }
  return { ok: true, confidence: Math.max(0.05, Math.min(1, Math.round(confidence * 100) / 100)), why, director };
}

// ---- озвучка: пожелания ----------------------------------------------------------------------------
/** Совпадает ли пожелание («дубляж», «OnWave», «оригинал») с озвучкой раздачи. */
function audioMatches(audio, wish) {
  const w = String(wish || "").trim();
  if (!w) return false;
  const studio = studioOf(w);
  const kind = !studio && Object.keys(KIND_WORDS).find(k => KIND_WORDS[k].test(w));
  if (kind) return audio.some(a => a.kind === kind);
  const nw = normTitle(studio || w);
  return audio.some(a => {
    if (!a.name) return false;
    const na = normTitle(a.name);
    return na === nw || na.includes(nw) || nw.includes(na);
  });
}
function audioLabel(a) { return a.name || KIND_LABEL[a.kind] || a.kind; }
function bestRuAudio(audio) {
  for (const k of ["dub", "studio", "mvo", "dvo", "avo"]) { const a = audio.find(x => x.kind === k); if (a) return a; }
  return null;
}

// ---- оценка (§2.5) ----------------------------------------------------------------------------------
function gbText(bytes) { const g = bytes / GB; return (g >= 10 ? Math.round(g) : Math.round(g * 10) / 10).toString().replace(".", ",") + " ГБ"; }
function seedsText(n) {
  const m10 = n % 10, m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? "сид" : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? "сида" : "сидов";
  return `${n} ${w}`;
}
function episodesInRelease(parsed, film) {
  if (parsed.episodes) return parsed.episodes.to - parsed.episodes.from + 1;
  return (film.season_episodes || 10) * seasonsInRelease(parsed);
}

/** Сколько сезонов в раздаче («Сезоны: 1-4» → 4). */
function seasonsInRelease(parsed) {
  return parsed.season != null && parsed.season_to > parsed.season ? parsed.season_to - parsed.season + 1 : 1;
}

/**
 * Доля нужного сезона в раздаче из нескольких сезонов (для ORDER_MAX_GB): по сериям, если известно их число всего,
 * иначе поровну на сезон. Один сезон — 1.
 */
function seasonShare(parsed, film) {
  const n = seasonsInRelease(parsed);
  if (n <= 1) return 1;
  const all = parsed.episodes ? parsed.episodes.to - parsed.episodes.from + 1 : 0;
  const one = Number(film.season_episodes) || 0;
  return all > 0 && one > 0 && one < all ? one / all : 1 / n;
}
function shortLabel(parsed) {
  const src = parsed.source === "Remux" ? "ремукс" : parsed.source === "CAM" ? "экранка" : parsed.source || "раздача";
  const res = parsed.res === "2160p" ? "4K" : parsed.res || "";
  return [src, res].filter(Boolean).join(" ");
}
function labelOf(cand) {
  const p = cand.parsed;
  const q = [p.source, p.res === "2160p" ? "4K" : p.res].filter(Boolean).join(" ");
  const a = bestRuAudio(p.audio) || p.audio[0];
  return [q, a ? audioLabel(a) : null, cand.size ? gbText(cand.size) : null].filter(Boolean).join(" · ");
}
function wantList(want) { return want && Array.isArray(want.audio) ? want.audio.filter(Boolean) : []; }
function episodesMissing(parsed, wantEps) {
  if (!wantEps || !wantEps.length || !parsed.episodes) return [];
  return wantEps.filter(e => e < parsed.episodes.from || e > parsed.episodes.to);
}
function epsText(list) { return list.length > 1 && list[list.length - 1] - list[0] === list.length - 1 ? `${list[0]}–${list[list.length - 1]}` : list.join(", "); }

/** Жёсткие фильтры и баллы → { score, reasons, rejected, short, match }. cand: { title, size, seeders, parsed?, in_library, cached }. */
function scoreCandidate(cand, film, want, weights, opts = {}) {
  const W = opts._W || { ...DEFAULT_WEIGHTS, ...(weights || {}) };
  const cfg = (!opts.maxGb || !opts.maxPackGb) ? settings() : null;
  const maxGb = opts.maxGb || cfg.maxGb;
  const maxPackGb = opts.maxPackGb || cfg.maxPackGb;
  const parsed = cand.parsed || parseReleaseTitle(cand.title, cand.tracker);
  const title = String(cand.title || "");
  const size = Number(cand.size) || 0, seeders = Number(cand.seeders) || 0;
  const reject = (reason, short) => ({ score: -Infinity, reasons: [], rejected: reason, short: short || reason, match: null });

  if (sc.isTrailerOrTeaser(title)) return reject("трейлер");
  if (sc.isNonVideo(title, cand.category)) return reject("не видео");
  if (parsed.source === "CAM") return reject("экранка (CAM/TS)", "экранка");
  // раздача медиатеки уже опознана (индекс TMDB): название не сверяем — «LOTR the Fellowship…» это тот же фильм
  const match = opts.known ? { ok: true, confidence: 1, director: null } : matchFilm(parsed, film, opts._filmPrep);
  if (!match.ok) return reject(match.why);
  if (want && want.edition) {
    if (!editionFits(want.edition, parsed.edition)) return reject(`не та версия (нужна ${want.edition})`, "не та версия");
  }
  if (seeders <= 0 && !cand.in_library && !cand.cached) return reject("нет сидов");
  if (film.type === "tv") {
    const ws = want && want.season;
    if (ws) {
      if (parsed.season == null) { if (ws !== 1 && !sequelSeason(title, film, ws, opts._filmPrep)) return reject("сезон не указан"); }
      else if (ws < parsed.season || ws > (parsed.season_to || parsed.season)) return reject(`другой сезон (${parsed.season})`, "другой сезон");
    }
    const missing = episodesMissing(parsed, want && want.episodes);
    if (missing.length) return reject(`нет серий ${epsText(missing)}`);
  }
  // из раздачи нескольких сезонов кодируется только нужный: ORDER_MAX_GB — на его долю, вся раздача — до ORDER_PACK_MAX_GB
  const share = film.type === "tv" && want && want.season ? seasonShare(parsed, film) : 1;
  if (share < 1) {
    if (size > maxPackGb * GB) return reject(`набор сезонов больше ${maxPackGb} ГБ — ${gbText(size)}`, gbText(size));
    if (size * share > maxGb * GB) return reject(`сезон из набора больше ${maxGb} ГБ — ~${gbText(size * share)}`, gbText(size));
  } else if (size > maxGb * GB) return reject(`больше ${maxGb} ГБ — ${gbText(size)}`, gbText(size));

  let score = 0;
  const reasons = [];
  if (film.type === "tv" && want && want.season && parsed.season_to && parsed.season_to > parsed.season) {
    score += W.season_pack;
    reasons.push(`сезон ${want.season} из раздачи сезонов ${parsed.season}–${parsed.season_to} (~${gbText(size * share)} из ${gbText(size)})`);
  }
  if (cand.in_library) { score += W.in_library; reasons.push("уже в AllDebrid"); }
  if (cand.cached) { score += W.cached; reasons.push("в кэше AllDebrid"); }

  const wishes = wantList(want);
  const audio = parsed.audio || [];
  if (wishes.length) {
    const hit = wishes.find(w => audioMatches(audio, w));
    if (hit) { score += W.audio_wanted; reasons.push(`есть ${hit}`); }
  } else {
    const ru = bestRuAudio(audio);
    if (ru) { score += W.audio_ru; reasons.push(`есть ${audioLabel(ru)}`); }
  }

  if (parsed.res === "1080p") score += W.res_1080;
  else if (parsed.res === "720p") score += W.res_720;
  else if (parsed.res === "2160p") score += W.res_2160;
  // разрешение не указано — на трекерах так пишут только SD (сайт и подписывает такие «SD»)
  else if (parsed.res === "SD" || !parsed.res) score += W.res_sd;

  const eps = film.type === "tv" ? episodesInRelease(parsed, film) : 1;
  const runtimeMin = Number(film.runtime_min) || (film.type === "tv" ? 45 : 110);
  const hours = Math.max(0.25, (runtimeMin * eps) / 60);
  const mbps = size > 0 ? (size * 8) / (hours * 3600 * 1e6) : 0;
  // видео — из MediaInfo описания, иначе по размеру минус звук (≈ audio_track_mbps на озвучку, хотя бы одна)
  const tracks = Math.max(1, (parsed.audio || []).filter(a => a.kind !== "sub").length);
  const videoMbps = Number(parsed.video_kbps) > 0 ? parsed.video_kbps / 1000 : Math.max(0, mbps - tracks * W.audio_track_mbps);
  const lo = W.top_1080_mbps * W.bitrate_sweet_from, hi = W.top_1080_mbps * W.bitrate_sweet_to;
  if (parsed.res === "1080p" && videoMbps > 0) {
    if (videoMbps >= lo && videoMbps < hi) { score += W.bitrate_sweet; reasons.push(`битрейт ${Math.round(videoMbps)} Мбит/с`); }
    else if (videoMbps >= hi) { score += W.bitrate_high; reasons.push(`битрейт ${Math.round(videoMbps)} Мбит/с`); }
    else if (videoMbps < W.top_1080_mbps * W.bitrate_low_share) score += W.bitrate_low;
  }
  if (parsed.codec === "HEVC" && !parsed.bit10 && !parsed.hdr && !parsed.dv && mbps > 0 && mbps <= W.hevc_light_mbps) score += W.hevc_light;

  if (parsed.dv && !parsed.hdr) score += W.dv_no_hdr10;
  else if (parsed.hdr || parsed.dv) score += W.hdr;
  else score += W.sdr;
  const hdrText = parsed.dv ? " Dolby Vision" : parsed.hdr ? " HDR" : " без HDR";
  reasons.push(((parsed.res === "2160p" ? "4K" : parsed.res) || "качество неизвестно") + hdrText);

  if (parsed.source === "WEB-DL" || parsed.source === "BDRip") score += W.webdl_bdrip;
  else if (parsed.source === "Remux") score += W.remux;

  // штраф за вес — только сверх окна битрейта (×to), иначе выигрывают просто самые маленькие раздачи
  const gbph = size / GB / hours;
  const freeGbph = Math.max(W.gb_per_hour_free, (hi + tracks * W.audio_track_mbps) * 1e6 * 3600 / 8 / GB);
  if (gbph > freeGbph) score += W.gb_per_hour * (gbph - freeGbph);

  score += Math.min(W.seed_max, W.seed * seeders);
  if (seeders > 0) reasons.push(seedsText(seeders));

  const kind = film.type === "tv" ? "series" : "movie";
  const hit = { title, seeders, release: parsed._sc || sc.parse(title, size, kind) };
  const relQueries = (opts._filmPrep && opts._filmPrep.relQueries) ||
    [film.title, film.original].filter(Boolean).map(name => (film.year ? `${name} ${film.year}` : name));
  let rel = 0;
  for (const q of relQueries) rel = Math.max(rel, sc.relevance(hit, q));
  score += rel / W.relevance_div;

  if (match.director === "match") score += W.director;
  else if (match.director === "mismatch") score += W.director_mismatch;

  return { score: Math.round(score * 10) / 10, reasons, rejected: null, short: null, match };
}

/** «есть дубляж, 1080p без HDR, 48 сидов; ремукс 4K отброшен — 61 ГБ». */
function reasonText(best, rejected) {
  const parts = [];
  if (best && best.reasons && best.reasons.length) parts.push(best.reasons.join(", "));
  // Интересно пользователю то, что отброшено по качеству или размеру, а не чужие фильмы.
  const pool = (rejected || []).filter(r => r.label && r.short && !/название|год|режисс|трейлер|не видео/.test(r.reason));
  const notable = pool.find(r => /ГБ/.test(r.short)) || pool[0];
  if (notable) parts.push(`${notable.label} отброшен${notable.label.endsWith("а") ? "а" : ""} — ${notable.short}`);
  return parts.join("; ");
}

// ---- поиск ----------------------------------------------------------------------------------------------
function trackerKey(name) { return String(name || "").split("·")[0].toLowerCase().replace(/[^a-z0-9а-я]/g, ""); }
function hashOf(r) {
  const h = String(r.infoHash || "").trim().toLowerCase();
  if (/^[0-9a-f]{40}$/.test(h)) return h;
  const m = /xt=urn:btih:([0-9a-z]{32,40})/i.exec(String(r.magnet || ""));
  return m && m[1].length === 40 ? m[1].toLowerCase() : null;
}

/** «Бегущие по краю 2 / Edgerunners 2» — второй сезон без слова «сезон»: сразу после названия стоит номер ws. */
function sequelSeason(title, film, ws, prep) {
  const t = ` ${normTitle(title)} `;
  const names = prep ? prep.seqNames : [film.title, film.original].filter(Boolean).map(normTitle).filter(Boolean);
  return names.some(n => t.includes(` ${n} ${ws} `));
}

/** Фразы поиска: русское, оригинальное, оригинальное + год; для сериала — с «сезон N» / «S0N». Не больше 4, без повторов. */
function phrasesFor(film, want) {
  const t = film.title, o = film.original && film.original !== film.title ? film.original : null;
  const season = want && want.season;
  let list;
  if (film.type === "tv" && season) {
    const s2 = String(season).padStart(2, "0");
    list = [t && `${t} сезон ${season}`, o && `${o} S${s2}`, t, o];
  } else {
    list = [t, o, (o || t) && film.year ? `${o || t} ${film.year}` : null, t && film.year ? `${t} ${film.year}` : null];
  }
  const seen = new Set(), out = [];
  for (const q of list) {
    if (!q) continue;
    const n = normTitle(q);
    if (!n || seen.has(n)) continue;
    seen.add(n); out.push(q);
    if (out.length >= 4) break;
  }
  return out;
}

async function pool(items, n, fn, stop) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !(stop && stop())) { const k = i++; await fn(items[k], k); }
  });
  await Promise.all(workers);
}

function mergeInto(map, key, c) {
  const prev = map.get(key);
  if (!prev) { map.set(key, c); return; }
  const best = c.seeders > prev.seeders ? c : prev, other = best === c ? prev : c;
  map.set(key, {
    ...best, infoHash: best.infoHash || other.infoHash, magnet: best.magnet || other.magnet,
    lazy: best.lazy || other.lazy, result_id: best.result_id || other.result_id,
    sources: [...new Set([...(prev.sources || []), ...(c.sources || [])])],
    in_library: prev.in_library || c.in_library, topic: best.topic || other.topic
  });
}

/**
 * Поиск раздачи для фильма TMDB.
 * → { candidates, rejected:[{title, reason, short, label}], providers:[{name, ok, count, error, ms}], tookMs, allFailed, phrases }
 */
async function find(film, want, opts = {}) {
  const t0 = Date.now();
  const cfg = settings();
  const deadlineMs = opts.deadlineMs || cfg.deadlineMs;
  const providersList = opts.providersList || cfg.providers;
  const maxGb = opts.maxGb || cfg.maxGb;
  const library = opts.libraryHashes || new Set();
  const weights = opts.weights;
  let searchMod = null;
  const lib = () => searchMod || (searchMod = require("../../search"));
  const search = opts.search || ((q, o) => lib().search(q, o));
  const resolveLazy = opts.resolveLazy || (c => {
    const s = lib();
    const r = s.getResult(c.result_id) || {};
    return (s.resolveLazyDetailed || s.resolveLazy)(r);
  });
  want = want || {};

  let timedOut = false;
  let timer;
  const deadline = new Promise(res => { timer = setTimeout(() => { timedOut = true; res(); }, deadlineMs); });
  try {
    const left = () => deadlineMs - (Date.now() - t0);

    const provRows = new Map(); // trackerKey -> row
    const raw = new Map();
    let rawGen = 0;
    const phrases = phrasesFor(film, want);

    const takeResponse = (resp) => {
      for (const p of (resp && resp.providers) || []) {
        const key = trackerKey(p.name);
        const prev = provRows.get(key);
        const row = prev ? { ...prev, ok: prev.ok || !!p.ok, count: prev.count + (Number(p.count) || 0), ms: Math.max(prev.ms || 0, Number(p.ms) || 0), error: prev.ok || p.ok ? null : (p.error || prev.error || null) }
          : { name: p.name, ok: !!p.ok, count: Number(p.count) || 0, error: p.ok ? null : (p.error || "ошибка"), ms: Number(p.ms) || 0 };
        provRows.set(key, row);
        if (opts.onProvider) try { opts.onProvider({ ...row }); } catch {}
      }
      for (const r of (resp && resp.results) || []) {
        if (!r || !r.title) continue;
        const tracker = r.providerKey || trackerKey(r.provider) || null;
        const infoHash = hashOf(r);
        const magnet = typeof r.magnet === "string" && r.magnet.startsWith("magnet:") ? r.magnet : null;
        const lazyId = r.lazy ? (r.lazy.id ?? r.lazy.topic ?? r.lazy.t ?? JSON.stringify(r.lazy)) : (!infoHash && !magnet ? r.id : null);
        const lazy = lazyId != null ? { tracker, id: String(lazyId) } : null;
        const c = {
          key: null, infoHash, magnet, lazy, result_id: r.id || null, tracker, title: String(r.title),
          size: Number(r.size) || 0, seeders: Number(r.seeders) || 0, sources: r.sources || (r.provider ? [r.provider] : []),
          category: typeof r.category === "string" ? r.category : null, in_library: false, cached: false
        };
        const key = infoHash ? `h:${infoHash}` : lazy ? `l:${tracker}:${lazy.id}` : `t:${tracker}:${normTitle(r.title)}:${c.size}`;
        mergeInto(raw, key, c);
        rawGen++;
      }
    };

    let stageCut = false;
    const work = pool(phrases, 2, async (q) => {
      // ответ каждого трекера — сразу: зависший (Rutor молчит 10 с) не отнимает ответы остальных
      let streamed = false;
      const onProvider = part => {
        streamed = true;
        if (!timedOut) takeResponse(part);
      };
      try {
        const resp = await search(q, { providers: providersList, onProvider });
        if (!timedOut && !streamed) takeResponse(resp); // ответ из кэша поиска приходит целиком
      } catch (err) {
        if (!timedOut) takeResponse({ providers: providersList.map(name => ({ name, ok: false, count: 0, error: String(err && err.message || err).slice(0, 160) })) });
      }
    }, () => timedOut || stageCut);
    // Ответы уже есть, а кто-то отстаёт: не ждать его до конца срока — время нужно на ссылки RuTracker и MediaInfo.
    // Ответившие позже, до срока, всё равно войдут в итог
    let stageTimer;
    const stage = new Promise(res => { stageTimer = setTimeout(res, Math.max(deadlineMs * 0.6, deadlineMs - 3000)); });
    await Promise.race([work, deadline, stage.then(() => {
      if (!raw.size) return Promise.race([work, deadline]);
      stageCut = true;
      return null;
    })]);
    clearTimeout(stageTimer);

    // Оценка: сначала предварительная, по ней — разрешение magnet у 5 лучших «ленивых».
    const W = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
    const filmPrep = prepareFilm(film);
    const scoreOpts = { maxGb, maxPackGb: opts.maxPackGb || cfg.maxPackGb, _W: W, _filmPrep: filmPrep };
    const evalCache = new Map(); // key → { c, accItem, rejItem }
    const evaluate = (map, dirtyKeys = null) => {
      const acc = [], rej = [];
      for (const [key, c] of map) {
        const cached = dirtyKeys && !dirtyKeys.has(key) ? evalCache.get(key) : null;
        if (cached && cached.c === c) {
          if (cached.rejItem) rej.push(cached.rejItem);
          else acc.push(cached.accItem);
          continue;
        }
        c.key = key;
        c.in_library = !!(c.infoHash && library.has(c.infoHash));
        c.parsed = c.parsed || parseReleaseTitle(c.title, c.tracker);
        const s = scoreCandidate(c, film, want, weights, scoreOpts);
        if (s.rejected) {
          const rejItem = { title: c.title, reason: s.rejected, short: s.short, label: shortLabel(c.parsed), tracker: c.tracker, size: c.size };
          rej.push(rejItem);
          evalCache.set(key, { c, accItem: null, rejItem });
        } else {
          const accItem = { ...c, score: s.score, reasons: s.reasons, confidence: s.match.confidence };
          acc.push(accItem);
          evalCache.set(key, { c, accItem, rejItem: null });
        }
      }
      acc.sort((a, b) => b.score - a.score || b.seeders - a.seeders);
      return { acc, rej };
    };
    const genBefore = rawGen;
    const initial = evaluate(raw);
    const { acc } = initial;

    let resolvedCount = 0;
    const dirtyKeys = new Set();
    const toResolve = acc.slice(0, 5).filter(c => !c.infoHash && c.lazy);
    if (toResolve.length && left() > 0) {
      const resolved = new Map();
      const resolving = pool(toResolve, 3, async (c) => {
        try {
          const x = await resolveLazy(c);
          const magnet = typeof x === "string" ? x : x && x.magnet;
          const infoHash = hashOf({ infoHash: x && x.infoHash, magnet });
          const html = x && typeof x === "object" ? (x.html || x.topic || null) : null;
          if (infoHash || magnet || html) resolved.set(c.key, { magnet: magnet || null, infoHash, html });
        } catch {}
      }, () => timedOut);
      await Promise.race([resolving, deadline]);
      resolvedCount = resolved.size;
      if (resolved.size) {
        const next = new Map();
        for (const [key, c] of raw) {
          const r = resolved.get(key);
          if (r) {
            c.magnet = r.magnet || c.magnet; c.infoHash = r.infoHash || c.infoHash;
            if (r.html) {
              const t = parseRutrackerTopic(r.html);
              if (t) {
                const p = { ...c.parsed, audio: [...c.parsed.audio], mediainfo: true };
                if (c.parsed._sc) Object.defineProperty(p, "_sc", { value: c.parsed._sc });
                for (const a of t.audio) addAudio(p.audio, a);
                const v = t.video;
                if (v.codec) p.codec = v.codec;
                if (v.bit10) p.bit10 = true;
                if (v.kbps) p.video_kbps = v.kbps;
                if (v.hdr) { p.dv = /DV/.test(v.hdr); p.hdr = /HDR|HLG/.test(v.hdr); }
                if (v.height) p.res = v.height >= 1600 || v.width >= 3000 ? "2160p" : v.height >= 800 || v.width >= 1800 ? "1080p" : v.height >= 576 || v.width >= 1200 ? "720p" : "SD";
                c.parsed = p;
              }
            }
          }
          const targetKey = c.infoHash ? `h:${c.infoHash}` : key;
          if (r || targetKey !== key || next.has(targetKey)) dirtyKeys.add(targetKey);
          mergeInto(next, targetKey, c);
        }
        raw.clear();
        for (const [k, v] of next) raw.set(k, v);
      }
    }
    clearTimeout(timer);

    const final = resolvedCount === 0 && rawGen === genBefore ? initial : evaluate(raw, dirtyKeys);
    for (const name of providersList) {
      const key = trackerKey(name);
      if (!provRows.has(key)) {
        const row = { name, ok: false, count: 0, error: timedOut || stageCut ? "не успел ответить" : "нет ответа", ms: null };
        provRows.set(key, row);
        if (opts.onProvider) try { opts.onProvider({ ...row }); } catch {}
      }
    }
    const providers = [...provRows.values()];
    const candidates = final.acc.map(c => ({
      key: c.key, infoHash: c.infoHash || null, magnet: c.magnet || null, lazy: c.lazy || null, result_id: c.result_id || null,
      tracker: c.tracker, sources: c.sources, title: c.title, size: c.size, seeders: c.seeders, parsed: c.parsed,
      in_library: !!c.in_library, cached: !!c.cached, score: c.score, reasons: c.reasons, confidence: c.confidence,
      label: labelOf(c), eta_s: null
    }));
    return {
      candidates, rejected: final.rej, providers, phrases,
      tookMs: Date.now() - t0, timedOut,
      allFailed: providers.length === 0 || providers.every(p => !p.ok)
    };
  } finally {
    clearTimeout(timer); // таймер снимается при любом выходе, в том числе по исключению
  }
}

module.exports = {
  parseReleaseTitle, parseRutrackerTopic, matchFilm, scoreCandidate, find, reasonText,
  audioMatches, phrasesFor, nameSimilarity, settings, DEFAULT_WEIGHTS, STUDIOS, normTitle, editionFits, editionOfName
};

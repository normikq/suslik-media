"use strict";

const fs = require("fs");
const { parseEdition, parseMediaName, stripEdition } = require("./title-parser");
const crypto = require("crypto");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");
const { readCandidate } = require("./gemini-response");

// ---- «Определить через ИИ» -------------------------------------------------------------------------------------
// Регулярки остаются основным путём. Когда они ошиблись, тот, кто добавил раздачу, может спросить Gemini: модель
// получает название раздачи и пути видеофайлов (без них не понять сезон) и возвращает { base, season }. Раздачи одной
// плитки (версии и сезоны, слитые по названию) уходят одним вызовом: у каждой свой ответ, кулдаун тратится один раз.
// Ответ не детерминирован даже при temperature 0, поэтому считается один раз и дальше берётся из хранилища:
// по ключу из нормализованного названия и состава файлов (та же раздача, добавленная заново, — без нового вызова).
// Результат — только предложение (status "suggested"): цифры в названии модель может понять неверно («Тачки 2» →
// «Тачки»). Название плитки, постер и группировка берут его, когда владелец подтвердил ("accepted"); отклонённый
// ("rejected") и пустой ("none") тоже хранятся. Спросить заново (force) может только админ библиотеки.
// Кулдаун — на пользователя (u_<id> или устройство), дневной лимит — на весь сервер: сбой клиента не сожжёт бюджет.
// Ответы 429/503 от Gemini, таймаут и сеть попытку не списывают и кулдаун не запускают.
// Хранится ai-titles.json: { r: { key: результат }, i: { magnetId: key }, c: { owner: когда звал }, d: счётчики дня, s: итоги }.
const API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const TIMEOUT_MS = 20000;
const MAX_FILES = 150;
const MAX_BATCH = 10; // раздач в одном вызове
const BATCH_FILES = 300; // путей на весь вызов (у каждой раздачи не меньше 20)
const MAX_PATH = 200;
const MAX_RESULTS = 5000;
const OWNER_RE = /^(?:[a-f0-9]{32}|u_\d{1,25})$/;
const VIDEO_EXT = /\.(mkv|mp4|avi|mov|webm|m4v|m2ts|ts|iso|wmv|mpg|mpeg|vob)$/i;
const STATUSES = new Set(["suggested", "accepted", "rejected", "none"]);
const KINDS = new Set(["movie", "series", "collection"]);
const EDITIONS = new Set(["theatrical", "extended", "directors_cut", "unrated", "remastered", "default"]);

function canonicalNormalize(s) {
  return String(s || "")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "") || "unknown";
}

function canonicalIdOf(info) {
  if (!info) return null;
  const isSeries = info.kind === "series" || (Number.isInteger(info.season) && info.season > 0);
  const kind = isSeries ? "s" : "m";
  const title = canonicalNormalize(info.original || info.base || "unknown");
  const edition = info.edition || "default";
  if (kind === "m") {
    const year = info.year ? `_${info.year}` : "";
    return `m:${title}${year}:${edition}`;
  } else {
    const season = Number.isInteger(info.season) && info.season > 0 ? `_s${info.season}` : "";
    return `s:${title}${season}:${edition}`;
  }
}

// Версия ответа: 2 — с типом раздачи (kind), 3 — сезон без пометок в раздаче («Show 2 - 01», «Show - 01»),
// 4 — сезон из числа после названия (seasonFromName), 5 — без пометок верим модели, «Part 2» — не сезон (прогон
// scripts/aititle-eval.js 27.10), 6 — оригинальное название и год (original, year) для поиска постера в TMDB,
// 7 — монтажная версия (edition) и канонический идентификатор (canonical_id), 8 — русские оригиналы в транслите,
// 9 — нормализация названий и монтажных версий (edition отдельно от base/original).
// Ответ старой версии можно спросить заново (stale в медиатеке), кроме принятого или отклонённого: решение владельца
// не теряется от смены версии (переспросить его — только force).
const VERSION = 9;
const NONE_RETRY_MS = 3600 * 1000; // «нет ответа» можно спросить заново через час (остальные решения — только force)

const PROMPT = [
  "Ты получаешь одну или несколько торрент-раздач: номер, название и пути видеофайлов. Для каждой раздачи верни объект.",
  "n — её номер.",
  "base — название для показа: русское, если оно есть в раздаче или у фильма есть русское прокатное название; если",
  "название записано транслитом (\"Kak.priruchit.lisu\") — по-русски кириллицей (\"Как приручить лису\"); иначе оригинальное.",
  "original — оригинальное название, как в TMDB и IMDb (\"Dune\", \"The Bear\", \"Shingeki no Kyojin\" — нет: если оригинал",
  "не латиницей, то официальное английское — \"Attack on Titan\"); для русского фильма или сериала — русское.",
  "Транслит в раздаче русского или советского фильма или сериала (\"Zavod\", \"Brat\", \"Durak\") не является латинским",
  "оригиналом: и base, и original пиши по-русски кириллицей (\"Завод\", \"Брат\", \"Дурак\"), никогда не транслитом.",
  "Оба названия: слова через пробел (не через точки и подчёркивания), без года, качества, кодеков, озвучки, студии,",
  "номера сезона и серии, без слов \"трилогия\", \"коллекция\", \"сборник\", \"полный сериал\" (у сборника — название",
  "франшизы: \"Матрица\", а не \"Матрица: Трилогия\"); цифры, которые входят в само название (\"Тачки 2\", \"1+1\"), оставь.",
  "Для всех типов (movie, series, films[]) base и original — строго каталожное название как в TMDB/IMDb (включая номер",
  "части сиквела, например \"Человек-паук 2\"), без монтажной версии. Любые обозначения монтажной версии",
  "(Director's Cut, Final Cut, Extended, Special Edition, Redux, Unrated, 2.1 и т. п.) выноси только в edition.",
  "Примеры: Spider-Man 2.1 → base: \"Человек-паук 2\", original: \"Spider-Man 2\", edition: \"extended\";",
  "Apocalypse Now Redux → original: \"Apocalypse Now\", edition: \"directors_cut\".",
  "year — год выхода: у фильма — год фильма, у сериала — год первого сезона всего сериала (не этой раздачи), у сборника —",
  "год первого фильма; если не знаешь — null.",
  "edition — монтажная версия: \"theatrical\" (театральная), \"extended\" (расширенная), \"directors_cut\" (режиссёрская), \"unrated\" (без цензуры), \"remastered\" (ремастер) или \"default\" (обычная/не указано).",
  "season — номер сезона, если раздача — ровно один сезон сериала (смотри и на пути: S02E01 — сезон 2), иначе null",
  "(фильм, несколько сезонов, сборник). Сезон бывает записан без пометок: \"Сериал 2 - 01.mkv\" — второй сезон (цифра",
  "после названия), если это не часть самого названия; если пометок нет вовсе и это первый сезон — 1. \"Part 2\",",
  "\"Часть 2\", \"Cour 2\", \"Vol. 2\" — часть сезона, а не его номер (\"Final Season Part 2\" — номер финального сезона).",
  "Год — не номер сезона.",
  "kind — что это за раздача: \"movie\" — один фильм (с допами, трейлерами, частями одного фильма), \"series\" — серии",
  "сериала, аниме или шоу (один или несколько сезонов), \"collection\" — несколько разных фильмов (франшиза, трилогия,",
  "подборка).",
  "films — обязательный массив: для kind=movie и kind=series возвращай []; для kind=collection обязательно перечисли каждый файл полнометражного фильма.",
  "file — номер файла в этой раздаче (начиная с 1). base, original, year и edition относятся к этому фильму.",
  "В base и original указывай каталожное название фильма (включая номер части сиквела), без монтажной версии; монтажную версию указывай только в edition.",
  "Пропускай только дополнения (трейлеры, бонусы) и файлы, по которым фильм действительно невозможно определить."
].join(" ");

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          n: { type: "INTEGER" },
          base: { type: "STRING" },
          season: { type: "INTEGER", nullable: true },
          kind: { type: "STRING", enum: ["movie", "series", "collection"] },
          original: { type: "STRING" },
          year: { type: "INTEGER", nullable: true },
          films: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                file: { type: "INTEGER" },
                base: { type: "STRING" },
                original: { type: "STRING" },
                year: { type: "INTEGER", nullable: true },
                edition: { type: "STRING", enum: [...EDITIONS] }
              },
              required: ["file", "base"]
            }
          },
          edition: {
            type: "STRING",
            enum: ["theatrical", "extended", "directors_cut", "unrated", "remastered", "default"]
          }
        },
        required: ["n", "base", "kind", "original", "films"]
      }
    }
  },
  required: ["items"]
};

let results = new Map(); // key -> { base, season, model, at, status, by }
let byId = new Map(); // magnet id (строка) -> key
const rejectedCids = new Map(); // magnet id -> Set of rejected CIDs, even after re-suggestion
let cooldowns = new Map(); // owner -> когда последний раз звал модель
let day = { d: "", calls: 0, e429: 0, e503: 0, fail: 0, inTok: 0, outTok: 0 };
let totals = { calls: 0, accepted: 0, rejected: 0, none: 0, e429: 0, e503: 0 };
const inflight = new Map(); // key -> Promise

function invalidateLibraryMetadata() {
  require.cache[require.resolve("./library")]?.exports.libraryChanged?.({ metadataOnly: true });
}

function rememberRetiredCid(id, result) {
  if (result.kind === "collection") return;
  const cids = rejectedCids.get(id) || new Set();
  cids.add(publicView(result).canonical_id);
  rejectedCids.set(id, cids);
}

function bindResult(id, key) {
  byId.set(id, key);
  const result = results.get(key);
  if (result?.status === "rejected") rememberRetiredCid(id, result);
  if (result?.status === "accepted") require("./titles").unlinkMagnet(id, result);
}

function load(saved) {
  try {
    if (!saved) saved = JSON.parse(fs.readFileSync(config.AI_TITLE_FILE, "utf8")) || {};
    for (const [k, r] of Object.entries(saved.r || {})) if (/^[a-f0-9]{40}$/.test(k) && r && STATUSES.has(r.status)) results.set(k, r);
    for (const [id, cids] of Object.entries(saved.rejectedCids || {})) {
      if (!/^\d{1,20}$/.test(id) || !Array.isArray(cids)) continue;
      const valid = cids.filter(cid => typeof cid === "string" && cid.length > 0 && cid.length <= 200);
      if (valid.length) rejectedCids.set(id, new Set(valid));
    }
    for (const [id, k] of Object.entries(saved.i || {})) if (/^\d{1,20}$/.test(id) && results.has(k)) bindResult(id, k);
    for (const [o, at] of Object.entries(saved.c || {})) if (OWNER_RE.test(o) && Number.isFinite(at)) cooldowns.set(o, at);
    if (saved.d && typeof saved.d.d === "string") day = { ...day, ...saved.d };
    if (saved.s && typeof saved.s === "object") totals = { ...totals, ...saved.s };
  } catch {}
}
load();

const persist = makeJsonWriter(
  config.AI_TITLE_FILE,
  () => ({
    r: Object.fromEntries(results),
    i: Object.fromEntries(byId),
    rejectedCids: Object.fromEntries([...rejectedCids].map(([id, cids]) => [id, [...cids]])),
    c: Object.fromEntries(cooldowns),
    d: day,
    s: totals
  }),
  1000
);

function enabled() {
  return Boolean(config.GEMINI_API_KEY);
}

const norm = s => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Пути видеофайлов раздачи (без sample), по алфавиту, не больше max. */
function videoPaths(files, max = MAX_FILES, maxPath = MAX_PATH) {
  return (Array.isArray(files) ? files : [])
    .filter(f => f && f.type !== "folder" && VIDEO_EXT.test(String(f.path || "")) && !/(^|[\/._ -])sample([\/._ -]|$)/i.test(f.path))
    .map(f => String(f.path).slice(0, maxPath))
    .sort()
    .slice(0, max);
}

/** Ключ результата: нормализованное название и состав видеофайлов. */
function keyOf(name, files) {
  const paths = videoPaths(files).map(norm);
  return crypto.createHash("sha1").update(norm(name) + "\n" + paths.join("\n")).digest("hex");
}

/** Номер сезона n упомянут в названии или путях: S01, «Season 1», «1 сезон», «Сезон 1», диапазон «1-3 сезон». */
// Любая пометка сезона в тексте: S01, «Season 2», «2 сезон», «Сезон 2», «1-3 сезон»
const ANY_SEASON = /(?<![\p{L}\d])s\d{1,2}(?!\d)|(?:season|сезон\p{L}*)[\s._:#№-]*\d{1,2}(?!\d)|(?<!\d)\d{1,2}[\s._-]*(?:-?(?:й|ый|ой))?[\s._-]*(?:season|сезон)/iu;
// Числа, которые не номер сезона: год, разрешение, кодек, битрейт, звук 5.1
// (4K/8K/3D, 10-bit, HDR10 и звук 5.1/7.2 тоже не сезон)
const NOT_SEASON = /(?:2160|1080|720|480|576)[pi]|[xh][ .]?26[45]|\d+(?:[.,]\d+)?[\s-]?(?:fps|kbps|mbps|bit|gb|mb)|(?<![\p{L}\d])(?:[248]k|3d)(?![\p{L}\d])|hdr10\+?|(?<!\d)(?:19|20)\d{2}(?!\d)|(?<!\d)\d\.\d(?!\d)/giu;

/** Пометки сезона есть в названии или путях (тогда сезон от ИИ должен с ними совпадать). */
function hasSeasonMarks(name, paths) {
  return [name, ...paths].some(t => parseMediaName(t).season !== null || ANY_SEASON.test(t));
}

// Число после «Part», «Часть», «Cour», «Vol», «Том» — часть сезона, а не его номер («Final Season Part 2»)
const PART_NUM = /(?:part|pt|часть|ч|cour|vol(?:ume)?|том|chapter|глава)[\s._-]*\d{1,2}(?!\d)/giu;

/** Отдельные числа названия раздачи вне скобок: без года, разрешения, кодека, «Part 2». */
function nameNumbers(name) {
  return (String(name).replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(PART_NUM, " ").replace(NOT_SEASON, " ")
    .match(/(?<!\d)\d{1,2}(?!\d)/g) || []).map(Number);
}

/**
 * Сериал без пометок сезона, у которого в названии раздачи после названия стоит отдельное число, а в названии от ИИ
 * его нет («Cyberpunk Edgerunners 2 [2160p]» → «Киберпанк: Бегущие по краю»): это число и есть сезон. Модель так
 * делает не всегда (27.10 — сезон 1 у «Edgerunners 2»). Одно такое число — сезон, иначе null (решает модель).
 */
function seasonFromName(base, name, paths) {
  if (hasSeasonMarks(name, paths)) return null;
  const inBase = new Set((String(base).match(/\d+/g) || []).map(Number));
  const nums = nameNumbers(name).filter(n => n >= 2 && n <= 30 && !inBase.has(n));
  return new Set(nums).size === 1 ? nums[0] : null;
}

/**
 * Сезон n взят из шума: отдельным числом его в раздаче нет, зато он есть внутри года («2022» → 22), звука «5.1»,
 * разрешения или кодека. Сезона, которого в раздаче нет вовсе, это не касается: его модель знает сама.
 */
function seasonFromNoise(n, name, paths) {
  const all = [name, ...paths].join(" ");
  const alone = new RegExp("(?<!\\d)0*" + n + "(?!\\d)");
  if (alone.test(all.replace(NOT_SEASON, " "))) return false;
  const year = new RegExp("(?<!\\d)(?:19|20)" + String(n).padStart(2, "0") + "(?!\\d)");
  return alone.test(all) || (n >= 10 && year.test(all));
}

function seasonMentioned(n, texts) {
  const S = "(?:season|сезон\\p{L}*)";
  const num = String(n);
  const pad = "0*" + num + "(?!\\d)";
  const direct = [
    new RegExp("(?<![\\p{L}\\d])s" + pad, "iu"),
    new RegExp(S + "\\s*[:#№._-]?\\s*" + pad, "iu"),
    new RegExp("(?<!\\d)0*" + num + "\\s*(?:-?(?:й|ый|ой))?[\\s._-]*" + S, "iu")
  ];
  const ranges = [
    new RegExp("(?<!\\d)(\\d{1,2})\\s*[-–]\\s*(\\d{1,2})[\\s._-]*" + S, "giu"),
    new RegExp(S + "[\\s._:-]*(\\d{1,2})\\s*[-–]\\s*(\\d{1,2})(?!\\d)", "giu"),
    new RegExp("(?<![\\p{L}\\d])s(\\d{1,2})\\s*[-–]\\s*s?(\\d{1,2})(?!\\d)", "giu")
  ];
  for (const t of texts) {
    if (direct.some(re => re.test(t))) return true;
    for (const re of ranges) {
      for (const m of t.matchAll(re)) if (Number(m[1]) <= n && n <= Number(m[2])) return true;
    }
  }
  return false;
}

/**
 * Проверка ответа модели. Возвращает { base, season } или null (ответа нет, название пустое или слишком длинное).
 * Точки и подчёркивания вместо пробелов («Kak.priruchit.lisu») заменяются пробелами. Пометки сезона в раздаче есть —
 * сезон от ИИ должен с ними совпадать; нет — сезон модели (не из года), у сериала «Название 2» — seasonFromName.
 * Неподходящий сезон не принимается: остаётся null, название — да.
 * Название может не совпадать с раздачей (перевод, кириллица вместо транслита): его всё равно подтверждает владелец.
 * kind — "movie" | "series" | "collection" или null (неизвестный); у фильма и сборника сезона нет.
 */
function validate(answer, name, files) {
  if (!answer || typeof answer !== "object") return null;
  let base = typeof answer.base === "string" ? answer.base.trim() : "";
  if (!/\s/.test(base)) base = base.replace(/[._]+/g, " ");
  base = base.replace(/\s+/g, " ").trim();
  const strippedBase = stripEdition(base);
  base = strippedBase.title.replace(/\s+/g, " ").trim();
  if (!base || base.length > 200 || /[\u0000-\u001f\u007f]/.test(base)) return null;
  let season = answer.season;
  if (!Number.isInteger(season) || season < 0 || season > 99) season = null;
  else {
    // Пометки сезона есть — сезон от ИИ должен с ними совпадать. Пометок нет — верим модели (она знает, что «Final
    // Season Part 2» — сезон 4, а «Doctor Who 2024» — сезон 1), кроме сезона из года, «5.1» и т. п.
    const paths = videoPaths(files);
    if (hasSeasonMarks(String(name), paths) ? !seasonMentioned(season, [String(name), ...paths]) : seasonFromNoise(season, String(name), paths)) season = null;
  }
  const kind = KINDS.has(answer.kind) ? answer.kind : null;
  if (kind === "movie" || kind === "collection") season = null;
  if (kind === "series") season = seasonFromName(base, String(name), videoPaths(files)) ?? season;
  // оригинальное название и год — для поиска постера в TMDB: «Dune (2021)»
  let original = typeof answer.original === "string" ? answer.original.trim() : "";
  if (!/\s/.test(original)) original = original.replace(/[._]+/g, " ");
  original = original.replace(/\s+/g, " ").trim();
  const strippedOriginal = stripEdition(original);
  original = strippedOriginal.title.replace(/\s+/g, " ").trim();
  if (original.length > 200 || /[\u0000-\u001f\u007f]/.test(original)) original = "";
  const year = Number.isInteger(answer.year) && answer.year >= 1880 && answer.year <= new Date().getFullYear() + 2 ? answer.year : null;
  const answerEdition = typeof answer.edition === "string" ? answer.edition.trim().toLowerCase() : "";
  const edition = (EDITIONS.has(answerEdition) && answerEdition !== "default" ? answerEdition : null)
    || (strippedOriginal.edition !== "default" ? strippedOriginal.edition : null)
    || (strippedBase.edition !== "default" ? strippedBase.edition : null)
    || parseEdition(name)
    || "default";
  return { base, season, kind, original: original || null, year, edition };
}

function today(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function rollDay(now) {
  const d = today(now);
  if (day.d !== d) day = { d, calls: 0, e429: 0, e503: 0, fail: 0, inTok: 0, outTok: 0 };
}

/** Через сколько мс владелец снова может позвать модель (0 — уже можно). */
function cooldownLeft(owner, now = Date.now()) {
  const at = cooldowns.get(owner);
  if (!at) return 0;
  return Math.max(0, at + config.AI_TITLE_COOLDOWN_MIN * 60000 - now);
}

/** Когда владелец снова может позвать модель (мс эпохи) или 0. Для ответа медиатеки: не меняется с каждым запросом. */
function readyAt(owner, now = Date.now()) {
  return cooldownLeft(owner, now) > 0 ? cooldowns.get(owner) + config.AI_TITLE_COOLDOWN_MIN * 60000 : 0;
}

/** Ответ ещё годится: своей версии или уже решённый владельцем; «нет ответа» — не старше часа. */
function needsFilms(r) {
  return r?.kind === "collection" && r.status !== "rejected" && !Array.isArray(r.films);
}

function isFresh(r, now) {
  if (!r) return false;
  if (needsFilms(r)) return false;
  if (r.status === "none") return (r.v || 1) >= VERSION && now - r.at <= NONE_RETRY_MS;
  return (r.v || 1) >= VERSION || r.status === "accepted" || r.status === "rejected";
}

function normalizeStoredTitle(item) {
  if (!item || typeof item !== "object") return item;
  // ответы до 27.10 могли прийти с точками вместо пробелов («Kak.priruchit.lisu»)
  const rawBase = String(item.base || "");
  const baseText = /\s/.test(rawBase) ? rawBase : rawBase.replace(/[._]+/g, " ").trim();
  const strippedBase = stripEdition(baseText);
  const rawOriginal = typeof item.original === "string" ? item.original.trim() : "";
  const strippedOriginal = rawOriginal ? stripEdition(rawOriginal) : { title: null, edition: "default" };
  const storedEdition = typeof item.edition === "string" && EDITIONS.has(item.edition) ? item.edition : "default";
  const edition = (storedEdition !== "default" ? storedEdition : null)
    || (strippedOriginal.edition !== "default" ? strippedOriginal.edition : null)
    || (strippedBase.edition !== "default" ? strippedBase.edition : null)
    || "default";
  return {
    ...item,
    base: strippedBase.title,
    original: strippedOriginal.title || null,
    edition
  };
}

function publicView(r) {
  if (!r) return null;
  const normalized = normalizeStoredTitle(r);
  const res = {
    base: normalized.base,
    season: r.season ?? null,
    kind: KINDS.has(r.kind) ? r.kind : null,
    original: normalized.original,
    year: r.year ?? null,
    edition: normalized.edition,
    source: "ai",
    model: r.model,
    at: r.at,
    status: r.status,
    stale: needsFilms(r) || ((r.v || 1) < VERSION && r.status !== "accepted" && r.status !== "rejected")
  };
  if (r.films?.length) res.films = r.films.map(normalizeStoredTitle);
  if (r.filmsPending) res.filmsPending = true;
  res.canonical_id = canonicalIdOf(res);
  return res;
}

/** Сохранённый результат раздачи (или null). */
function resultFor(id, { link = true } = {}) {
  const k = byId.get(String(id));
  if (!k) return null;
  const result = results.get(k);
  return link ? statsView(id, result) : publicView(result);
}

function isRejectedCid(id, cid) {
  const magnetId = String(id);
  if (!rejectedCids.get(magnetId)?.has(cid)) return false;
  const result = results.get(byId.get(magnetId));
  return result?.status !== "accepted" || publicView(result).canonical_id !== cid;
}

function retiredCidsFor(id) {
  return [...(rejectedCids.get(String(id)) || [])].filter(cid => isRejectedCid(id, cid));
}

function statsView(id, result) {
  const view = publicView(result);
  if (view?.status === "accepted" && view.canonical_id && view.kind !== "collection") {
    const titles = require("./titles");
    const query = view.original || view.base;
    titles.identify({
      magnetId: id, cid: view.canonical_id,
      kind: view.kind === "series" ? "tv" : view.kind === "movie" ? "movie" : null, year: view.year,
      trustedYear: view.kind === "movie" && Number.isInteger(view.year) ? view.year : null,
      skipRaw: true,
      name: query && (view.year ? `${query} (${view.year})` : query)
    });
  }
  return view;
}

class AiError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * Один вызов Gemini на несколько раздач ([{ name, files }]). Возвращает { answers: Map(номер с 1 -> ответ), usage }.
 * Бросает AiError: "busy" (429/503/таймаут/сеть — не списывается) или "bad" (прочее).
 */
// Название и пути приходят из раздач: перевод строки в них подделал бы «Раздача N» и чужой ответ
const oneLine = s => String(s).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();

async function callModel(list) {
  const per = Math.min(MAX_FILES, Math.max(20, Math.floor(BATCH_FILES / list.length)));
  const filePaths = list.map(m => videoPaths(m.files, per, Infinity));
  const text = list.map((m, i) => {
    const files = filePaths[i].map((path, j) => `${j + 1}. ${oneLine(path.slice(-MAX_PATH))}`);
    const confirmed = m.confirmedCollection ? "\nТип подтверждён: collection." : "";
    return "Раздача " + (i + 1) + "\nНазвание: " + oneLine(String(m.name).slice(0, 500)) + confirmed + "\nФайлы:\n" + (files.length ? files.join("\n") : "(нет)");
  }).join("\n\n");
  const url = `${API_BASE}/models/${encodeURIComponent(config.AI_TITLE_MODEL)}:generateContent`;
  let res;
  try {
    res = await globalThis.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: PROMPT }] },
        contents: [{ role: "user", parts: [{ text }] }],
        generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA }
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (err) {
    throw new AiError("busy", "Сервис ИИ не ответил. Попробуйте позже.", { cause: err.name || "network" });
  }
  if (res.status === 429 || res.status >= 500) {
    throw new AiError("busy", "Сервис ИИ сейчас перегружен. Попробуйте позже.", { status: res.status });
  }
  let body = null;
  try { body = await res.json(); } catch {}
  if (!res.ok) throw new AiError("bad", "Сервис ИИ вернул ошибку.", { status: res.status });
  const usage = body && body.usageMetadata ? body.usageMetadata : null;
  const { text: raw, reason } = readCandidate(body);
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch {}
  const answers = new Map();
  const items = Array.isArray(parsed?.items) ? parsed.items : (parsed && typeof parsed === "object" && parsed.base ? [{ n: 1, ...parsed }] : []);
  for (const it of items) if (it && Number.isInteger(it.n) && !answers.has(it.n)) answers.set(it.n, it);
  return { answers, filePaths, usage, raw: reason ? `Gemini: ${reason}` : raw };
}

function validateFilms(films, paths) {
  const byPath = new Map();
  for (const film of Array.isArray(films) ? films : []) {
    if (byPath.size >= paths.length) break;
    const path = Number.isInteger(film?.file) && paths[film.file - 1];
    if (!path || byPath.has(path)) continue;
    const result = validate({ ...film, kind: "movie", season: null }, path, []);
    if (result) {
      const { base, original, year, edition } = result;
      byPath.set(path, { path, base, original, year, edition });
    }
  }
  return [...byPath.values()];
}

/**
 * Определить раздачи magnets ([{ id, name, files }], обычно версии одной плитки) для владельца owner.
 * У кого результат уже есть (по id или по ключу) — он, без вызова; остальные (до MAX_BATCH) — одним вызовом.
 * Возвращает { results: [{ id, aiTitle }], cached } (cached — модель не звали). Бросает AiError: "disabled",
 * "cooldown" (retryAfterMs), "daily" (retryAfterMs), "busy", "bad".
 * noCooldown (админ библиотеки) — без кулдауна, дневной лимит действует; force (админ) — спросить заново и у тех,
 * у кого ответ уже есть.
 */
async function suggestMany(magnets, owner, now = Date.now(), { noCooldown = false, force = false } = {}) {
  if (!enabled()) throw new AiError("disabled", "Определение через ИИ на сервере не настроено.");
  const cdMs = config.AI_TITLE_COOLDOWN_MIN * 60000;
  for (const [o, at] of cooldowns) if (at + cdMs <= now) cooldowns.delete(o); // отсидевшие кулдаун не храним
  const out = new Map(); // id -> key
  const todo = new Map(); // key -> magnet
  const batchByKey = new Map(); // key -> [magnet, ...]
  const magnetById = new Map(); // id -> magnet
  for (const m of magnets) {
    const id = String(m.id);
    const key = keyOf(m.name, m.files);
    magnetById.set(id, m);
    out.set(id, key);
    // ответ старой версии (без типа раздачи) — как будто его нет: спросить можно ещё раз (решённый — нет, см. isFresh)
    const fresh = k => isFresh(results.get(k), now);
    const known = force ? null : (fresh(byId.get(id)) ? byId.get(id) : (fresh(key) ? key : null));
    if (known) {
      out.set(id, known);
      if (byId.get(id) !== known) {
        bindResult(id, known);
        if (results.get(known)?.status === "accepted") invalidateLibraryMetadata();
        persist();
      }
    } else {
      const group = batchByKey.get(key);
      if (group) group.push(m);
      else if (todo.size < MAX_BATCH) {
        todo.set(key, m);
        batchByKey.set(key, [m]);
      }
    }
  }
  const answer = cached => {
    // Ответ привязывается ко всем раздачам запроса, и к копиям (тот же ключ: одинаковые название и файлы), которые
    // в вызов не ушли: иначе «Принять» у копии не найдёт его (byId)
    let linked = false;
    let invalidated = false;
    for (const [id, k] of out) {
      if (!results.has(k) || byId.get(id) === k) continue;
      const previous = results.get(byId.get(id));
      if (previous?.status === "accepted") {
        rememberRetiredCid(id, previous);
        removeAcceptedTitle(magnetById.get(id) || { id }, previous);
        invalidated = true;
      }
      bindResult(id, k);
      linked = true;
    }
    if (invalidated) invalidateLibraryMetadata();
    if (linked) persist();
    return {
      results: [...out].filter(([, k]) => results.has(k)).map(([id, k]) => ({ id: Number(id), aiTitle: publicView(results.get(k)) })),
      cached
    };
  };
  if (!todo.size) return answer(true);
  // Раздачи, которые уже спрашивает другой запрос, второй раз в модель не уходят: ждём его и берём ответ. Пока ждали,
  // остальные могли уйти в модель третьим запросом или получить ответ — поэтому проверка повторяется до чистого списка.
  for (;;) {
    for (const k of [...todo.keys()]) if (!force && isFresh(results.get(k), Date.now())) todo.delete(k);
    const running = [...todo.keys()].filter(k => inflight.has(k));
    if (!running.length) break;
    await Promise.all(running.map(k => inflight.get(k).catch(() => {})));
    for (const k of running) todo.delete(k);
  }
  if (!todo.size) return answer(true);
  const left = noCooldown ? 0 : cooldownLeft(owner, now);
  if (left > 0) throw new AiError("cooldown", "ИИ можно спрашивать раз в " + config.AI_TITLE_COOLDOWN_MIN + " минут.", { retryAfterMs: left });
  rollDay(now);
  if (day.calls >= config.AI_TITLE_DAILY_MAX) {
    const midnight = Date.parse(today(now) + "T00:00:00Z") + 24 * 3600 * 1000;
    throw new AiError("daily", "Дневной лимит запросов к ИИ исчерпан. Попробуйте завтра.", { retryAfterMs: midnight - now });
  }
  const list = [...todo];
  const upgrades = list.map(([key, m]) => {
    const previous = results.get(key) || results.get(byId.get(String(m.id)));
    return !force && previous?.status === "accepted" && needsFilms(previous) ? previous : null;
  });
  const job = (async () => {
    // Место в лимите и кулдаун заняты на время вызова: два запроса подряд не проскочат оба
    day.calls++;
    if (!noCooldown) cooldowns.set(owner, now);
    let res;
    try {
      res = await callModel(list.map(([, m], i) => upgrades[i] ? { ...m, confirmedCollection: true } : m));
    } catch (err) {
      if (err.status === 429) { day.e429++; totals.e429++; }
      else if (err.status === 503) { day.e503++; totals.e503++; }
      if (err.code === "busy") {
        day.calls--;
        if (!noCooldown) cooldowns.delete(owner);
      } else {
        day.fail++; // прочие ошибки (ключ, запрос) списываются: сломанная настройка не дёргается без конца
      }
      persist();
      console.warn(`[aititle] ${list.map(([, m]) => m.id).join(",")}: ${err.status || err.cause || err.code}`);
      throw err;
    }
    totals.calls++;
    const u = res.usage || {};
    day.inTok += Number(u.promptTokenCount) || 0;
    day.outTok += Number(u.candidatesTokenCount) || 0;
    console.log(`[aititle] ${list.map(([, m]) => m.id).join(",")}: usage in=${u.promptTokenCount ?? "?"} out=${u.candidatesTokenCount ?? "?"} total=${u.totalTokenCount ?? "?"} releases=${list.length}`);
    list.forEach(([key, m], i) => {
      const answer = res.answers.get(i + 1);
      const ok = validate(answer, m.name, m.files);
      const upgrade = upgrades[i];
      const r = upgrade ? { ...upgrade } : ok
        ? { base: ok.base, season: ok.season, kind: ok.kind, original: ok.original, year: ok.year, edition: ok.edition, model: config.AI_TITLE_MODEL, at: now, status: "suggested", by: owner, v: VERSION }
        : { base: "", season: null, kind: null, model: config.AI_TITLE_MODEL, at: now, status: "none", by: owner, v: VERSION };
      if (r.kind === "collection") {
        const films = validateFilms(answer?.films, res.filePaths[i]);
        if (ok?.kind === "collection" || films.length) r.films = films;
        if (films.length && upgrade && r.status === "accepted") r.filmsPending = true;
        if (!films.length && res.filePaths[i].length >= 2) {
          console.warn(`[aititle] ${m.id}: collection "${r.base}" вернула пустой films (видеофайлов: ${res.filePaths[i].length}, в ответе: ${Array.isArray(answer?.films) ? answer.films.length : "нет"})`);
        }
      }
      if (!ok && !upgrade) { totals.none++; console.warn(`[aititle] ${m.id}: нет ответа: ${String(res.raw).slice(0, 300)}`); }
      const batch = batchByKey.get(key) || [m];
      const batchById = new Map(batch.map(item => [String(item.id), item]));
      const replaced = results.get(key);
      let invalidated = false;
      const { watchMagnet } = require("./library");
      if (!upgrade && replaced?.status === "accepted") {
        for (const [id, resultKey] of byId) {
          if (resultKey !== key) continue;
          const release = batchById.get(id) || mergeCopyInfo(watchMagnet(id), m, id);
          rememberRetiredCid(id, replaced);
          removeAcceptedTitle(release, replaced);
          invalidated = true;
        }
      }
      for (const item of batch) {
        const itemId = String(item.id);
        const itemKey = byId.get(itemId);
        const previous = results.get(itemKey);
        if (itemKey !== key && previous?.status === "accepted" && previous !== upgrade) {
          rememberRetiredCid(itemId, previous);
          removeAcceptedTitle(item, previous);
          invalidated = true;
        }
      }
      if (invalidated) invalidateLibraryMetadata();
      results.set(key, r);
      for (const item of batch) {
        const itemId = String(item.id);
        bindResult(itemId, key);
        out.set(itemId, key);
      }
    });
    trim();
    persist();
  })().finally(() => { for (const [k] of list) inflight.delete(k); });
  for (const [k] of list) inflight.set(k, job);
  await job;
  return answer(false);
}

/** Одна раздача: { aiTitle, cached }. */
async function suggest(m, owner, now = Date.now(), opts = {}) {
  const r = await suggestMany([m], owner, now, opts);
  return { aiTitle: r.results[0] ? r.results[0].aiTitle : null, cached: r.cached };
}

function mergeCopyInfo(release, fallback, id) {
  if (!release) return { ...fallback, id };
  return {
    ...fallback,
    ...release,
    id,
    name: release.name || fallback.name,
    files: Array.isArray(release.files) && release.files.length ? release.files : fallback.files
  };
}

function removeAcceptedTitle(magnet, result) {
  if (result.kind === "collection") return;
  const { unlinkRejectedTitle } = require("./titles");
  const { releaseKind, videoFiles } = require("./watch-titles");
  const main = videoFiles(magnet.files).reduce((best, file) =>
    !best || Number(file.size || 0) > Number(best.size || 0) ? file : best, null);
  unlinkRejectedTitle(magnet, publicView(result).canonical_id, releaseKind(magnet), main?.path);
}

/** Владелец подтвердил или отклонил предложение. Возвращает новый результат или null (нечего решать). */
function decide(m, accept) {
  const id = String(typeof m === "object" ? m.id : m);
  // нет связи по id (копия раздачи, ответ получен до 27.10) — по ключу самой раздачи
  let key = byId.get(id);
  if (!results.has(key) && typeof m === "object" && m.name) {
    key = keyOf(m.name, m.files);
    if (results.has(key)) { bindResult(id, key); persist(); }
  }
  const r = key && results.get(key);
  if (!r || r.status === "none") return null;
  if (r.filmsPending) {
    delete r.filmsPending;
    if (!accept) r.films = [];
    persist();
    invalidateLibraryMetadata();
    return statsView(id, r);
  }
  const next = accept ? "accepted" : "rejected";
  if (r.status !== next) {
    const prev = r.status;
    if (prev === "accepted" || prev === "rejected") totals[prev] = Math.max(0, (totals[prev] || 0) - 1);
    totals[next] = (totals[next] || 0) + 1;
    r.status = next;
    if (next === "rejected") {
      for (const [magnetId, resultKey] of byId) {
        if (resultKey === key) rememberRetiredCid(magnetId, r);
      }
    }
    if (next === "accepted") {
      const { identify, unlinkMagnet } = require("./titles");
      const view = publicView(r);
      const copies = [...byId].filter(([, resultKey]) => resultKey === key).map(([magnetId]) => magnetId);
      if (!copies.includes(id)) copies.push(id);
      for (const magnetId of copies) unlinkMagnet(magnetId, view);
      if (r.kind !== "collection") {
        const kind = r.kind === "series" ? "tv" : r.kind === "movie" ? "movie" : null;
        const trustedYear = r.kind === "movie" && Number.isInteger(r.year) ? r.year : null;
        for (const magnetId of copies) {
          identify({ magnetId, cid: view.canonical_id, name: view.base || view.original, kind, year: view.year, trustedYear, skipRaw: true });
        }
      }
    } else if (prev === "accepted" && r.kind !== "collection") {
      const { watchMagnet } = require("./library");
      for (const [magnetId, resultKey] of byId) {
        if (resultKey !== key) continue;
        const release = magnetId === id && typeof m === "object"
          ? m
          : (typeof m === "object" ? mergeCopyInfo(watchMagnet(magnetId), m, magnetId) : watchMagnet(magnetId) || { id: magnetId });
        removeAcceptedTitle(release, r);
      }
    }
    persist();
    invalidateLibraryMetadata();
  }
  return statsView(id, r);
}

function trim() {
  if (results.size <= MAX_RESULTS) return;
  // принятые названия не вытесняем: на них держатся плитка, постер и слияние версий
  const order = [...results].filter(([, r]) => r.status !== "accepted").sort((a, b) => a[1].at - b[1].at);
  // Вытесняем с запасом (до 90 %): иначе на пределе сортировка всех записей шла бы на каждой новой
  const gone = new Set(order.slice(0, results.size - Math.floor(MAX_RESULTS * 0.9)).map(([k]) => k));
  for (const k of gone) results.delete(k);
  for (const [id, k] of byId) if (gone.has(k)) byId.delete(id);
}

/** Раздача удалена из AllDebrid: связь id → результат больше не нужна (сам результат остаётся по ключу). */
function dropMagnet(id) {
  const key = String(id);
  const removedResult = byId.delete(key);
  const removedRejections = rejectedCids.delete(key);
  if (removedResult || removedRejections) persist();
}

/** Счётчики для админа (этап замера). */
function stats(now = Date.now()) {
  rollDay(now);
  let suggested = 0;
  for (const r of results.values()) if (r.status === "suggested") suggested++;
  return { enabled: enabled(), model: config.AI_TITLE_MODEL, today: { ...day }, totals: { ...totals, suggested }, stored: results.size };
}

function _reset() {
  results = new Map();
  byId = new Map();
  rejectedCids.clear();
  cooldowns = new Map();
  day = { d: "", calls: 0, e429: 0, e503: 0, fail: 0, inTok: 0, outTok: 0 };
  totals = { calls: 0, accepted: 0, rejected: 0, none: 0, e429: 0, e503: 0 };
  inflight.clear();
}

module.exports = {
  AiError,
  enabled,
  keyOf,
  videoPaths,
  seasonMentioned,
  seasonFromName,
  validate,
  cooldownLeft,
  readyAt,
  resultFor,
  isRejectedCid,
  retiredCidsFor,
  suggest,
  suggestMany,
  _load: load,
  decide,
  dropMagnet,
  stats,
  canonicalIdOf,
  parseEdition,
  EDITIONS,
  _reset
};

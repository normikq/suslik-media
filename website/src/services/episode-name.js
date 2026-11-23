"use strict";

// Номер серии в имени файла без SxxEyy («Show - 09», «09», «9 серия», «Ep 09») — общий разбор каталога (card-layout) и
// заказа (orders.episodeIn). hls.episodeOf не расширяется: от его ответа зависят ключи переиспользования видео на CDN.
// Ошибиться серией хуже, чем не узнать её: сомнительное — null.

const L = require("../../public/library-model.js");
const { normTitle } = require("./order-parse");

const base = p => String(p).replace(/\\/g, "/").split("/").pop();
const TAG_TAIL = /(?:\s*\[[^\]]*\]|\s*\([^)]*\)|[\s-]+(?:2160p|1080[pi]|720p|576p|480p|4k|web(?:[ -]?dl|[ -]?rip)?|bd(?:rip|remux)?|blu-?ray|hdtv(?:rip)?|[hx] ?26[45]|hevc|avc|aac|hdr(?:10)?|10 ?bit|rus|eng|jpn))+\s*$/i;
const DASHED = /^(?:(.*?\S) +[-–—] +)?(\d{2,3})(?:v\d)?$/u;
const DASHED_NAMED = /^(.*?\S) +[-–—] +(0\d{1,2}|[1-9]\d)(?:v\d)? +[-–—] +\p{L}/u;
const SPACED = /^(.*\p{L}.*?) +(0\d{1,2}|[1-9]\d)(?:v\d)?$/u;
const WORD = /^(?:(.*?)[ -]+)?(ep|e|episode|серия|эпизод) ?[-#№]? ?(\d{1,3})(?:v\d)?(?= *$| +[-–—] )/iu;
const WORD_AFTER = /^(?:(.*?)[ -]+)?(\d{1,3})(?:-?я)? +серия(?= *$| +[-–—] )/iu;
// число после этих слов — часть фильма или диск, а не серия
const PART_WORD = /(?:^|[^\p{L}])(?:part|pt|часть|cd|dvd|disc|disk|диск|vol|volume|том|chapter|глава|movie|film|фильм)$/iu;

/**
 * → { title, e, strong, named } | null. strong — серия даже у единственного файла: слово «серия», «Ep» или ведущий
 * ноль («01», но не «Apollo - 13»). named — после номера своё название: так зовутся и фильмы сборника.
 */
function markOf(path) {
  const s = base(path).replace(/\.[a-z0-9]{1,6}$/i, "").replace(/^(?:\s*\[[^\]]*\])+/, "").replace(/[._]+/g, " ")
    .replace(TAG_TAIL, "").replace(/\s+/g, " ").trim();
  let m;
  let out = null;
  if ((m = WORD_AFTER.exec(s))) out = { title: m[1], n: m[2], strong: true };
  else if ((m = WORD.exec(s))) out = { title: m[1], n: m[3], strong: m[2].toLowerCase() !== "episode" || m[3][0] === "0" };
  else if ((m = DASHED.exec(s))) out = { title: m[1], n: m[2], strong: m[2][0] === "0" };
  // «Show 11» — серия для заказа, но сами по себе такие файлы бывают фильмами («Ocean's 11», «Ocean's 12»)
  else if ((m = SPACED.exec(s))) out = { title: m[1], n: m[2], strong: m[2][0] === "0", spaced: m[2][0] !== "0" };
  else if ((m = DASHED_NAMED.exec(s))) out = { title: m[1], n: m[2], strong: false, named: true };
  if (!out || !(Number(out.n) > 0)) return null;
  const title = String(out.title || "").replace(/[\s\-–—]+$/u, "").trim();
  if (PART_WORD.test(title)) return null;
  if (/(?:^|[\s-])\d+\s*[-–—]$/u.test(String(out.title || "")) || /^\d{1,2}$/.test(title)) return null; // диапазон
  return { title, e: Number(out.n), strong: out.strong, named: !!out.named, ...(out.spaced ? { spaced: true } : {}) };
}

/** Файлы — серии одного сезона по номерам в именах: [номер, …] в порядке files или null. */
function numbersOf(paths) {
  const marks = paths.map(markOf);
  if (!marks.length || marks.some(x => !x || x.named)) return null;
  if (paths.some(p => /(?:^|\/)(?:BDMV|STREAM|VIDEO_TS)\//i.test(p))) return null;
  if (marks.some(x => x.title.toLowerCase() !== marks[0].title.toLowerCase())) return null;
  const nums = marks.map(x => x.e);
  if (new Set(nums).size !== nums.length) return null;
  if (marks.some(x => x.strong)) return nums;
  if (marks.some(x => x.spaced)) return null;
  // «Show - 10», «Show - 11»: подряд; один «Apollo - 13» — фильм
  return nums.length > 1 && Math.max(...nums) - Math.min(...nums) === nums.length - 1 ? nums : null;
}

const SEASON_RANGE = /(?:^|[^\p{L}\p{N}])(?:s\d{1,2} ?[-–] ?s?\d{1,2}|(?:сезон\p{L}*|seasons?) ?:? ?\d{1,2} ?[-–] ?\d{1,2}|\d{1,2} ?[-–] ?\d{1,2} ?сезон)/iu;
// продолжение: номер серии в нём не равен номеру серии первого сезона
const SEQUEL = /(?:^|[^\p{L}\p{N}])(ii|iii|iv|final season|(?:part|часть|cour) ?(?:[2-9]|ii|iii|iv)|2nd|3rd|[4-9]th season)(?=[^\p{L}\p{N}]|$)/giu;
const SPECIAL = /(?:^|[^\p{L}\p{N}])(ova|oad|ona|specials?|sp|movie|спецвыпуск\p{L}*|спешл\p{L}*|фильм)(?=[^\p{L}\p{N}]|$)/giu;
const SEASON_TOKENS = /(?:^| )(?:s\d{1,2}|season ?\d{1,2}|\d{1,2}(?: ?й)? ?сезон|сезон ?\d{1,2})(?= |$)/giu;
const TRAILING_N = /^(.*\p{L}.*) ([2-9])$/u;
const NOT_SEASON = /(?:^| )(?:no|part|часть|vol|том|movie|фильм|type|mark)$/iu;

const norm = s => normTitle(String(s || "").replace(/[._]+/g, " "));
const plainTitle = s => norm(s).replace(SEASON_TOKENS, " ").replace(/\s+/g, " ").trim();

/**
 * Серия файла для заказа → { season, episode } | null. film — { title, original, titles }, names — названия раздачи.
 * Название в файле — сериала или самой раздачи (её с сериалом связал индекс, поиск или пользователь); сезон — из файла,
 * папок, «Название 2», раздачи, иначе первый, если нет признаков продолжения.
 */
function episodeByName(film, path, names = []) {
  if (!film) return null;
  const mark = markOf(path);
  if (!mark) return null;
  const releases = names.filter(Boolean).map(String);
  const own = [film.title, film.original].filter(Boolean).map(norm);
  const known = new Set([...own, ...(Array.isArray(film.titles) ? film.titles : []).map(norm)]);
  const title = plainTitle(mark.title);
  if (mark.spaced && known.has(`${title} ${mark.e}`)) return null; // число — часть названия («Area 88»)
  const sequelN = t => {
    const m = own.includes(t) ? null : TRAILING_N.exec(t);
    return m && !NOT_SEASON.test(m[1]) ? { base: m[1], n: Number(m[2]) } : null;
  };
  const numbered = sequelN(title);
  if (title && !known.has(title) && !(numbered && known.has(numbered.base)) &&
    !releases.some(r => ` ${plainTitle(r)} `.includes(` ${title} `))) return null;

  const dirs = String(path).replace(/\\/g, "/").split("/").slice(0, -1);
  const foreign = (re, texts) => texts.some(t => [...norm(t).matchAll(re)].some(m => !own.some(o => ` ${o} `.includes(` ${m[1].toLowerCase()} `))));
  if (foreign(SPECIAL, [mark.title, ...dirs.slice(1)])) return null;

  let season = L.nameSeason(mark.title) || L.seasonOf(path);
  for (let i = dirs.length - 1; !season && i >= 0; i--) season = L.nameSeason(dirs[i]);
  // папка сезона «Мистер Робот 2» в наборе сезонов: число после названия самого сериала
  for (let i = dirs.length - 1; !season && i >= 0; i--) {
    const d = sequelN(plainTitle(L.escapeTitle(dirs[i])));
    if (d && known.has(d.base)) season = d.n;
  }
  if (!season && numbered) season = numbered.n;
  if (!season) {
    if (releases.some(r => SEASON_RANGE.test(r))) return null; // несколько сезонов, а в файле его нет
    for (const r of releases) {
      season = L.nameSeason(r) || sequelN(plainTitle(L.escapeTitle(r)))?.n;
      if (season) break;
    }
  }
  if (foreign(SEQUEL, [mark.title, ...dirs, ...releases])) {
    // «Part 2» сдвигает номера и внутри названного сезона, «II» без номера сезона не угадываем
    if (!season || foreign(/(?:^| )((?:part|часть|cour) ?(?:[2-9]|ii|iii|iv))(?= |$)/giu, [mark.title, ...dirs, ...releases])) return null;
  }
  return { season: season || 1, episode: mark.e };
}

const PART = /(?:^| )(?:part|часть|cour) ?(?:[2-9]|ii|iii|iv)(?= |$)/iu;

/**
 * Сезон файла, где он не назван как SxxEyy или папкой Season N: из файла, папок, «Название 2», раздачи; иначе первый.
 * Part 2, OVA, несколько сезонов в названии, «Final Season» без номера → null: не угадываем.
 */
function seasonGuess(name, path) {
  const { sequelOf } = require("./show-match");
  const mark = markOf(path);
  const title = mark ? mark.title : "";
  const dirs = String(path).replace(/\\/g, "/").split("/").slice(0, -1);
  const texts = [String(name || ""), title, ...dirs].map(norm);
  if (texts.some(t => PART.test(t))) return null;
  if ([title, ...dirs, String(name || "")].some(t => [...norm(t).matchAll(SPECIAL)].length)) return null;
  const numbered = t => sequelOf(plainTitle(L.escapeTitle(String(t || "").replace(/^(?:\s*\[[^\]]*\])+/, ""))))?.n;
  let season = L.nameSeason(title) || L.seasonOf(path);
  for (let i = dirs.length - 1; !season && i >= 0; i--) season = L.nameSeason(dirs[i]);
  if (!season && title) season = numbered(title);
  if (season) return season;
  if (SEASON_RANGE.test(String(name || ""))) return null;
  season = L.nameSeason(name) || numbered(withoutCounter(name));
  if (season) return season;
  return texts.some(t => [...t.matchAll(SEQUEL)].length) ? null : 1;
}

/** Название раздачи без счётчика серий: «Show [01-02 из 12]» и «Show [01 из 12]» — одно название. */
function withoutCounter(name) {
  return String(name || "")
    .replace(/[[(]?(?:серии|эпизоды|episodes?)?\s*:?\s*\d{1,3}(?:\s*[-–]\s*\d{1,3})?\s*(?:из|of)\s*(?:\d{1,3}|\?+|[xх]+)[\])]?/giu, " ")
    .replace(/[[(]\s*\d{1,3}(?:\s*[-–]\s*\d{1,3})?\s*[\])]/gu, " ");
}

module.exports = { markOf, numbersOf, episodeByName, seasonGuess, withoutCounter };

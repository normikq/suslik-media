"use strict";

// Один сериал — одна запись каталога: новый сезон и новая серия отдельной раздачей (docs/HLS.md §21.6).
// Чистые правила, без данных и сети. Содержимое у сезонов не совпадает, поэтому признак здесь другой — сериал.
//
// Сторона (запись): { eps: Map("сезон:серия" → Set(содержимое)) — только готовое, titles: Set(ключи названий),
//   ids: Set — сериал TMDB из заказа (точно), found: Set — из индекса (найден по названию), filmTitles: Set — названия
//   сериала из заказа, countries: Set, years: [[сезон, год раздачи]], res: Set(разрешения) }

const SEQUEL_TITLE = /^(.*\p{L}.*) ([2-9]|ii|iii|iv)$/u;
const ROMAN = { ii: 2, iii: 3, iv: 4 };
const NOT_SEQUEL = /(?:^| )(?:no|part|часть|vol|том|movie|фильм|type|mark)$/u;
const SAME_SEASON_GAP = 3; // серии одного сезона без номера TMDB: не дальше стольких номеров друг от друга

const anyOf = (a, b) => [...a].some(x => b.has(x));
const seasonsOf = side => new Set([...side.eps.keys()].map(k => Number(k.split(":")[0])));

/** «show 2», «show ii» → { base: "show", n: 2 } | null. */
function sequelOf(title) {
  const m = SEQUEL_TITLE.exec(title);
  return m && !NOT_SEQUEL.test(m[1]) ? { base: m[1], n: ROMAN[m[2]] || Number(m[2]) } : null;
}

/** b — «Название N», у a — «Название» и сезон N−1: продолжение. «Люпен» и «Люпен 3» так не склеятся. */
function continues(a, b) {
  const has = seasonsOf(a);
  const next = seasonsOf(b);
  for (const t of b.titles) {
    const s = sequelOf(t);
    if (s && a.titles.has(s.base) && has.has(s.n - 1) && next.has(s.n)) return true;
  }
  return false;
}

/** Годы в названиях сезонов не противоречат одному сериалу («Галактика» 1978 и 2004 — разные). */
function yearsFit(a, b) {
  for (const [s1, y1] of a.years) {
    for (const [s2, y2] of b.years) {
      if (s1 === s2) {
        if (Math.abs(y1 - y2) > 1) return false;
        continue;
      }
      const later = s2 > s1 ? y2 - y1 : y1 - y2;
      if (later < 0 || later > 3 * Math.abs(s2 - s1) + 3) return false;
    }
  }
  return true;
}

const hasScript = (titles, re) => [...titles].some(t => re.test(t));

/** Тот же сериал? → "id" (точно, по заказу) | "found" | "title" | null. */
function sameShow(a, b) {
  if (a.countries.size && b.countries.size && !anyOf(a.countries, b.countries)) return null;
  if (a.ids.size && b.ids.size) return anyOf(a.ids, b.ids) ? "id" : null;
  const named = anyOf(a.titles, b.titles) || anyOf(a.filmTitles, b.titles) || anyOf(b.filmTitles, a.titles) || continues(a, b) || continues(b, a);
  const ka = new Set([...a.ids, ...a.found]);
  const kb = new Set([...b.ids, ...b.found]);
  if (ka.size && kb.size) {
    if (!anyOf(ka, kb)) return null;
    if (named) return "found";
    // поиск TMDB по названию путает ответвление с сериалом, поэтому без общего названия — только русское и латиница
    const cyr = /\p{Script=Cyrillic}/u;
    const lat = /\p{Script=Latin}/u;
    const mixed = (x, y) => hasScript(x.titles, cyr) && !hasScript(x.titles, lat) && hasScript(y.titles, lat) && !hasScript(y.titles, cyr);
    return mixed(a, b) || mixed(b, a) ? "found" : null;
  }
  return named && yearsFit(a, b) ? "title" : null;
}

/** Готовые серии не спорят: общих номеров нет или под ними то же видео; то же видео не стоит под другим номером. */
function episodesFit(a, b) {
  for (const [key, have] of a.eps) {
    const other = b.eps.get(key);
    if (other && !anyOf(have, other)) return false;
  }
  const where = new Map();
  for (const [key, have] of a.eps) for (const c of have) where.set(c, key);
  for (const [key, have] of b.eps) {
    for (const c of have) {
      if (where.has(c) && where.get(c) !== key && !a.eps.get(key)?.has(c)) return false;
    }
  }
  return true;
}

function near(a, b) {
  const numbers = side => {
    const out = new Map();
    for (const key of side.eps.keys()) {
      const [s, e] = key.split(":").map(Number);
      if (!out.has(s)) out.set(s, []);
      out.get(s).push(e);
    }
    return out;
  };
  const x = numbers(a);
  const y = numbers(b);
  for (const [s, list] of y) {
    const have = x.get(s);
    if (have && !list.some(e => have.some(h => Math.abs(h - e) <= SAME_SEASON_GAP))) return false;
  }
  return true;
}

/** Две записи — один сериал на одной странице? → { reason } | null. */
function decide(a, b) {
  if (!a.eps.size || !b.eps.size || !episodesFit(a, b)) return null;
  const how = sameShow(a, b);
  if (!how || (how === "title" && !near(a, b))) return null; // «One Piece» 1–8 и 1000–1100 — не один сериал
  return { reason: [...seasonsOf(b)].some(s => !seasonsOf(a).has(s)) ? "season" : "episode" };
}

/**
 * Куда входит newer из подходящих older (от старых к новым): то же разрешение, иначе самая старая. Подходят два разных
 * сериала — никуда.
 */
function choose(newer, older) {
  const fit = older.filter(side => decide(side, newer));
  if (!fit.length) return null;
  for (let i = 0; i < fit.length; i++) {
    // две версии одного сезона спорят сериями, но сериал у них один
    for (let j = i + 1; j < fit.length; j++) if (!sameShow(fit[i], fit[j])) return null;
  }
  const into = fit.find(side => anyOf(side.res, newer.res)) || fit[0];
  return { into, reason: decide(into, newer).reason };
}

module.exports = { decide, choose, sameShow, sequelOf };

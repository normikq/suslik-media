"use strict";

// Приоритет внешних озвучек (HLS §18): какие из найденных получают одну из 8 папок xN и в каком порядке идут в плеере.
// Меньше — важнее: 0 дубляж, 1 известная студия, 2 другая русская (многоголосая, двухголосая, авторская, «rus»),
// 3 язык не указан, 4 другой язык. Внутри ранга порядок прежний (сортировка стабильная).

// Студии озвучки: имя в названии дорожки или пути к файлу. Порядок не важен — у всех один ранг.
const STUDIOS = [
  /flarrow/i, /lost\s*film/i, /hd\s*rezka|rezka/i, /new\s*studio/i, /кубик\s*в\s*кубе|kubik/i, /jaskier/i,
  /alex\s*film/i, /tv\s*shows/i, /red\s*head\s*sound|rhs\b/i, /on\s*wave/i, /amedia|amédia/i, /кураж[\s-]*бамбей|kurazh/i,
  /baibako/i, /cold\s*film/i, /idea\s*film/i, /novamedia/i, /пифагор|pifagor/i, /сыендук|syenduk/i, /videofilm/i,
  /hdrezka\s*studio/i, /ultradox/i, /gears\s*media/i, /sdi\s*media/i, /невафильм|nevafilm/i,
  /мосфильм[\s-]*мастер|mosfilm/i, /пёрфект\s*сайлент|perfect\s*silent/i, /cinema\s*prestige/i, /омикрон|omikron/i
];
const DUB_RE = /(^|[^a-zа-яё])(dub|dubbing|дубляж|дублир|дб)([^a-zа-яё]|$)/i;
const RU_RE = /(^|[^a-z])(rus|ru|russian)([^a-z]|$)|рус|многоголос|двухголос|одноголос|авторск|закадров|\b(mvo|dvo|avo)\b/i;

/** t: { name, language, src?: { path } } → ранг 0…4. */
function rank(t) {
  const text = [t && t.name, t && t.src && t.src.path].filter(Boolean).join(" ");
  const lang = String((t && t.language) || "").toLowerCase();
  const ru = lang === "ru" || lang === "rus" || RU_RE.test(text) || /[а-яё]/i.test(String((t && t.name) || ""));
  if (lang && lang !== "ru" && lang !== "rus" && !DUB_RE.test(text) && !STUDIOS.some(re => re.test(text))) return 4;
  if (DUB_RE.test(text) && (ru || !lang)) return 0;
  if (STUDIOS.some(re => re.test(text))) return 1;
  if (ru) return 2;
  return lang ? 4 : 3;
}

/** Стабильная сортировка по рангу (для подбора и порядка в master). */
function byRank(list, get = x => x) {
  return list.map((x, i) => ({ x, i, r: rank(get(x)) })).sort((a, b) => a.r - b.r || a.i - b.i).map(o => o.x);
}

module.exports = { rank, byRank, STUDIOS };

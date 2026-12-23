"use strict";

// Какой это фильм (docs/AI-ORDER.md §2.3): разобранный запрос (order-ai / order-parse) → фильм TMDB.
// 1. search/movie с primary_release_year или search/tv с first_air_date_year по каждому из titles (ru-RU),
//    затем без года, затем search/multi.
// 2. Кандидаты — совпадение названия после нормализации (ё→е, регистр, пунктуация) с title/original_title
//    (name/original_name); год известен — только тот же год ±1, фильм другого года не берём (posters.tmdbCandidates,
//    та же правка, что для «Айда»).
// 3. Один уверенный — { status: "one", film }; несколько — { status: "many", choices } («Вы имели в виду?»);
//    ни одного — { status: "none" }.
// 4. Строгие шаги пусты — мягкие (§2.3 п. 4): «название + год» одним названием, без проверки года, без последних слов.
//    Их кандидаты помечены loose и сами не выбираются (кроме точного «название + число»).
// Сведения фильма: длительность, режиссёр, постер, описание; для сериала — число серий сезона (/tv/{id}/season/{n}).
// HTTP подменяется в тестах (_setHttp). Ключ TMDB в журнал не пишется.

const axios = require("axios");
const config = require("../config");
const { tmdbCandidates, yearOfTmdb } = require("./posters");
const { parseDetails } = require("./tmdb-details");

const TMDB = "https://api.themoviedb.org/3";
const MAX_CHOICES = 4;
const CACHE_MS = 6 * 3600 * 1000;

let httpGet = async (url, params) => {
  const r = await axios.get(url, { params: { api_key: config.TMDB_API_KEY, ...params }, timeout: 6000, validateStatus: () => true });
  if (r.status < 200 || r.status >= 300) {
    const err = new Error(`TMDB ответил ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return r.data;
};

const baseCache = new Map(); // "movie:1" / "tv:1" → { at, baseFilm }
const seasonCache = new Map(); // "tv:1:s2" → { at, seasonData }

function cacheSet(map, key, val) {
  map.set(key, val);
  if (map.size > 500) map.delete(map.keys().next().value);
}

async function mapPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Нормализация названия: нижний регистр, ё→е, без знаков, схлопнутые пробелы (как order-parse.normTitle). */
function normTitle(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const namesOf = x => [x.title, x.original_title, x.name, x.original_name].filter(Boolean).map(normTitle).filter(Boolean);

/** Насколько название результата похоже на запрос: 2 — совпало, 1 — одно содержит другое по словам, 0 — нет. */
function nameScore(item, titles) {
  const names = namesOf(item);
  let best = 0;
  for (const t of titles) {
    if (!t) continue;
    for (const n of names) {
      if (n === t) return 2;
      if ((` ${n} `.includes(` ${t} `) || ` ${t} `.includes(` ${n} `)) && Math.min(n.length, t.length) >= 3) best = 1;
      // все слова запроса есть в названии, но не подряд: «Звёздные войны: Империя наносит ответный удар» —
      // «Звёздные войны: Эпизод 5 — Империя наносит ответный удар»
      const tw = t.split(" ");
      if (tw.length >= 2 && t.length >= 8 && tw.every(w => ` ${n} `.includes(` ${w} `))) best = 1;
    }
  }
  return best;
}

/** Запрос — название до подзаголовка («Слово пацана» для «Слово пацана. Кровь на асфальте», «… : На заре справедливости»). */
function subtitleMatch(item, titles) {
  const raw = [item.title, item.original_title, item.name, item.original_name].filter(Boolean);
  return raw.some(r => {
    const head = String(r).split(/[:.]\s|\s[-–—]\s/)[0];
    return head !== r && titles.includes(normTitle(head));
  });
}

/**
 * tmdbCandidates с правилом года для заказа: фильм — тот же год ±1; сериал — уже выходил к этому году
 * (у сериала в поиске только год первого сезона: «Бегущие по краю 2026» — сериал 2022, сезон 2 вышел в 2026).
 */
function byYear(results, { year, kind, defaultType }) {
  if (!year) return tmdbCandidates(results, { year: null, kind, defaultType });
  return tmdbCandidates(results, { year: null, kind, defaultType }).filter(x => {
    const y = yearOfTmdb(x);
    // год из будущего («Бегущий по лезвию 2049») — не год сезона, у сериала тоже только ±1
    const real = year <= new Date().getUTCFullYear() + 1;
    return x.media_type === "tv" && real ? y > 0 && y <= year + 1 : Math.abs(y - year) <= 1;
  });
}

function typesFor(kind) {
  if (kind === "movie") return ["movie"];
  if (kind === "series" || kind === "tv") return ["tv"];
  return ["movie", "tv"];
}

const kindOf = kind => (kind === "movie" ? "movie" : kind === "series" || kind === "tv" ? "tv" : null);

/**
 * Кандидаты TMDB по разобранному запросу: [{ item (результат поиска с media_type), score }], лучшие первыми.
 * Шаги §2.3: с годом → без года → multi; на каждом шаге — совпадение названия и правило года.
 */
async function searchCandidates(parsed) {
  const titles = [...new Set((Array.isArray(parsed?.titles) ? parsed.titles : []).map(normTitle).filter(Boolean))].slice(0, 4);
  const rawTitles = (Array.isArray(parsed?.titles) ? parsed.titles : []).map(t => String(t || "").trim()).filter(Boolean).slice(0, 4);
  const year = Number.isInteger(parsed?.year) && parsed.year > 1880 && parsed.year < 2100 ? parsed.year : null;
  const kind = kindOf(parsed?.kind);
  if (!rawTitles.length) return [];
  const yearParam = { movie: "primary_release_year", tv: "first_air_date_year" };

  const collect = (results, defaultType) =>
    byYear(results, { year, kind, defaultType })
      .map(item => ({ item, score: nameScore(item, titles), subtitle: subtitleMatch(item, titles) }))
      .filter(c => c.score > 0);

  const steps = [];
  if (year) steps.push(types => types.map(type => ({ url: `${TMDB}/search/${type}`, type, params: { [yearParam[type]]: year } })));
  steps.push(types => types.map(type => ({ url: `${TMDB}/search/${type}`, type, params: {} })));
  steps.push(() => [{ url: `${TMDB}/search/multi`, type: null, params: {} }]);

  const partial = new Map();
  const sortStrict = list => list.sort((a, b) =>
    b.score - a.score ||
    (year ? Number(yearOfTmdb(b.item) === year) - Number(yearOfTmdb(a.item) === year) : 0) ||
    (Number(b.item.popularity) || 0) - (Number(a.item.popularity) || 0));
  let failed = 0;
  let asked = 0;
  const types = typesFor(parsed?.kind);
  const noYearCache = new Map(); // "${type}:${q}" → { ok, data }
  for (const step of steps) {
    const found = new Map();
    const reqs = step(types);
    const tasks = [];
    for (const q of rawTitles) {
      for (const r of reqs) tasks.push({ q, r });
    }
    const responses = await mapPool(tasks, 4, async ({ q, r }) => {
      const cacheable = r.type && Object.keys(r.params).length === 0;
      const cacheKey = cacheable ? `${r.type}:${q}` : null;
      try {
        const data = await httpGet(r.url, { query: q, include_adult: false, language: "ru-RU", ...r.params });
        const res = { ok: true, data };
        if (cacheKey) noYearCache.set(cacheKey, res);
        return res;
      } catch {
        const res = { ok: false, data: null };
        if (cacheKey) noYearCache.set(cacheKey, res);
        return res;
      }
    });
    for (let i = 0; i < tasks.length; i++) {
      asked++;
      const res = responses[i];
      if (!res.ok) {
        failed++;
        continue;
      }
      for (const c of collect(res.data && res.data.results, tasks[i].r.type)) {
        const key = `${c.item.media_type}:${c.item.id}`;
        const old = found.get(key);
        if (!old || old.score < c.score) found.set(key, c);
      }
    }
    // только частичные совпадения («Тьма: Вторжение» на «Тьма 2019») — дальше: следующий шаг может найти точное
    // (сериал «Тьма» 2017 — в шаге с годом его нет); частичные остаются запасом
    for (const [k, c] of found) if (!partial.has(k)) partial.set(k, c);
    if ([...found.values()].some(c => c.score === 2)) return sortStrict([...found.values()]);
  }
  if (partial.size) return sortStrict([...partial.values()]);
  if (failed && failed === asked) {
    const err = new Error("TMDB недоступен.");
    err.status = 502;
    throw err;
  }

  // Мягкие шаги — только когда строгие ничего не нашли. Их кандидаты «неуверенные» (loose): resolveFilm не выбирает
  // фильм сам, а спрашивает «Вы имели в виду?». Не больше двух названий — чтобы не тратить лишние запросы TMDB.
  const few = rawTitles.slice(0, 2);
  const loose = [];
  // «Бегущий по лезвию 2049»: число — часть названия, а не год. Точное совпадение здесь — уверенное.
  if (year) loose.push({ titles: few.map(q => `${q} ${year}`), year: null, sure: true });
  // год назван неверно («Дюна 2020»)
  if (year) loose.push({ titles: few, year: null });
  // лишние слова в конце названия («Интерстеллар Нолана», «Дюна новая»): по одному слову, пока остаётся ≥ 1
  for (let cut = 1; cut <= 2; cut++) {
    const shorter = [...new Set(few.map(q => q.split(/\s+/)).filter(w => w.length > cut).map(w => w.slice(0, -cut).join(" ")))]
      .filter(q => normTitle(q).length >= 3);
    if (shorter.length) loose.push({ titles: shorter, year: null, within: true });
  }
  // слова исходного запроса: укороченный поиск берёт только фильмы, всё название которых есть в запросе
  // («Интерстеллар Нолана» → «Интерстеллар»; «зеленая миля» → не «Зелёная комната»)
  const queryWords = new Set(few.flatMap(q => normTitle(q).split(" ")).filter(Boolean));
  const inQuery = item => namesOf(item).some(n => n.split(" ").every(w => queryWords.has(w)));
  for (const step of loose) {
    const norm = step.titles.map(normTitle).filter(Boolean);
    const found = new Map();
    const tasks = [];
    for (const q of step.titles) {
      for (const type of types) tasks.push({ q, type });
    }
    const responses = await mapPool(tasks, 4, async ({ q, type }) => {
      const cacheKey = `${type}:${q}`;
      if (noYearCache.has(cacheKey)) return noYearCache.get(cacheKey);
      try {
        const data = await httpGet(`${TMDB}/search/${type}`, { query: q, include_adult: false, language: "ru-RU" });
        const res = { ok: true, data };
        noYearCache.set(cacheKey, res);
        return res;
      } catch {
        const res = { ok: false, data: null };
        noYearCache.set(cacheKey, res);
        return res;
      }
    });
    for (let i = 0; i < tasks.length; i++) {
      const res = responses[i];
      if (!res.ok) continue;
      for (const item of byYear(res.data && res.data.results, { year: step.year, kind, defaultType: tasks[i].type })) {
        const score = nameScore(item, norm);
        if (!score || (step.within && !inQuery(item))) continue;
        const key = `${item.media_type}:${item.id}`;
        const old = found.get(key);
        if (!old || old.score < score) found.set(key, { item, score, loose: !(step.sure && score === 2) });
      }
    }
    if (found.size) {
      return [...found.values()].sort((a, b) =>
        b.score - a.score ||
        (year ? Math.abs(yearOfTmdb(a.item) - year) - Math.abs(yearOfTmdb(b.item) - year) : 0) ||
        (Number(b.item.popularity) || 0) - (Number(a.item.popularity) || 0));
    }
  }
  return [];
}

/** Один уверенный кандидат? Один с точным названием; или первый заметно популярнее остальных (×5) при точном названии. */
function confident(cands) {
  // мягкий шаг: сам выбирается только единственный «уверенный» (точное «название + число»)
  if (cands.some(c => c.loose)) {
    const sure = cands.filter(c => !c.loose);
    return sure.length === 1 ? sure[0] : null;
  }
  // единственный, но совпал лишь частью названия («Дюна 2020» → «Ходящий по дюнам», Dune Drifter) — спросить
  // «Слово пацана» → «Слово пацана. Кровь на асфальте»: запрос — название до подзаголовка — тоже уверенно
  if (cands.length === 1) return cands[0].score === 2 || cands[0].subtitle ? cands[0] : null;
  const exact = cands.filter(c => c.score === 2);
  const pop = c => Number(c.item.popularity) || 0;
  // «Властелин колец» дословно — мультфильм 1978, а ищут трилогию «Властелин колец: …»: фильм с подзаголовком намного
  // популярнее точного совпадения — спросить, а не брать точное
  const outshone = c => cands.some(x => x !== c && x.subtitle && pop(x) > 2 * Math.max(pop(c), 0.5));
  if (exact.length === 1) return outshone(exact[0]) ? null : exact[0];
  if (exact.length > 1) {
    const [a, b] = exact.map(pop);
    if (a >= 5 * Math.max(b, 0.5) && !outshone(exact[0])) return exact[0];
  }
  return null;
}

function toFilm(d, type, seasonData, season) {
  const p = parseDetails(d || {}, type);
  const genres = p.genres || [];
  const film = {
    type,
    id: p.tmdb_id || Number(d && d.id) || null,
    title: p.title,
    original: p.original_title,
    year: p.year,
    runtime_min: p.runtime_min,
    director: (p.directors || [])[0] || null,
    directors: p.directors || [],
    genre: genres[0] || null,
    country: (p.countries || [])[0] || null,
    poster: p.poster,
    overview: p.overview,
    season: type === "tv" ? season || null : null,
    season_episodes: null,
    seasons: p.seasons
  };
  if (type === "tv" && seasonData && Array.isArray(seasonData.episodes)) {
    film.season_episodes = seasonData.episodes.length || null;
    const runs = seasonData.episodes.map(e => Number(e && e.runtime)).filter(n => n > 0 && n < 600);
    if (runs.length && !film.runtime_min) film.runtime_min = Math.round(runs.reduce((a, b) => a + b, 0) / runs.length);
  }
  return film;
}

const CYR = /[а-яё]/i;
const LATIN_OR_CYR = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{N}\p{P}\p{Zs}&+'’]+$/u;
/**
 * Другие названия фильма (альтернативные и переводы TMDB): film.titles — для сравнения с раздачами (медиатека, трекеры).
 * Русского перевода нет («Cyberpunk: Edgerunners»), а русское альтернативное есть — оно становится названием.
 */
function addNames(film, d) {
  const alt = (d && d.alternative_titles && (d.alternative_titles.results || d.alternative_titles.titles)) || [];
  const tr = (d && d.translations && d.translations.translations) || [];
  const text = v => (typeof v === "string" ? v.trim() : "");
  const ruAlt = alt.filter(x => x && x.iso_3166_1 === "RU").map(x => text(x.title)).filter(Boolean);
  const ruTr = tr.filter(x => x && x.iso_639_1 === "ru").map(x => text(x.data && (x.data.title || x.data.name))).filter(Boolean);
  const others = [
    ...tr.filter(x => x && x.iso_639_1 === "en").map(x => text(x.data && (x.data.title || x.data.name))),
    ...alt.filter(x => x && ["US", "GB"].includes(x.iso_3166_1)).map(x => text(x.title))
  ];
  if (film.title && !CYR.test(film.title) && (ruTr[0] || ruAlt[0])) film.title = ruTr[0] || ruAlt[0];
  const seen = new Set([film.title, film.original].filter(Boolean).map(normTitle));
  film.titles = [];
  for (const t of [...ruTr, ...ruAlt, ...others]) {
    const k = normTitle(t);
    // «BB», «BrBa» — сокращения, а не названия: совпали бы с чем попало
    const abbr = !/\s/.test(t) && t.length <= 6 && (t.match(/\p{Lu}/gu) || []).length >= 2; // «GoT», «LOTR»
    if (!t || abbr || k.replace(/[^\p{L}]/gu, "").length < 4 || seen.has(k) || !LATIN_OR_CYR.test(t)) continue;
    seen.add(k);
    film.titles.push(t);
    if (film.titles.length >= 8) break;
  }
}

/** Фильм по номеру TMDB: { type, id, title, original, year, runtime_min, director, poster, overview, season, season_episodes }. */
async function filmById(type, id, { season = null } = {}) {
  if (type !== "movie" && type !== "tv") throw Object.assign(new Error("Неверный тип фильма."), { status: 400 });
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) throw Object.assign(new Error("Неверный номер фильма."), { status: 400 });
  const s = type === "tv" ? (Number.isInteger(season) && season > 0 && season < 100 ? season : 1) : null;
  const now = Date.now();
  const baseKey = `${type}:${n}`;
  const seasonKey = s ? `tv:${n}:s${s}` : null;
  const baseHit = baseCache.get(baseKey);
  const seasonHit = seasonKey ? seasonCache.get(seasonKey) : null;
  const hasBase = Boolean(baseHit && now - baseHit.at < CACHE_MS);
  const hasSeason = !seasonKey || Boolean(seasonHit && now - seasonHit.at < CACHE_MS);

  const extra = type === "tv" ? "credits,content_ratings,alternative_titles,translations" : "credits,release_dates,alternative_titles,translations";
  const [d, fetchedSeason] = await Promise.all([
    hasBase ? null : httpGet(`${TMDB}/${type}/${n}`, { language: "ru-RU", append_to_response: extra }),
    hasSeason ? null : httpGet(`${TMDB}/tv/${n}/season/${s}`, { language: "ru-RU" }).catch(() => null)
  ]);

  let baseFilm;
  if (hasBase) {
    baseFilm = baseHit.baseFilm;
  } else {
    baseFilm = toFilm(d, type, null, null);
    addNames(baseFilm, d);
    if (type === "tv") {
      baseFilm.season_years = (Array.isArray(d && d.seasons) ? d.seasons : [])
        .filter(x => x && Number(x.season_number) > 0)
        .map(x => ({ season: Number(x.season_number), year: Number(String(x.air_date || "").slice(0, 4)) || null }));
    }
    cacheSet(baseCache, baseKey, { at: Date.now(), baseFilm });
  }

  let seasonData = null;
  if (seasonKey) {
    if (hasSeason) {
      seasonData = seasonHit.seasonData;
    } else {
      seasonData = fetchedSeason;
      cacheSet(seasonCache, seasonKey, { at: Date.now(), seasonData });
    }
  }

  const film = { ...baseFilm, titles: [...baseFilm.titles], directors: [...baseFilm.directors] };
  if (type === "tv") {
    film.season = s;
    if (seasonData && Array.isArray(seasonData.episodes)) {
      film.season_episodes = seasonData.episodes.length || null;
      const runs = seasonData.episodes.map(e => Number(e && e.runtime)).filter(r => r > 0 && r < 600);
      if (runs.length && !film.runtime_min) film.runtime_min = Math.round(runs.reduce((a, b) => a + b, 0) / runs.length);
    }
  }
  return film;
}

/**
 * Пустая запись-дубль TMDB «Название N» (без года и постера: tv 342045 «Cyberpunk: Edgerunners 2») — а настоящий
 * сериал «Название», где есть сезон N (105248). → сериал с этим сезоном | null.
 */
async function parentSeries(film, parsed) {
  if (film.type !== "tv" || film.year || film.poster) return null;
  const words = normTitle(film.title).split(" ");
  const n = Number(words[words.length - 1]);
  if (words.length < 2 || !Number.isInteger(n) || n < 2 || n > 30) return null;
  if (Number.isInteger(parsed && parsed.season) && parsed.season !== n) return null;
  const base = words.slice(0, -1).join(" ");
  const res = await resolveFilm({ ...parsed, titles: [base], kind: "series", season: n, year: null });
  return res.status === "one" && res.film.year && Number(res.film.seasons) >= n ? res.film : null;
}

/**
 * Разобранный запрос (§2.2) → { status: "one", film } | { status: "many", choices: [{type,id,title,year,director,genre,country,poster}] }
 * | { status: "none" }. Без ключа TMDB — ошибка 503, TMDB недоступен — 502.
 */
async function resolveFilm(parsed) {
  if (!config.TMDB_API_KEY) throw Object.assign(new Error("На сервере не задан TMDB_API_KEY."), { status: 503 });
  const cands = await searchCandidates(parsed || {});
  if (!cands.length) return { status: "none" };
  const season = Number.isInteger(parsed && parsed.season) ? parsed.season : null;
  const one = confident(cands);
  if (one) {
    let film = await filmById(one.item.media_type, one.item.id, { season });
    const parent = await parentSeries(film, parsed);
    if (parent) return { status: "one", film: parent };
    // сериал, сезон не назван, а год — не первого сезона: сезон, вышедший в этом году («Бегущие по краю 2026» → 2)
    const year = Number.isInteger(parsed && parsed.year) ? parsed.year : null;
    let yearOk = true;
    if (film.type === "tv" && year && film.year && Math.abs(year - film.year) > 1) {
      // год не первого сезона: в этом году у сериала должен выходить сезон, иначе это не он («Слава 2022» — не «Слава» 1982)
      const hit = (film.season_years || []).filter(x => x.year === year).pop();
      yearOk = Boolean(hit) || !(film.season_years || []).length;
      if (hit && hit.season > 1 && season == null) {
        film = await filmById("tv", film.id, { season: hit.season });
        film.season_from_year = hit.season;
      }
    }
    if (yearOk) return { status: "one", film };
  }
  const top = cands.slice(0, MAX_CHOICES);
  const films = await Promise.all(top.map(c => filmById(c.item.media_type, c.item.id, { season }).catch(() => null)));
  // назван сезон N > 1 — сериалы, где столько сезонов нет, отпадают («Клиника 2 сезон»: Scrubs, а не «Клиника» 2026 с одним);
  // остался один и совпал точно — он и есть
  if (season > 1) {
    const fit = top.map((c, i) => ({ c, f: films[i] })).filter(x => x.f && x.f.type === "tv" && Number(x.f.seasons) >= season);
    if (fit.length === 1 && !fit[0].c.loose && (fit[0].c.score === 2 || fit[0].c.subtitle)) return { status: "one", film: fit[0].f };
  }
  const choices = top.map((c, i) => {
    const f = films[i];
    if (f) return { type: f.type, id: f.id, title: f.title, year: f.year, director: f.director, genre: f.genre, country: f.country, poster: f.poster };
    const p = parseDetails(c.item, c.item.media_type);
    return { type: c.item.media_type, id: c.item.id, title: p.title, year: p.year, director: null, genre: null, country: null, poster: p.poster };
  });
  return { status: "many", choices };
}

module.exports = {
  normTitle,
  nameScore,
  searchCandidates,
  resolveFilm,
  filmById,
  _setHttp(fn) {
    httpGet = fn;
  },
  _reset() {
    baseCache.clear();
    seasonCache.clear();
  }
};

"use strict";

const config = require("../config");
const { GENRES_RU } = require("./posters");
const tmdbFresh = require("./tmdb-fresh");

// ---- Живые TMDB-инструменты для function calling Gemini (v1beta) -----------------------------------------------
// Кэшируют ответы в памяти (LRU), строго валидируют аргументы и при любых сбоях TMDB возвращают
// { error: "tmdb_unavailable" }, чтобы подбор по настроению не падал с 502.
const TMDB_API_BASE = "https://api.themoviedb.org/3";
const FETCH_TIMEOUT_MS = 8000;
const MAX_CANDIDATES = 20;
const CACHE_MAX = 200;
const DISCOVER_TTL_MS = 60 * 60 * 1000; // 1 час
const STATIC_TTL_MS = 6 * 60 * 60 * 1000; // 6 часов (персоны и похожие фильмы)

const TOOL_DECLARATIONS = [
  {
    name: "get_fresh_catalog",
    description: "Мгновенно получить актуальные новинки, тренды недели и фильмы/сериалы в кино или эфире из локального кэша TMDB.",
    parameters: {
      type: "OBJECT",
      properties: {
        kind: { type: "STRING", enum: ["movie", "series"], description: "Тип: movie (фильм) или series (сериал)." },
        bucket: { type: "STRING", enum: ["trending", "now_playing", "recent"], description: "Подборка: trending (тренды недели), now_playing (сейчас в кино/эфире), recent (популярные за 18 месяцев)." },
        genres: { type: "ARRAY", items: { type: "STRING" }, description: "До 4 жанров по-русски или по-английски." },
        year_from: { type: "INTEGER", description: "Минимальный год выпуска." },
        year_to: { type: "INTEGER", description: "Максимальный год выпуска." },
        limit: { type: "INTEGER", description: "Количество кандидатов (1–20)." }
      }
    }
  },
  {
    name: "discover_tmdb",
    description: "Найти фильмы или сериалы в TMDB по году, жанрам, языку оригинала, минимальному рейтингу и сортировке. Возвращает до 20 кандидатов.",
    parameters: {
      type: "OBJECT",
      properties: {
        kind: { type: "STRING", enum: ["movie", "series"], description: "Обязательно: movie (фильм) или series (сериал)." },
        year_from: { type: "INTEGER", description: "Минимальный год выпуска." },
        year_to: { type: "INTEGER", description: "Максимальный год выпуска." },
        genres: { type: "ARRAY", items: { type: "STRING" }, description: "Жанры по-русски или по-английски." },
        language: { type: "STRING", description: "Двухбуквенный ISO-код языка оригинала (ru, en, ja, ko, fr и т. п.)." },
        min_rating: { type: "NUMBER", description: "Минимальный рейтинг TMDB от 0 до 10." },
        sort_by: {
          type: "STRING",
          enum: ["popularity.desc", "vote_average.desc", "primary_release_date.desc", "first_air_date.desc"],
          description: "Порядок сортировки."
        }
      },
      required: ["kind"]
    }
  },
  {
    name: "search_person_credits",
    description: "Найти фильмографию актёра или режиссёра в TMDB (от новых к старым). Возвращает до 20 кандидатов.",
    parameters: {
      type: "OBJECT",
      properties: {
        name: { type: "STRING", description: "Имя актёра или режиссёра." },
        role: { type: "STRING", enum: ["actor", "director", "any"], description: "Роль: actor, director или any." }
      },
      required: ["name"]
    }
  },
  {
    name: "find_similar_tmdb",
    description: "Найти похожие и рекомендованные TMDB фильмы или сериалы по названию. Возвращает до 20 кандидатов.",
    parameters: {
      type: "OBJECT",
      properties: {
        title: { type: "STRING", description: "Название фильма или сериала." },
        year: { type: "INTEGER", description: "Год выхода (необязательно)." },
        kind: { type: "STRING", enum: ["movie", "series"], description: "Тип: movie или series (необязательно)." }
      },
      required: ["title"]
    }
  }
];

const oneLine = s => String(s ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const norm = s => oneLine(s).toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Базовый словарь жанров из GENRES_RU + русские/английские синонимы.
const GENRE_ALIASES = {};
for (const [id, name] of Object.entries(GENRES_RU)) {
  GENRE_ALIASES[norm(name)] = Number(id);
}
Object.assign(GENRE_ALIASES, {
  "action": 28, "экшен": 28, "экшн": 28, "боевик": 28,
  "adventure": 12, "приключения": 12,
  "animation": 16, "animated": 16, "anime": 16, "аниме": 16, "анимация": 16, "мультфильм": 16, "мультик": 16,
  "comedy": 35, "комедия": 35,
  "crime": 80, "криминал": 80,
  "documentary": 99, "doc": 99, "документалка": 99, "документальный": 99,
  "drama": 18, "драма": 18,
  "family": 10751, "семейный": 10751,
  "fantasy": 14, "фэнтези": 14,
  "history": 36, "historical": 36, "история": 36, "исторический": 36,
  "horror": 27, "хоррор": 27, "ужасы": 27, "ужастик": 27,
  "music": 10402, "musical": 10402, "музыка": 10402, "мюзикл": 10402,
  "mystery": 9648, "детектив": 9648,
  "romance": 10749, "romantic": 10749, "романтика": 10749, "мелодрама": 10749,
  "sci fi": 878, "scifi": 878, "science fiction": 878, "сай фай": 878, "научная фантастика": 878, "фантастика": 878,
  "thriller": 53, "триллер": 53,
  "war": 10752, "военный": 10752,
  "western": 37, "вестерн": 37
});

const TV_GENRE_MAP = {
  28: 10759,    // боевик -> боевик и приключения
  12: 10759,    // приключения -> боевик и приключения
  878: 10765,   // фантастика -> фантастика и фэнтези
  14: 10765,    // фэнтези -> фантастика и фэнтези
  10752: 10768  // военный -> война и политика
};

function resolveGenreIds(genres, kind = "movie") {
  if (!Array.isArray(genres)) return [];
  const ids = [];
  const seen = new Set();
  for (const raw of genres.slice(0, 6)) {
    const key = norm(typeof raw === "string" ? raw : "");
    if (!key) continue;
    let id = GENRE_ALIASES[key];
    if (!id) continue;
    if (kind === "series" && TV_GENRE_MAP[id]) id = TV_GENRE_MAP[id];
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
    if (ids.length >= 4) break;
  }
  return ids;
}

const VALID_KINDS = new Set(["movie", "series"]);
const VALID_BUCKETS = new Set(["trending", "now_playing", "recent"]);
const VALID_ROLES = new Set(["actor", "director", "any"]);
const VALID_SORTS = new Set(["popularity.desc", "vote_average.desc", "primary_release_date.desc", "first_air_date.desc"]);
const LANG_RE = /^[a-z]{2}$/i;

function clampYear(v, now = Date.now()) {
  const n = Number(v);
  const maxYear = new Date(now).getUTCFullYear() + 2;
  return Number.isInteger(n) && n >= 1890 && n <= maxYear ? n : null;
}

const cache = new Map(); // cacheKey -> { at, ttl, value }

function cacheGet(key, now = Date.now()) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (now - entry.at >= entry.ttl) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function cacheSet(key, value, ttl, now = Date.now()) {
  cache.delete(key);
  cache.set(key, { at: now, ttl, value });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function makeSignal(timeoutMs, callerSignal) {
  const ms = Math.max(500, Math.min(FETCH_TIMEOUT_MS, Number(timeoutMs) || FETCH_TIMEOUT_MS));
  const tSig = AbortSignal.timeout(ms);
  if (callerSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, tSig]);
  }
  return tSig;
}

async function fetchTmdb(pathname, params = {}, opts = {}) {
  if (!config.TMDB_API_KEY) throw new Error("no_tmdb_key");
  const url = new URL(TMDB_API_BASE + pathname);
  url.searchParams.set("api_key", config.TMDB_API_KEY);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const res = await globalThis.fetch(url.toString(), {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: makeSignal(opts.timeoutMs, opts.signal)
  });
  if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
  return res.json();
}

function normalizeCandidate(raw, defaultType = null) {
  return tmdbFresh.toCandidate(raw, defaultType);
}

function runGetFreshCatalog(args = {}, now = Date.now()) {
  const kind = VALID_KINDS.has(args.kind) ? args.kind : undefined;
  const bucket = VALID_BUCKETS.has(args.bucket) ? args.bucket : undefined;
  const genres = Array.isArray(args.genres)
    ? args.genres.filter(g => typeof g === "string").map(g => oneLine(g).slice(0, 40)).filter(Boolean).slice(0, 4)
    : undefined;
  const yearFrom = clampYear(args.year_from, now) ?? undefined;
  const yearTo = clampYear(args.year_to, now) ?? undefined;
  const rawLimit = Number(args.limit);
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(MAX_CANDIDATES, rawLimit)) : MAX_CANDIDATES;
  const candidates = tmdbFresh.selectCandidates({ kind, bucket, genres, yearFrom, yearTo, limit });
  // Ленивое обновление в фоне, если кэш устарел (не блокирует текущий ответ модели).
  if (tmdbFresh.status(now).stale) tmdbFresh.refreshIfNeeded({ now }).catch(() => {});
  return { ok: true, candidates, total_in_cache: tmdbFresh.status(now).count };
}

async function runDiscoverTmdb(args = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const kind = VALID_KINDS.has(args.kind) ? args.kind : null;
  if (!kind) return { error: "invalid_args", message: "kind must be 'movie' or 'series'" };
  const mediaType = kind === "series" ? "tv" : "movie";
  const dateField = mediaType === "tv" ? "first_air_date" : "primary_release_date";
  const today = new Date(now).toISOString().slice(0, 10);
  const currentYear = new Date(now).getUTCFullYear();

  const yearFrom = clampYear(args.year_from, now);
  const yearTo = clampYear(args.year_to, now);
  const genreIds = resolveGenreIds(args.genres, kind);
  const language = typeof args.language === "string" && LANG_RE.test(args.language.trim())
    ? args.language.trim().toLowerCase()
    : null;
  const rawMinRating = Number(args.min_rating);
  const minRating = Number.isFinite(rawMinRating) && rawMinRating > 0 && rawMinRating <= 10
    ? Math.round(rawMinRating * 10) / 10
    : null;

  let sortBy = typeof args.sort_by === "string" && VALID_SORTS.has(args.sort_by) ? args.sort_by : "popularity.desc";
  if (sortBy === "primary_release_date.desc" && mediaType === "tv") sortBy = "first_air_date.desc";
  if (sortBy === "first_air_date.desc" && mediaType === "movie") sortBy = "primary_release_date.desc";

  const isCurrentYearQuery = yearFrom !== null && yearFrom >= currentYear;
  let minVotes = mediaType === "tv" ? 30 : 50;
  if (sortBy === "vote_average.desc") minVotes = isCurrentYearQuery ? (mediaType === "tv" ? 25 : 50) : (mediaType === "tv" ? 100 : 200);
  else if (isCurrentYearQuery || sortBy === "primary_release_date.desc" || sortBy === "first_air_date.desc") {
    minVotes = mediaType === "tv" ? 10 : 15;
  }

  const params = {
    language: "ru-RU",
    include_adult: "false",
    sort_by: sortBy,
    "vote_count.gte": minVotes
  };
  if (yearFrom) params[`${dateField}.gte`] = `${yearFrom}-01-01`;
  // Всегда ограничиваем верхнюю границу текущей датой, чтобы в выдачу не попадали невышедшие анонсы.
  params[`${dateField}.lte`] = yearTo && yearTo < currentYear ? `${yearTo}-12-31` : today;
  if (genreIds.length) params.with_genres = genreIds.join(",");
  if (language) params.with_original_language = language;
  if (minRating !== null) params["vote_average.gte"] = minRating;

  const cacheKey = JSON.stringify(["discover", mediaType, params]);
  const hit = cacheGet(cacheKey, now);
  if (hit) return hit;

  const data = await fetchTmdb(`/discover/${mediaType}`, params, opts);
  const seen = new Set();
  const candidates = [];
  for (const raw of Array.isArray(data?.results) ? data.results : []) {
    const cand = normalizeCandidate(raw, mediaType);
    if (!cand || seen.has(cand.tid)) continue;
    seen.add(cand.tid);
    candidates.push(cand);
    if (candidates.length >= MAX_CANDIDATES) break;
  }
  const result = { ok: true, candidates };
  cacheSet(cacheKey, result, DISCOVER_TTL_MS, now);
  return result;
}

async function runSearchPersonCredits(args = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const name = oneLine(typeof args.name === "string" ? args.name : "").slice(0, 120);
  if (name.length < 2) return { error: "invalid_args", message: "name is required" };
  const role = VALID_ROLES.has(args.role) ? args.role : "any";
  const today = new Date(now).toISOString().slice(0, 10);

  const cacheKey = JSON.stringify(["person", norm(name), role, today]);
  const hit = cacheGet(cacheKey, now);
  if (hit) return hit;

  const search = await fetchTmdb("/search/person", {
    query: name,
    language: "ru-RU",
    include_adult: "false"
  }, opts);
  const people = Array.isArray(search?.results) ? search.results.filter(p => p && Number.isSafeInteger(Number(p.id))) : [];
  if (!people.length) {
    const empty = { ok: true, person: null, candidates: [] };
    cacheSet(cacheKey, empty, STATIC_TTL_MS, now);
    return empty;
  }
  const targetNorm = norm(name);
  const topPeople = people.slice(0, 3);
  const person = topPeople.find(p => norm(p.name) === targetNorm)
    || topPeople.find(p => norm(p.original_name) === targetNorm)
    || people[0];

  const credits = await fetchTmdb(`/person/${person.id}/combined_credits`, { language: "ru-RU" }, opts);
  const cast = Array.isArray(credits?.cast) ? credits.cast : [];
  const crew = Array.isArray(credits?.crew) ? credits.crew : [];
  const directorJobs = new Set(["Director", "Series Director"]);
  const anyCrewJobs = new Set(["Director", "Series Director", "Creator", "Screenplay", "Writer"]);

  let entries = [];
  if (role === "actor") {
    entries = cast;
  } else if (role === "director") {
    entries = crew.filter(c => directorJobs.has(c?.job));
  } else {
    entries = [...cast, ...crew.filter(c => anyCrewJobs.has(c?.job))];
  }

  const byTid = new Map();
  for (const raw of entries) {
    const date = String(raw?.release_date || raw?.first_air_date || "");
    if (date && date > today) continue;
    const cand = normalizeCandidate(raw);
    if (!cand) continue;
    const votes = Number.isFinite(raw.vote_count) ? raw.vote_count : 0;
    const prev = byTid.get(cand.tid);
    if (!prev || votes > prev.votes) byTid.set(cand.tid, { cand, votes });
  }

  const all = [...byTid.values()];
  const notable = all.filter(x => x.votes >= 5);
  const pool = notable.length >= 5 ? notable : all;
  pool.sort((a, b) => b.cand.year - a.cand.year || b.votes - a.votes);

  const result = {
    ok: true,
    person: oneLine(person.name).slice(0, 120),
    candidates: pool.slice(0, MAX_CANDIDATES).map(x => x.cand)
  };
  cacheSet(cacheKey, result, STATIC_TTL_MS, now);
  return result;
}

async function runFindSimilarTmdb(args = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const title = oneLine(typeof args.title === "string" ? args.title : "").slice(0, 160);
  if (title.length < 1) return { error: "invalid_args", message: "title is required" };
  const year = clampYear(args.year, now);
  const kind = VALID_KINDS.has(args.kind) ? args.kind : null;
  const mediaType = kind === "series" ? "tv" : kind === "movie" ? "movie" : null;

  const cacheKey = JSON.stringify(["similar", norm(title), year, mediaType]);
  const hit = cacheGet(cacheKey, now);
  if (hit) return hit;

  const endpoint = mediaType ? `/search/${mediaType}` : "/search/multi";
  const searchParams = {
    query: title,
    language: "ru-RU",
    include_adult: "false"
  };
  if (year && mediaType === "movie") searchParams.primary_release_year = year;
  if (year && mediaType === "tv") searchParams.first_air_date_year = year;

  const search = await fetchTmdb(endpoint, searchParams, opts);
  const rawResults = (Array.isArray(search?.results) ? search.results : [])
    .map(r => (r && !r.media_type && mediaType ? { ...r, media_type: mediaType } : r))
    .filter(r => r && Number.isSafeInteger(Number(r.id)) && (r.media_type === "movie" || r.media_type === "tv"));

  let match = null;
  if (year) {
    const yearOf = r => Number(String(r.release_date || r.first_air_date || "").slice(0, 4)) || 0;
    const exact = rawResults.filter(r => yearOf(r) === year);
    const near = rawResults.filter(r => yearOf(r) && Math.abs(yearOf(r) - year) <= 1);
    match = exact[0] || near[0] || rawResults[0] || null;
  } else {
    match = rawResults[0] || null;
  }

  if (!match) {
    const empty = { ok: true, source: null, candidates: [] };
    cacheSet(cacheKey, empty, STATIC_TTL_MS, now);
    return empty;
  }

  const mType = match.media_type;
  const mId = Number(match.id);
  const seen = new Set([`tmdb:${mType}:${mId}`]);
  const candidates = [];
  const pushResults = list => {
    for (const raw of Array.isArray(list) ? list : []) {
      const cand = normalizeCandidate(raw, mType);
      if (!cand || seen.has(cand.tid)) continue;
      seen.add(cand.tid);
      candidates.push(cand);
      if (candidates.length >= MAX_CANDIDATES) break;
    }
  };

  let recsOk = false;
  let simOk = false;
  try {
    const recs = await fetchTmdb(`/${mType}/${mId}/recommendations`, { language: "ru-RU" }, opts);
    recsOk = true;
    pushResults(recs?.results);
  } catch {}

  if (candidates.length < 10) {
    try {
      const sim = await fetchTmdb(`/${mType}/${mId}/similar`, { language: "ru-RU" }, opts);
      simOk = true;
      pushResults(sim?.results);
    } catch {}
  }

  if (!recsOk && !simOk) throw new Error("tmdb_unavailable");

  const result = {
    ok: true,
    source: normalizeCandidate(match, mType),
    candidates
  };
  cacheSet(cacheKey, result, STATIC_TTL_MS, now);
  return result;
}

async function executeTool(name, args = {}, opts = {}) {
  const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const now = opts.now ?? Date.now();
  try {
    if (name === "get_fresh_catalog") return runGetFreshCatalog(safeArgs, now);
    if (!config.TMDB_API_KEY) return { error: "tmdb_unavailable" };
    if (name === "discover_tmdb") return await runDiscoverTmdb(safeArgs, { ...opts, now });
    if (name === "search_person_credits") return await runSearchPersonCredits(safeArgs, { ...opts, now });
    if (name === "find_similar_tmdb") return await runFindSimilarTmdb(safeArgs, { ...opts, now });
    return { error: "unknown_tool" };
  } catch (err) {
    return { error: "tmdb_unavailable" };
  }
}

function _reset() {
  cache.clear();
}

module.exports = {
  TOOL_DECLARATIONS,
  executeTool,
  resolveGenreIds,
  normalizeCandidate,
  _reset,
  _cacheSize: () => cache.size
};

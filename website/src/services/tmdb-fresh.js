"use strict";

const config = require("../config");
const { makeJsonWriter, readJsonFile } = require("../utils/json-writer");
const { genresOf, IMG_FILE } = require("./posters");

// ---- Локальный кэш новинок и трендов TMDB ---------------------------------------------------------------------
// Периодически подтягивает актуальные фильмы и сериалы (тренды недели, сейчас в кино / в эфире, популярные новинки
// за последние 18 месяцев) и хранит до MAX_ITEMS компактных записей в памяти и на диске.
// Подбор по настроению читает из этого индекса мгновенно без лишних сетевых запросов к TMDB.
const TMDB_API_BASE = "https://api.themoviedb.org/3";
const FETCH_TIMEOUT_MS = 8000;
const MAX_ITEMS = 500;
const RETRY_AFTER_ERR_MS = 5 * 60 * 1000;
const VALID_BUCKETS = new Set(["trending", "now_playing", "recent"]);
const BUCKET_ORDER = ["trending", "now_playing", "recent"];

const ttlMs = () => Math.max(1, Number(config.AI_DISCOVERY_FRESH_HOURS) || 12) * 3600 * 1000;

const oneLine = s => String(s ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const normText = s => oneLine(s).toLowerCase().replace(/ё/g, "е");

function shorten(str, max = 180) {
  const s = oneLine(str);
  if (!s) return "";
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const ws = cut.lastIndexOf(" ");
  return (ws > max * 0.6 ? cut.slice(0, ws) : cut).trimEnd() + "…";
}

function yearOf(raw) {
  const y = Number(String(raw?.release_date || raw?.first_air_date || "").slice(0, 4));
  return Number.isInteger(y) && y >= 1890 && y <= 2200 ? y : null;
}

/** Приведение сырого объекта TMDB к компактному виду кандидата (без служебных полей). */
function toCandidate(raw, defaultType = null, buckets = []) {
  if (!raw || typeof raw !== "object") return null;
  const mediaType = raw.media_type === "tv" || raw.media_type === "movie" ? raw.media_type : defaultType;
  const id = Number(raw.id);
  if (!mediaType || !Number.isSafeInteger(id) || id <= 0) return null;
  const kind = mediaType === "tv" ? "series" : "movie";
  const title = oneLine(raw.title || raw.name || raw.original_title || raw.original_name).slice(0, 160);
  const original = oneLine(raw.original_title || raw.original_name || title).slice(0, 160);
  const year = yearOf(raw);
  if (!title || !year) return null;
  const file = raw.poster_path ? String(raw.poster_path).replace(/^\//, "") : "";
  const poster = IMG_FILE.test(file) ? `/api/poster/img/w342/${file}` : null;
  const rating = Number(raw.vote_average) > 0 ? Math.round(Number(raw.vote_average) * 10) / 10 : null;
  const lang = typeof raw.original_language === "string" && raw.original_language.trim()
    ? raw.original_language.trim().toLowerCase().slice(0, 8)
    : null;
  const genres = genresOf(raw.genre_ids || (Array.isArray(raw.genres) ? raw.genres.map(g => g?.id) : []));
  const overview = shorten(raw.overview, 180);
  const bucketList = [...new Set((Array.isArray(buckets) ? buckets : []).filter(b => VALID_BUCKETS.has(b)))];
  return {
    tid: `tmdb:${mediaType}:${id}`,
    title,
    original,
    year,
    kind,
    genres,
    rating,
    lang,
    poster,
    overview,
    ...(bucketList.length ? { buckets: bucketList } : {})
  };
}

let state = { updatedAt: 0, items: [] };
let inflight = null;
let lastErrorAt = 0;

function isValidStoredItem(it) {
  return Boolean(
    it &&
    typeof it.tid === "string" &&
    /^tmdb:(movie|tv):\d+$/.test(it.tid) &&
    typeof it.title === "string" &&
    it.title &&
    Number.isInteger(it.year) &&
    (it.kind === "movie" || it.kind === "series")
  );
}

function loadFromDisk() {
  if (!config.TMDB_FRESH_CACHE_FILE) return;
  const saved = readJsonFile(config.TMDB_FRESH_CACHE_FILE);
  if (!saved || !Array.isArray(saved.items)) return;
  const items = saved.items.filter(isValidStoredItem).slice(0, MAX_ITEMS);
  const updatedAt = Number(saved.updatedAt) > 0 ? Number(saved.updatedAt) : 0;
  state = { updatedAt, items };
}

loadFromDisk();

const saveCache = makeJsonWriter(
  config.TMDB_FRESH_CACHE_FILE,
  () => ({ updatedAt: state.updatedAt, items: state.items }),
  2000
);

function dateDaysShift(now, monthsBack) {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = Math.min(d.getUTCDate(), 28);
  return new Date(Date.UTC(y, m - monthsBack, day)).toISOString().slice(0, 10);
}

async function fetchTmdbJson(pathname, params = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const url = new URL(TMDB_API_BASE + pathname);
  url.searchParams.set("api_key", config.TMDB_API_KEY);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const res = await globalThis.fetch(url.toString(), {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(Math.max(500, Math.min(FETCH_TIMEOUT_MS, timeoutMs)))
  });
  if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
  return res.json();
}

function buildRequests(now) {
  const today = new Date(now).toISOString().slice(0, 10);
  const since = dateDaysShift(now, 18);
  const reqs = [];
  for (const page of [1, 2]) {
    reqs.push({
      path: "/trending/movie/week",
      params: { language: "ru-RU", page },
      defaultType: "movie",
      bucket: "trending"
    });
    reqs.push({
      path: "/trending/tv/week",
      params: { language: "ru-RU", page },
      defaultType: "tv",
      bucket: "trending"
    });
    reqs.push({
      path: "/movie/now_playing",
      params: { language: "ru-RU", region: "RU", page },
      defaultType: "movie",
      bucket: "now_playing"
    });
    reqs.push({
      path: "/tv/on_the_air",
      params: { language: "ru-RU", page },
      defaultType: "tv",
      bucket: "now_playing"
    });
    reqs.push({
      path: "/discover/movie",
      params: {
        language: "ru-RU",
        include_adult: "false",
        sort_by: "popularity.desc",
        "vote_count.gte": 50,
        "primary_release_date.gte": since,
        "primary_release_date.lte": today,
        page
      },
      defaultType: "movie",
      bucket: "recent"
    });
    reqs.push({
      path: "/discover/tv",
      params: {
        language: "ru-RU",
        include_adult: "false",
        sort_by: "popularity.desc",
        "vote_count.gte": 30,
        "first_air_date.gte": since,
        "first_air_date.lte": today,
        page
      },
      defaultType: "tv",
      bucket: "recent"
    });
  }
  return reqs;
}

function mergeCandidate(existing, next, score) {
  const bucketSet = new Set([...(existing.item.buckets || []), ...(next.buckets || [])]);
  const buckets = BUCKET_ORDER.filter(b => bucketSet.has(b));
  const merged = {
    ...existing.item,
    title: existing.item.title || next.title,
    original: existing.item.original || next.original,
    genres: existing.item.genres?.length ? existing.item.genres : next.genres,
    rating: existing.item.rating ?? next.rating,
    lang: existing.item.lang || next.lang,
    poster: existing.item.poster || next.poster,
    overview: existing.item.overview || next.overview,
    buckets
  };
  return {
    item: merged,
    pop: Math.max(existing.pop, score.pop),
    votes: Math.max(existing.votes, score.votes)
  };
}

async function performRefresh(now) {
  const requests = buildRequests(now);
  const byTid = new Map();
  let okCount = 0;

  // Запросы выполняются небольшими пачками, чтобы не устраивать всплеск соединений к TMDB.
  const CONCURRENCY = 4;
  let idx = 0;
  const worker = async () => {
    while (idx < requests.length) {
      const req = requests[idx++];
      try {
        const data = await fetchTmdbJson(req.path, req.params);
        if (!Array.isArray(data?.results)) continue;
        okCount++;
        for (const raw of data.results) {
          const cand = toCandidate(raw, req.defaultType, [req.bucket]);
          if (!cand) continue;
          const score = {
            pop: Number.isFinite(raw.popularity) ? raw.popularity : 0,
            votes: Number.isFinite(raw.vote_count) ? raw.vote_count : 0
          };
          const prev = byTid.get(cand.tid);
          if (prev) byTid.set(cand.tid, mergeCandidate(prev, cand, score));
          else byTid.set(cand.tid, { item: cand, pop: score.pop, votes: score.votes });
        }
      } catch (err) {
        // Частичный сбой одного эндпоинта допустим — остальные результаты сохраняем.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, requests.length) }, worker));

  if (!okCount || !byTid.size) {
    lastErrorAt = now;
    return false;
  }

  // При частичном сбое не затираем полный кэш слишком маленькой выборкой.
  const hadSubstantialCache = state.items.length >= 20;
  const tooFewRequestsOk = okCount < Math.ceil(requests.length / 2);
  const tooFewItems = okCount < requests.length && byTid.size < Math.min(20, Math.floor(state.items.length / 2));
  if (hadSubstantialCache && (tooFewRequestsOk || tooFewItems)) {
    lastErrorAt = now;
    return false;
  }

  const ranked = [...byTid.values()]
    .sort((a, b) =>
      (b.item.buckets?.length || 0) - (a.item.buckets?.length || 0) ||
      b.pop - a.pop ||
      b.votes - a.votes ||
      (b.item.rating || 0) - (a.item.rating || 0)
    )
    .slice(0, MAX_ITEMS)
    .map(entry => entry.item);

  state = { updatedAt: now, items: ranked };
  lastErrorAt = 0;
  saveCache();
  return true;
}

function isStale(now = Date.now()) {
  if (!state.updatedAt || !state.items.length) return true;
  return now - state.updatedAt >= ttlMs();
}

/** Обновить кэш, если он устарел (или force: true). Параллельные вызовы разделяют один inflight Promise. */
function refreshIfNeeded({ force = false, now = Date.now() } = {}) {
  if (!config.TMDB_API_KEY) return Promise.resolve(false);
  if (inflight) return inflight;
  if (!force) {
    if (!isStale(now)) return Promise.resolve(false);
    if (lastErrorAt && now - lastErrorAt < RETRY_AFTER_ERR_MS) return Promise.resolve(false);
  }
  const job = performRefresh(now)
    .catch(() => {
      lastErrorAt = now;
      return false;
    })
    .finally(() => {
      if (inflight === job) inflight = null;
    });
  inflight = job;
  return job;
}

function getSnapshot() {
  if (!config.TMDB_API_KEY) return [];
  return state.items;
}

function selectCandidates({ kind, genres, yearFrom, yearTo, bucket, limit = 20 } = {}) {
  if (!config.TMDB_API_KEY) return [];
  const cap = Math.max(1, Math.min(30, Number.isInteger(limit) ? limit : 20));
  const wantKind = kind === "movie" || kind === "series" ? kind : null;
  const wantBucket = typeof bucket === "string" && VALID_BUCKETS.has(bucket) ? bucket : null;
  const minYear = Number.isInteger(yearFrom) ? yearFrom : null;
  const maxYear = Number.isInteger(yearTo) ? yearTo : null;
  const wantGenres = (Array.isArray(genres) ? genres : [])
    .map(g => normText(g))
    .filter(Boolean)
    .slice(0, 4);

  const scored = [];
  for (const item of state.items) {
    if (wantKind && item.kind !== wantKind) continue;
    if (wantBucket && !(item.buckets || []).includes(wantBucket)) continue;
    if (minYear !== null && item.year < minYear) continue;
    if (maxYear !== null && item.year > maxYear) continue;
    let genreMatches = 0;
    if (wantGenres.length) {
      const itemGenres = (item.genres || []).map(g => normText(g));
      for (const wg of wantGenres) {
        if (itemGenres.some(ig => ig === wg || ig.includes(wg) || wg.includes(ig))) genreMatches++;
      }
      if (!genreMatches) continue;
    }
    scored.push({ item, genreMatches });
  }

  if (wantGenres.length) {
    scored.sort((a, b) =>
      b.genreMatches - a.genreMatches ||
      (b.item.buckets?.length || 0) - (a.item.buckets?.length || 0) ||
      (b.item.rating || 0) - (a.item.rating || 0)
    );
  }
  return scored.slice(0, cap).map(s => s.item);
}

function status(now = Date.now()) {
  return {
    count: state.items.length,
    updatedAt: state.updatedAt || null,
    stale: isStale(now)
  };
}

function flushCache() {
  saveCache.flush(true);
}

function _reset({ reload = false } = {}) {
  state = { updatedAt: 0, items: [] };
  inflight = null;
  lastErrorAt = 0;
  if (reload) loadFromDisk();
}

// Фоновый таймер обновления с unref(): не мешает завершению процесса и тестам.
const bgTimer = setInterval(() => {
  if (config.TMDB_API_KEY) refreshIfNeeded().catch(() => {});
}, Math.min(ttlMs(), 60 * 60 * 1000));
bgTimer.unref?.();

module.exports = {
  TMDB_FRESH_TTL_MS: ttlMs(),
  getSnapshot,
  selectCandidates,
  refreshIfNeeded,
  status,
  toCandidate,
  flushCache,
  _reset
};

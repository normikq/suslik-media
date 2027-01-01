"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const config = require("../config");
const { identify, rawTid, resolveTid, titles, upsertTitleFromTmdb } = require("./titles");
const { parseMediaName, stripEdition, decimalVersionFallback, collectionBaseTitles, collectionMemberTitles, collectionMemberQueries, numberedBilingualFilm, stripMidPartNumber, withQueryYear, latinToCyrillic } = require("./title-parser");
const { posterIdentity, collectionOf, collectionVideos } = require("./watch-titles");
const { makeJsonWriter } = require("../utils/json-writer");
const { posterQueryVariants } = require("../../poster-query");

// Ответы TMDB на поиск постера и баннеров кэшируются в памяти и на диске (до 3000 названий / 300 баннеров):
// после перезапуска сервера или через сутки не нужно заново ходить в TMDB по тем же фильмам.
const POSTER_HIT_TTL_MS = 7 * 24 * 3600 * 1000;
const POSTER_MISS_TTL_MS = 24 * 3600 * 1000;
const PROVISIONAL_TTL_MS = 60 * 1000;
const AVATAR_TTL_MS = 24 * 3600 * 1000;
const FILM_DETAILS_VERSION = 4;
const POSTER_MATCHER_VERSION = 4;
const COLLECTION_TMDB_BUDGET = 6;
const COLLECTION_TMDB_CONCURRENCY = 2;
const COLLECTION_DEFAULT_RETRY_MS = 5000;
const COLLECTION_MAX_RETRY_MS = 60000;
const posterLookupCache = new Map(); // query -> { at, body, ref, matcherVersion, provisional? }
const collectionResultCache = new Map(); // ordered queries -> { at, body, ref, matchedKey, matcherVersion }
const collectionCoverCache = new Map(); // cc:magnetId:rev:lang:vN -> { at, body, matcherVersion, lang, revision }
const tmdbCollectionCache = new Map(); // id\0lang -> { at, data }
const heroCache = new Map(); // query|season -> { at, body }
const movieCollectionCache = new Map(); // tmdbMovieId -> { at, collectionId }
const lookupTtl = entry => entry?.provisional ? PROVISIONAL_TTL_MS : (entry?.ref || entry?.body?.poster ? POSTER_HIT_TTL_MS : POSTER_MISS_TTL_MS);
const collectionCoverTtl = entry => entry?.body?.poster ? POSTER_HIT_TTL_MS : POSTER_MISS_TTL_MS;
const isValidCollectionCoverEntry = (entry, { now = Date.now() } = {}) => Boolean(
  entry && entry.body && !entry.provisional && !entry.body.provisional && !entry.body.lookupUnavailable
  && entry.matcherVersion === POSTER_MATCHER_VERSION
  && now - Number(entry.at || 0) < collectionCoverTtl(entry)
);
const isMatcherVersioned = (entry, key = "") => Boolean(
  entry?.ref?.media_type === "movie"
  || entry?.body?.type === "movie"
  || entry?.body?.type === "collection"
  || key.startsWith("part\0")
  || key.startsWith("col:")
  || key.startsWith("cc:")
  || entry?.matcherVersion !== undefined
);
function isValidLookupEntry(entry, { now = Date.now(), key = "", allowProvisional = false } = {}) {
  if (!entry || !entry.body) return false;
  if (!allowProvisional && entry.provisional) return false;
  if (now - Number(entry.at || 0) >= lookupTtl(entry)) return false;
  if (isMatcherVersioned(entry, key) && entry.matcherVersion !== POSTER_MATCHER_VERSION) return false;
  return true;
}
const POSTER_SIZES = new Set(["w185", "w342", "w500", "w1280"]);
const posterInflight = new Map();
const avatarInflight = new Map();
const searchInflight = new Map();
const heroInflight = new Map();
const collectionCoverInflight = new Map();
const collectionCoverRetryAfter = new Map();
let collectionTmdbActive = 0;
const collectionTmdbQueue = [];

function loadPosterDiskCache() {
  if (!config.POSTER_LOOKUP_CACHE_FILE) return;
  try {
    const saved = JSON.parse(fs.readFileSync(config.POSTER_LOOKUP_CACHE_FILE, "utf8"));
    const now = Date.now();
    if (Array.isArray(saved?.lookup)) {
      for (const [k, v] of saved.lookup) {
        if (!k || !isValidLookupEntry(v, { now, key: k, allowProvisional: false })) continue;
        posterLookupCache.set(k, v);
      }
    }
    if (Array.isArray(saved?.collection)) {
      for (const [k, v] of saved.collection) {
        if (k && v?.ref && v.matchedKey && isValidLookupEntry(v, { now, key: v.matchedKey, allowProvisional: false })) {
          collectionResultCache.set(k, v);
        }
      }
    }
    if (Array.isArray(saved?.hero)) {
      for (const [k, v] of saved.hero) {
        if (!k || !v || !v.body) continue;
        // Refresh banners saved before the current film details format.
        if (hasFilmDetails(v.body) && now - Number(v.at || 0) < POSTER_HIT_TTL_MS) heroCache.set(k, v);
      }
    }
    if (Array.isArray(saved?.collectionCovers)) {
      for (const [k, v] of saved.collectionCovers) {
        if (k && isValidCollectionCoverEntry(v, { now })) collectionCoverCache.set(k, v);
      }
    }
    if (Array.isArray(saved?.tmdbCollections)) {
      for (const [k, v] of saved.tmdbCollections) {
        if (k && v?.data?.id && now - Number(v.at || 0) < POSTER_HIT_TTL_MS) tmdbCollectionCache.set(k, v);
      }
    }
  } catch {}
}
loadPosterDiskCache();

const savePosterDiskCache = makeJsonWriter(
  config.POSTER_LOOKUP_CACHE_FILE,
  () => {
    const now = Date.now();
    const lookup = [];
    for (const [k, v] of posterLookupCache) {
      if (isValidLookupEntry(v, { now, key: k, allowProvisional: false })) lookup.push([k, v]);
    }
    const hero = [];
    for (const [k, v] of heroCache) {
      if (hasFilmDetails(v?.body) && now - Number(v?.at || 0) < POSTER_HIT_TTL_MS) hero.push([k, v]);
    }
    const collection = [...collectionResultCache].filter(([, v]) => v?.ref && v.matchedKey && isValidLookupEntry(v, { now, key: v.matchedKey, allowProvisional: false }));
    const collectionCovers = [...collectionCoverCache].filter(([, v]) => isValidCollectionCoverEntry(v, { now }));
    const tmdbCollections = [...tmdbCollectionCache].filter(([, v]) => v?.data?.id && now - Number(v.at || 0) < POSTER_HIT_TTL_MS);
    return { lookup, hero, collection, collectionCovers, tmdbCollections };
  },
  5000
);

const IMG_FILE = /^[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/;

// Подбор постера по типу и году выпуска.
// Год известен — только тот же год (±1: премьера на фестивале, сериал под Новый год); фильм другого года не берётся
// никогда («Айда!», сериал 2026, и «Opera Ayda»; «Dune (1999)» — не «Дюна» 1984). kind ("movie"|"tv") — сначала свой тип.
const yearOfTmdb = item => Number(String((item && (item.release_date || item.first_air_date)) || "").slice(0, 4)) || 0;
const tmdbStat = (item, key) => Number.isFinite(item[key]) && item[key] > 0 ? item[key] : 0;
const compareTmdbStats = (a, b) => tmdbStat(b, "vote_count") - tmdbStat(a, "vote_count") ||
  tmdbStat(b, "popularity") - tmdbStat(a, "popularity");

const normalizeSearchTitle = value => String(value || "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Результаты поиска TMDB (у search/movie и search/tv нет media_type — передайте defaultType) → подходящие по типу и году. */
function tmdbCandidates(results, { query = "", year = null, kind = null, defaultType = null, needPoster = false, needId = !needPoster } = {}) {
  let found = (Array.isArray(results) ? results : [])
    .map(x => (x && !x.media_type && defaultType ? { ...x, media_type: defaultType } : x))
    .filter(x => x && (!needId || x.id) && (x.media_type === "movie" || x.media_type === "tv") && (!needPoster || x.poster_path));
  if (kind) {
    const same = found.filter(x => x.media_type === kind);
    if (same.length) found = same;
  }
  const preferRussian = /\p{Script=Cyrillic}/u.test(query);
  const rank = items => {
    if (!items.some(x => tmdbStat(x, "vote_count") || tmdbStat(x, "popularity"))) return items;
    return [...items].sort((a, b) => (
      preferRussian ? Number(b.original_language === "ru") - Number(a.original_language === "ru") : 0
    ) || compareTmdbStats(a, b));
  };
  if (!year) {
    const normQuery = normalizeSearchTitle(query);
    const isExact = x => [x.title, x.name, x.original_title, x.original_name].some(v => v && normalizeSearchTitle(v) === normQuery);
    const exact = normQuery ? found.filter(isExact) : [];
    if (!exact.length) return found;
    const rankedExact = exact.every(x => Number.isFinite(x.vote_count)) ? rank(exact) : exact;
    return [...rankedExact, ...found.filter(x => !isExact(x))];
  }
  const exact = found.filter(x => yearOfTmdb(x) === year);
  const near = found.filter(x => yearOfTmdb(x) !== year && Math.abs(yearOfTmdb(x) - year) <= 1);
  return [...rank(exact), ...rank(near)];
}

/** Один фильм из результатов: первый подходящий по правилам tmdbCandidates или null. */
function pickTmdb(results, opts = {}) {
  return tmdbCandidates(results, opts)[0] || null;
}

// Название по-русски из переводов TMDB (сначала ru-RU, потом другие ru); у русского фильма без перевода — оригинал.
// Перевода нет — пустая строка. [data] — ответ /{type}/{id}/translations, [match] — результат поиска.
function russianTitle(data, match) {
  const list = Array.isArray(data?.translations) ? data.translations : [];
  const text = v => (typeof v === "string" ? v.trim() : "");
  const ru = list.filter(t => t && t.iso_639_1 === "ru").sort((a, b) => (b.iso_3166_1 === "RU") - (a.iso_3166_1 === "RU"));
  for (const t of ru) {
    const name = text(t.data?.title) || text(t.data?.name);
    if (name) return name.slice(0, 200);
  }
  return match?.original_language === "ru" ? text(match.original_title || match.original_name).slice(0, 200) : "";
}

// Жанры TMDB (фильмы и сериалы) по-русски: поиск идёт без языка и даёт только номера жанров
const GENRES_RU = {
  28: "боевик", 12: "приключения", 16: "мультфильм", 35: "комедия", 80: "криминал", 99: "документальный", 18: "драма",
  10751: "семейный", 14: "фэнтези", 36: "история", 27: "ужасы", 10402: "музыка", 9648: "детектив", 10749: "мелодрама",
  878: "фантастика", 10770: "телефильм", 53: "триллер", 10752: "военный", 37: "вестерн", 10759: "боевик и приключения",
  10762: "детский", 10763: "новости", 10764: "реалити-шоу", 10765: "фантастика и фэнтези", 10766: "мыльная опера",
  10767: "ток-шоу", 10768: "война и политика"
};
function genresOf(ids) {
  return (Array.isArray(ids) ? ids : []).map(id => GENRES_RU[id]).filter(Boolean).slice(0, 4);
}

// Для баннера: лучший широкий кадр БЕЗ текста на нём (iso_639_1 = null), логотип названия (русский, иначе на языке
// оригинала; другого нет — без логотипа, страница пишет название), описание по-русски. Любая ошибка — баннер остаётся
// с тем, что нашёл поиск.
function logoLang(match) {
  const l = typeof match.original_language === "string" ? match.original_language.toLowerCase() : "";
  return /^[a-z]{2}$/.test(l) && l !== "ru" ? l : null;
}
function fetchBannerImages(base, match) {
  const langs = ["ru", logoLang(match), "null"].filter(Boolean).join(",");
  return axios.get(`${base}/images`, { params: { api_key: config.TMDB_API_KEY, include_image_language: langs }, timeout: 5000 })
    .then(r => r.data).catch(() => null);
}

function applyBannerImages(body, match, images) {
  const orig = logoLang(match);
  const name = f => (f && f.file_path ? String(f.file_path).replace(/^\//, "") : "");
  const score = f => (Number(f.vote_average) || 0) * 10 + Math.min(Number(f.vote_count) || 0, 20) / 20;
  const wide = (images?.backdrops || []).filter(f => !f.iso_639_1 && f.width >= 1280 && IMG_FILE.test(name(f))).sort((x, y) => score(y) - score(x));
  if (wide.length) body.backdrop = `/api/poster/img/w1280/${name(wide[0])}`;
  const logos = (images?.logos || []).filter(f => IMG_FILE.test(name(f)) && !name(f).endsWith(".svg"));
  const best = lang => logos.filter(f => f.iso_639_1 === lang).sort((x, y) => score(y) - score(x))[0];
  const logo = best("ru") || (orig && best(orig));
  if (logo) body.logo = `/api/poster/img/w500/${name(logo)}`;
}

async function addBannerExtras(body, match, rawQuery, hero = true) {
  const base = `https://api.themoviedb.org/3/${match.media_type}/${match.id}`;
  const [images, details] = await Promise.all([
    hero ? fetchBannerImages(base, match) : null,
    axios.get(base, { params: { api_key: config.TMDB_API_KEY, language: "ru-RU", append_to_response: "credits" }, timeout: 5000 }).then(r => r.data).catch(() => null)
  ]);
  applyBannerImages(body, match, images);
  applyFilmDetails(body, details, match.media_type);
  upsertTitleFromTmdb(rawQuery, details, body, match, { skipRaw: true });
}

const countryNames = new Intl.DisplayNames(["ru"], { type: "region", fallback: "none" });

function applyFilmDetails(body, details, type) {
  if (type === "movie" && Number(details?.id) > 0 && "belongs_to_collection" in (details || {})) {
    rememberMovieCollection(details.id, details.belongs_to_collection?.id ?? null);
  }
  const ov = typeof details?.overview === "string" ? details.overview.trim() : "";
  if (ov) body.overview = ov.slice(0, 600);
  // Карточка фильма в Discord Activity: жанры по-русски и длительность (у сериала — серии)
  const genres = (Array.isArray(details?.genres) ? details.genres : [])
    .map(g => GENRES_RU[g?.id] || (typeof g?.name === "string" ? g.name.trim().toLowerCase() : ""))
    .filter(Boolean);
  if (genres.length) body.genres = genres.slice(0, 4);
  const runtime = Number(details?.runtime) || Number(Array.isArray(details?.episode_run_time) ? details.episode_run_time[0] : 0) || 0;
  const names = rows => (Array.isArray(rows) ? rows : []).map(row => row?.name).filter(Boolean).slice(0, 4).join(", ");
  if (details) {
    body.cast = names(details.credits?.cast);
    const directors = names(details.credits?.crew?.filter(person => person.job === "Director"));
    const creators = type === "tv" ? names(details.created_by) : "";
    if (!directors && creators) body.creators = creators;
    body.directors = directors || creators;
    body.details_version = FILM_DETAILS_VERSION;
    const countries = details.production_countries?.length ? details.production_countries : details.origin_country;
    body.country = (Array.isArray(countries) ? countries : []).map(country => {
      const code = typeof country === "string" ? country : country?.iso_3166_1;
      const localized = /^[A-Z]{2}$/.test(code) && countryNames.of(code);
      return localized || (typeof country === "string" ? country : country?.name || code);
    }).filter(Boolean).join(", ");
  }
  if (runtime > 0 && runtime < 1000) body.runtime = Math.round(runtime);
  if (Number(details?.number_of_seasons) > 0) body.seasons = Number(details.number_of_seasons);
}

// Сезон, который смотрят (&season=N): год выхода, описание и рейтинг этого сезона вместо сведений о первом.
// У сезона нет своего описания или рейтинга (TMDB часто пуст по-русски) — остаются сведения сериала.
function fetchSeason(match, season) {
  const url = `https://api.themoviedb.org/3/tv/${match.id}/season/${season}`;
  return axios.get(url, { params: { api_key: config.TMDB_API_KEY, language: "ru-RU" }, timeout: 5000 }).then(r => r.data).catch(() => null);
}

function applySeason(body, data, season) {
  if (!data) return;
  const year = String(data.air_date || "").slice(0, 4);
  if (/^\d{4}$/.test(year)) body.year = year;
  const ov = typeof data.overview === "string" ? data.overview.trim() : "";
  if (ov) body.overview = ov.slice(0, 600);
  if (Number(data.vote_average) > 0) body.rating = Math.round(Number(data.vote_average) * 10) / 10;
  body.season = season;
}

function posterBody(match, ruTitle) {
  const file = match?.poster_path ? String(match.poster_path).replace(/^\//, "") : "";
  const backdropFile = match && match.backdrop_path ? String(match.backdrop_path).replace(/^\//, "") : "";
  return {
    poster: /^[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/.test(file) ? `/api/poster/img/w500/${file}` : null,
    poster_url: /^[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/.test(file) ? `https://image.tmdb.org/t/p/w500/${file}` : null,
    title: ruTitle || match?.title || match?.name || null,
    // только русское название (или null): подпись плитки, когда пользователь не принял название от ИИ
    title_ru: ruTitle || null,
    type: match ? match.media_type : null,
    animation: !!match && Array.isArray(match.genre_ids) && match.genre_ids.includes(16), // 16 = Animation в TMDB
    // Для баннера «Продолжить просмотр» на ПК: широкая картинка, описание, год и рейтинг (у старых клиентов поля игнорируются)
    backdrop: /^[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/.test(backdropFile) ? `/api/poster/img/w1280/${backdropFile}` : null,
    overview: match && typeof match.overview === "string" && match.overview.trim() ? match.overview.trim().slice(0, 600) : null,
    year: match ? String(match.release_date || match.first_air_date || "").slice(0, 4) || null : null,
    rating: match && Number(match.vote_average) > 0 ? Math.round(Number(match.vote_average) * 10) / 10 : null,
    // Для категорий и карточки фильма в Discord Activity: оригинальное название, язык оригинала (аниме — ja), жанры
    original: match ? String(match.original_title || match.original_name || "").trim().slice(0, 200) || null : null,
    lang: match && typeof match.original_language === "string" ? match.original_language.slice(0, 8) : null,
    genres: match ? genresOf(match.genre_ids) : []
  };
}

function heroSeason(type, season) {
  return type === "tv" && Number.isInteger(season) && season > 0 && season < 100 ? season : 0;
}

function heroByTid(tid, requestedSeason) {
  const match = typeof tid === "string" && /^tmdb:(movie|tv):([1-9]\d{0,15})$/.exec(tid);
  if (!match || !Number.isSafeInteger(Number(match[2]))) {
    throw Object.assign(new Error("Некорректный идентификатор TMDB."), { status: 400 });
  }
  if (!config.TMDB_API_KEY) {
    throw Object.assign(new Error("На сервере не задан TMDB_API_KEY."), { status: 503 });
  }
  const [, type, id] = match;
  const season = heroSeason(type, requestedSeason);
  const key = `id:${tid}`;
  if (season) {
    return cachedHero(`${key}|s${season}`, async () => {
      const [base, seasonData] = await Promise.all([heroByTid(tid), fetchSeason({ id }, season)]);
      const body = { ...base };
      applySeason(body, seasonData, season);
      return body;
    });
  }
  return cachedHero(key, async () => {
    const url = `https://api.themoviedb.org/3/${type}/${id}`;
    const { data } = await axios.get(url, {
      params: { api_key: config.TMDB_API_KEY, language: "ru-RU", append_to_response: "credits" }, timeout: 5000
    }).catch(cause => {
      throw Object.assign(new Error("Не удалось получить карточку TMDB.", { cause }), { status: 502 });
    });
    if (Number(data?.id) !== Number(id)) {
      throw Object.assign(new Error("Не удалось получить карточку TMDB."), { status: 502 });
    }
    const genreIds = Array.isArray(data.genres) ? data.genres.map(genre => genre.id) : [];
    const details = { ...data, media_type: type, genre_ids: genreIds };
    // Localized details can contain a fallback title even when TMDB has no Russian translation.
    const [translations, images] = await Promise.all([
      fetchPosterTranslations(details),
      fetchBannerImages(url, details)
    ]);
    const body = { ...posterBody(details, russianTitle(translations, details)), tid };
    applyFilmDetails(body, details, type);
    applyBannerImages(body, details, images);
    upsertTitleFromTmdb(body.title || body.original || tid, details, body, details, { skipRaw: true });
    return body;
  });
}

// Дополнения баннера (кадр, логотип, описание по-русски — ещё 2 запроса к TMDB, с сезоном — 3) нужны только
// «Продолжить просмотр»: их просят с ?hero=1 (до 4 названий), обычные плитки медиатеки получают один поиск.
async function searchPoster(rawQuery, opts = {}) {
  if (opts.scope === "collection") return searchCollectionCover(rawQuery, { magnetId: opts.magnetId, lang: opts.lang || "ru-RU" });
  if (opts.collectionPart) return searchCollectionPart(rawQuery, { hero: Boolean(opts.hero), magnetId: opts.magnetId });
  if (opts.hero && opts.tid !== undefined) return heroByTid(opts.tid, opts.season);
  const type = ["tv", "movie"].includes(opts.type) ? opts.type : null;
  const {
    fileName,
    filePath = null,
    expectedYear,
    expectedKind,
    titleKeys,
    releaseNames = [],
    accepted,
    releaseName,
    collection: isCollectionMatch = false,
    collectionMagnetId = null,
    ...context
  } = posterIdentity(rawQuery, opts);
  const collectionContextId = isCollectionMatch ? collectionMagnetId : null;
  const query = fileName || rawQuery;
  const knownTid = context.magnetId && resolveTid("magnet:" + context.magnetId);
  const linkReleaseNames = (tid, names) => {
    if (!tid?.startsWith("tmdb:tv:") || resolveTid("magnet:" + context.magnetId) !== tid) return;
    const verified = new Set(names.map(name => rawTid(name)).filter(Boolean));
    for (const name of releaseNames) {
      // Some season packs have files named only by episode number.
      if (name.split(/\s+\/\s+/).some(part => verified.has(rawTid(part)))) {
        identify({ magnetId: context.magnetId, rawKey: rawTid(name), kind: "tv" });
      }
    }
  };
  const hasKnownId = knownTid?.startsWith("tmdb:");
  const known = hasKnownId ? titles.items[knownTid] : null;
  const matchesKnownId = ref => ref && `tmdb:${ref.media_type}:${ref.id}` === knownTid;
  if (hasKnownId) linkReleaseNames(knownTid, [known?.title, known?.origTitle]);
  const aiIsCurrent = () => {
    if (!context.magnetId) return true;
    const current = require("./aititle").resultFor(context.magnetId, { link: false });
    if (current?.status !== "accepted") return !accepted;
    return current.at === accepted?.at && current.canonical_id === accepted?.canonical_id;
  };
  const fallbackTid = () => {
    if (!aiIsCurrent()) return null;
    if (hasKnownId) return knownTid;
    return resolveTid(identify({ ...context, name: query, kind: type, skipRaw: Boolean(context.magnetId) }));
  };
  const release = releaseName && parseMediaName(releaseName);
  const collectionBases = isCollectionMatch && releaseName ? collectionBaseTitles(releaseName) : [];
  const candidates = [known?.origTitle, known?.title_ru, known?.title, accepted?.original, accepted?.base, ...collectionBases, ...(release?.queries || [])].filter(Boolean);
  const transliterated = new Set(candidates.map(latinToCyrillic).filter(Boolean).map(name => rawTid(name, true)));
  const canLink = ({ body, ref }) => {
    const matchedYear = Number(body.year);
    return (!expectedKind || ref?.media_type === expectedKind)
      && (!expectedYear || ref?.media_type !== "movie" || (matchedYear && Math.abs(matchedYear - expectedYear) <= 1))
      && (!titleKeys || [body.title, body.original, body.title_ru].some(name => {
        const key = rawTid(name, true);
        return titleKeys.has(key) || (ref?.original_language === "ru" && transliterated.has(key));
      }));
  };
  const unavailable = () => ({ poster: null, tid: fallbackTid(), lookupUnavailable: true });
  const knownPoster = async season => {
    const body = await heroByTid(knownTid, season);
    return aiIsCurrent() ? body : unavailable();
  };
  let base;
  try {
    if (hasKnownId && opts.hero) return await knownPoster(opts.season);
    const year = expectedKind === "tv" ? accepted?.year : expectedYear;
    const expanded = [];
    for (const name of candidates) {
      const stripped = stripEdition(name).title;
      if (stripped && stripped !== name) expanded.push(stripped, name);
      else expanded.push(name);
    }
    const fallbacks = year
      ? candidates.map(name => {
        const stripped = stripEdition(name).title;
        return decimalVersionFallback(stripped) || decimalVersionFallback(name);
      }).filter(Boolean)
      : [];
    const queries = [...new Set([...expanded.map(name => withQueryYear(name, year)), rawQuery, ...fallbacks.map(name => withQueryYear(name, year))])];
    let unverified;
    let sawProvisional = false;
    for (const candidate of queries) {
      base = await searchBase(candidate, known?.kind || expectedKind || type, false, {
        collectionMagnetId: collectionContextId,
        excludePath: filePath,
        releaseName
      });
      if (base.provisional) {
        sawProvisional = true;
        if (!base.ref && isCollectionMatch) break;
        if (base.ref && (hasKnownId ? matchesKnownId(base.ref) : canLink(base))) break;
        continue;
      }
      if (base.ref && (hasKnownId ? matchesKnownId(base.ref) : canLink(base))) break;
      if (base.ref && !unverified) unverified = base;
    }
    if (!aiIsCurrent()) return unavailable();
    if (sawProvisional && (!base?.ref || base.provisional)) return provisionalPoster();
    if (hasKnownId && !matchesKnownId(base.ref)) return await knownPoster();
    if (isCollectionMatch && expectedYear && !canLink(base)) {
      base = { body: posterBody(null, ""), ref: null };
    } else if (!base.ref && unverified) {
      base = unverified;
    }
  } catch (error) {
    if (!opts.magnetId || !(error.status >= 500)) throw error;
    return unavailable();
  }
  const safeContext = !hasKnownId && canLink(base) ? context : { skipRaw: true };
  if (hasKnownId) {
    upsertTitleFromTmdb(query, null, base.body, base.ref, { skipRaw: true });
  }
  const tid = hasKnownId
    ? knownTid
    : base.ref
      ? upsertTitleFromTmdb(query, null, base.body, base.ref, safeContext)
      : fallbackTid();
  if (base.ref && safeContext.magnetId) linkReleaseNames(tid, [base.body.title, base.body.original, base.body.title_ru]);
  const result = body => aiIsCurrent()
    ? { ...body, tid: resolveTid(tid), ...(!body.lookupUnavailable && !body.provisional ? { matcher_version: POSTER_MATCHER_VERSION } : {}) }
    : unavailable();
  if (!opts.hero || !base.ref) return result(base.body);
  const season = heroSeason(base.ref.media_type, opts.season);
  const key = season ? `${base.ck}|s${season}` : base.ck;
  return result(await cachedHero(key, async () => {
    const body = { ...base.body };
    const [, seasonData] = await Promise.all([addBannerExtras(body, base.ref, rawQuery), season ? fetchSeason(base.ref, season) : null]);
    applySeason(body, seasonData, season);
    return body;
  }));
}

function rawDecimalFallback(raw, year, stripPartPrefix = false) {
  if (!year) return null;
  let s = String(raw || "").normalize("NFKC")
    .replace(/\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|webm|wmv|mpg|mpeg|flv|vob|m2v|iso)$/i, "")
    .trim();
  if (stripPartPrefix) {
    s = s.replace(/^(?:(?:фильм|film|part|часть)[ ._-]+)?\d{1,2}(?:\s*[._–—-]\s*|\s+)/iu, "");
  }
  s = s.replace(/[\s._-]*[\[(]?(?:19|20)\d{2}[\])]?[\s._-]*$/, "").replace(/[._]+$/, "").trim();
  const fb = decimalVersionFallback(s);
  return fb ? fb.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim() : null;
}

function collectionQueries(query, parsed = parseMediaName(query, { collectionPart: true }), { releaseName = null, filePath = null } = {}) {
  const isBasename = filePath?.split(/[/\\]/).at(-1) === query;
  const effectiveParsed = filePath && filePath !== query && (isBasename || !parsed.year || !/\p{L}/u.test(parsed.title))
    ? parseMediaName(filePath, { collectionPart: true })
    : parsed;
  const year = effectiveParsed.year || parsed.year;
  const bilingual = numberedBilingualFilm(filePath || query, year, releaseName);
  if (bilingual) return [bilingual.enTitle, bilingual.ruTitle].map(name => withQueryYear(name, year));
  const preferEffective = effectiveParsed !== parsed && (
    (!/\p{L}/u.test(parsed.title) && /\p{L}/u.test(effectiveParsed.title))
    || (isBasename && parsed.partNumber === null && effectiveParsed.partNumber !== null)
  );
  const orderedRaw = preferEffective
    ? [...effectiveParsed.queries, ...parsed.queries]
    : [...parsed.queries, ...effectiveParsed.queries];
  const dedupedRaw = [...new Set(collectionMemberQueries(orderedRaw.filter(Boolean)))];
  const rawNames = dedupedRaw.some(n => /\p{L}/u.test(n)) && preferEffective
    ? dedupedRaw.filter(n => /\p{L}/u.test(n))
    : dedupedRaw;
  const base = rawNames.map(name => withQueryYear(name, year));
  const midNumberFallbacks = rawNames
    .map(name => stripMidPartNumber(name))
    .filter(Boolean)
    .map(name => withQueryYear(name, year));
  const franchiseBases = collectionBaseTitles(releaseName);
  const prefixedFallbacks = [];
  if (franchiseBases.length) {
    const cyr = /\p{Script=Cyrillic}/u;
    const lat = /\p{Script=Latin}/u;
    for (const name of rawNames) {
      const lower = name.toLowerCase();
      for (const prefix of franchiseBases) {
        if (lower.includes(prefix.toLowerCase())) continue;
        // Match script: Cyrillic franchise prefix with Cyrillic subtitle, Latin with Latin.
        if (cyr.test(name) && !cyr.test(prefix)) continue;
        if (!cyr.test(name) && lat.test(name) && !lat.test(prefix)) continue;
        const prefixed = `${prefix}: ${name}`;
        if (!collectionMemberTitles(prefixed)) prefixedFallbacks.push(withQueryYear(prefixed, year));
      }
    }
  }
  const decimalFallbacks = year ? [
    ...rawNames.map(name => decimalVersionFallback(name)),
    rawDecimalFallback(query, year, parsed.partNumber !== null)
  ].filter(Boolean).map(name => withQueryYear(name, year)) : [];
  return [...new Set([...base, ...midNumberFallbacks, ...prefixedFallbacks, ...decimalFallbacks])];
}

function lookupKey(query, type, part, collectionMagnetId = null) {
  const scope = collectionMagnetId ? `col:${collectionMagnetId}\0` : "";
  const prefix = part ? "part\0" : type ? type + "\0" : "";
  return scope + prefix + query.trim().slice(0, 160).toLowerCase();
}

function savePosterLookup(cache, key, entry) {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > 3000) cache.delete(cache.keys().next().value);
  savePosterDiskCache();
}

function samePosterMeta(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.title === b.title && a.title_ru === b.title_ru && a.original === b.original
    && a.year === b.year && a.poster === b.poster;
}

function reconcileCollectionCache(key, entry, { saveMatch = true } = {}) {
  if (entry?.provisional) return;
  let changed = false;
  for (const [resultKey, saved] of collectionResultCache) {
    let keys;
    try { keys = JSON.parse(resultKey); } catch { continue; }
    if (!Array.isArray(keys)) continue;
    const idx = keys.indexOf(key);
    if (idx === -1) continue;
    const matchedIdx = keys.indexOf(saved.matchedKey);
    if (entry.ref) {
      if (matchedIdx === -1 || idx < matchedIdx || (saveMatch && idx === matchedIdx && entry.at >= saved.at && !samePosterMeta(saved.body, entry.body))) {
        if (saveMatch) collectionResultCache.set(resultKey, { ...entry, matchedKey: key });
        else collectionResultCache.delete(resultKey);
        changed = true;
      }
    } else if (saveMatch && idx === matchedIdx && entry.at >= saved.at) {
      collectionResultCache.delete(resultKey);
      changed = true;
    }
  }
  if (changed) {
    savePosterDiskCache();
    require("./library").libraryChanged({ metadataOnly: true });
  }
}

function collectionResultKey(queries, collectionMagnetId = null) {
  return JSON.stringify(queries.map(name => lookupKey(name, "movie", true, collectionMagnetId)));
}

function cachedPoster(queries, type = null, { collectionMagnetId = null } = {}) {
  const now = Date.now();
  const list = Array.isArray(queries) ? queries : [queries];
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const keys = [];
    if (collectionMagnetId) {
      const scopedType = type || "movie";
      keys.push(lookupKey(raw, scopedType, false, collectionMagnetId));
      if (!type) keys.push(lookupKey(raw, null, false, collectionMagnetId));
    }
    const typedKey = lookupKey(raw, type, false);
    keys.push(typedKey);
    if (type) keys.push(lookupKey(raw, null, false));
    else if (collectionMagnetId) keys.push(lookupKey(raw, "movie", false));
    for (const key of keys) {
      const entry = posterLookupCache.get(key);
      if (!isValidLookupEntry(entry, { now, key, allowProvisional: false })) continue;
      if (collectionMagnetId && !key.startsWith("col:") && entry.contextDependent) continue;
      const entryType = entry?.ref?.media_type || entry?.body?.type;
      if (type && entryType && entryType !== type) continue;
      if (entry.ref || entry.body.poster) return entry.body;
    }
  }
  return null;
}

function cachedCollectionPart(query, parsed, extraQueries = [], context = {}) {
  const collectionMagnetId = context.collectionMagnetId || null;
  const partQueries = collectionQueries(query, parsed, context);
  const extras = (extraQueries || []).filter(Boolean);
  if (!extras.length) return cachedCollectionQueries(partQueries, undefined, { collectionMagnetId })?.body ?? null;
  const combined = [...new Set([...extras, ...partQueries])];
  return cachedCollectionQueries(combined, undefined, { collectionMagnetId })?.body
    ?? cachedCollectionQueries(collectionQueries(extras[0]), undefined, { collectionMagnetId })?.body
    ?? cachedCollectionQueries(partQueries, undefined, { collectionMagnetId })?.body
    ?? null;
}

// ---- Обложка сборника (/api/poster?scope=collection&magnetId=…) ----

const COLLECTION_RELEASE_TECH = /(?<![\p{L}\p{N}])(?:\d{3,5}\s*[x×]\s*\d{3,5}|\d{3,4}[pi]|[248]k|(?:\d{1,3}[.,]\d{1,3}|\d+)\s*(?:[km]bps|fps)|web[ ._-]?(?:dl(?:rip)?|rip)|blu[ ._-]?ray|uhd|dvd(?:rip)?|hd(?:tv(?:rip)?|rip)|camrip|bd(?:rip|remux)|remux|[hx][ ._-]?26[45]|hevc|avc|av1|xvid|hdr(?:10\+?)?|dovi|dv|dolby[ ._-]+vision|dts(?:[ ._-]?hd)?|truehd|atmos|ddp?(?:[ ._-]?[257](?:\.1|[ ._-]1)?)?|aac|ac3|flac|\d+[ ._-]?bit|dub|mvo|dvo|lvo|avo|lostfilm|hdrezka|subs?|proper|repack|amzn|nf|dsnp|hmax|yts|rarbg)(?![\p{L}\p{N}])/giu;
const COLLECTION_WORD_TAIL = /(?<![\p{L}\p{N}])(?:коллекци[яи]|сборник|антологи[яи]|(?:кино)?(?:трилоги[яи]|дилоги[яи]|тетралоги[яи]|квадр[ио]логи[яи]|пенталоги[яи]|гексалоги[яи])|collection|box[- ]?set|anthology|trilogy|duology|dilogy|tetralogy|quadrilogy|\d{1,2}\s*[-–—]?\s*(?:в|in)\s*1|все\s+части|все\s+фильмы|\d{1,2}\s+фильм(?:а|ов)?)(?![\p{L}\p{N}])/giu;
const YEAR_RANGE_RE = /[\[(]\s*(?:19|20)\d{2}\s*[–—-]\s*(?:19|20)\d{2}\s*[\])]|(?<![\p{L}\p{N}])(?:19|20)\d{2}\s*[–—-]\s*(?:19|20)\d{2}(?![\p{L}\p{N}])/gu;
const SINGLE_YEAR_TAIL_RE = /[\[(]\s*(?:19|20)\d{2}\s*[\])]|\s+(?:19|20)\d{2}(?:\s*г\.?)?$/iu;

function collectionRevision(magnet, ai, videos) {
  const accepted = ai?.status === "accepted" ? ai : null;
  const meta = magnet?.meta || null;
  const paths = (Array.isArray(videos) ? videos : []).map(f => String(f?.path || "")).filter(Boolean).sort();
  const payload = JSON.stringify([
    String(magnet?.name || ""),
    accepted ? [accepted.base || "", accepted.original || "", accepted.year || null, accepted.kind || "", accepted.at || 0] : null,
    meta ? [meta.title || "", meta.original || "", meta.kind || ""] : null,
    paths
  ]);
  return crypto.createHash("sha1").update(payload).digest("hex").slice(0, 16);
}

function collectionCoverCacheKey({ magnetId, revision, lang = "ru-RU" }) {
  return `cc:${magnetId}:${revision}:${lang}:v${POSTER_MATCHER_VERSION}`;
}

function normalizeCollectionTitle(value) {
  return normalizeSearchTitle(value);
}

function stripCollectionSuffix(value) {
  return normalizeCollectionTitle(
    String(value || "").replace(/(?<![\p{L}\p{N}])(?:collection|коллекция|сборник)(?![\p{L}\p{N}])/giu, " ")
  );
}

function collectionCoverSearchVariants({ magnet, ai, rawQuery } = {}) {
  const accepted = ai?.status === "accepted" ? ai : null;
  const sources = [
    accepted?.original,
    accepted?.base,
    magnet?.meta?.original,
    magnet?.meta?.title,
    rawQuery,
    magnet?.name
  ].filter(v => typeof v === "string" && v.trim());

  const out = [];
  const seen = new Set();
  const push = v => {
    const clean = String(v || "").replace(/\s+/g, " ").replace(/^[\s:;,|/–—-]+|[\s:;,|/–—-]+$/g, "").trim();
    const key = normalizeCollectionTitle(clean);
    if (!key || !/\p{L}/u.test(clean) || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };

  for (const raw of sources) {
    const noExt = raw.normalize("NFKC").replace(/\.(?:mkv|mp4|avi|mov|m4v|webm|ts|m2ts|iso)$/i, "");
    const halves = noExt.split(/\s+\/\s+/);
    for (const half of halves) {
      let s = half.replace(/^(?:\[[^\]]*\]\s*)+/, "");
      s = s.replace(YEAR_RANGE_RE, " ");
      s = s.replace(/[._]+/g, " ");
      s = s.replace(COLLECTION_RELEASE_TECH, " ");
      s = s.replace(SINGLE_YEAR_TAIL_RE, " ");
      s = s.replace(/\[\s*\]|\(\s*\)|[[\]()]/g, " ");
      s = s.replace(/\s+/g, " ").replace(/^[\s:;,|/–—-]+|[\s:;,|/–—-]+$/g, "").trim();
      if (!s) continue;
      // Preserve subseries name and phase number; also try without generic collection/trilogy word.
      const withoutWord = s.replace(COLLECTION_WORD_TAIL, " ")
        .replace(/\s+/g, " ").replace(/^[\s:;,|/–—-]+|[\s:;,|/–—-]+$/g, "").trim();
      if (withoutWord && withoutWord !== s) {
        push(withoutWord);
        push(s);
      } else {
        push(s);
      }
    }
  }
  return out.slice(0, 3);
}

function cachedCollectionCover({ magnetId, revision, lang = "ru-RU" } = {}) {
  if (!magnetId || !revision) return null;
  const key = collectionCoverCacheKey({ magnetId, revision, lang });
  const entry = collectionCoverCache.get(key);
  if (!isValidCollectionCoverEntry(entry)) return null;
  return entry.body?.poster ? entry.body : null;
}

function parseRetryAfterMs(headerValue) {
  if (headerValue == null) return COLLECTION_DEFAULT_RETRY_MS;
  const str = String(headerValue).trim();
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    return Math.min(COLLECTION_MAX_RETRY_MS, Math.max(1000, Math.round(Number(str) * 1000)));
  }
  const dateMs = Date.parse(str);
  if (Number.isFinite(dateMs)) {
    return Math.min(COLLECTION_MAX_RETRY_MS, Math.max(1000, dateMs - Date.now()));
  }
  return COLLECTION_DEFAULT_RETRY_MS;
}

function withCollectionTmdbSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      collectionTmdbActive++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        collectionTmdbActive--;
        const next = collectionTmdbQueue.shift();
        if (next) next();
      });
    };
    if (collectionTmdbActive < COLLECTION_TMDB_CONCURRENCY) run();
    else collectionTmdbQueue.push(run);
  });
}

async function budgetedTmdbGet(budget, url, params) {
  if (budget.used >= budget.limit) {
    budget.exhausted = true;
    return { ok: false, skipped: true, status: 0 };
  }
  budget.used++;
  try {
    const res = await withCollectionTmdbSlot(() => axios.get(url, { params, timeout: 5000 }));
    return { ok: true, data: res?.data, status: res?.status || 200 };
  } catch (err) {
    const status = Number(err?.response?.status) || 0;
    if (status === 429) {
      budget.transientError = true;
      budget.retryAfterMs = Math.max(budget.retryAfterMs, parseRetryAfterMs(err?.response?.headers?.["retry-after"]));
      return { ok: false, status: 429 };
    }
    if (status === 404) {
      return { ok: false, status: 404 };
    }
    budget.transientError = true;
    budget.retryAfterMs = Math.max(budget.retryAfterMs, COLLECTION_DEFAULT_RETRY_MS);
    return { ok: false, status };
  }
}

function collectionCoverBody({ data = null, collectionId = null, provisional = false } = {}) {
  const posterFile = data?.poster_path ? String(data.poster_path).replace(/^\//, "") : "";
  const backdropFile = data?.backdrop_path ? String(data.backdrop_path).replace(/^\//, "") : "";
  const hasPoster = IMG_FILE.test(posterFile);
  const body = {
    poster: hasPoster ? `/api/poster/img/w500/${posterFile}` : null,
    poster_url: hasPoster ? `https://image.tmdb.org/t/p/w500/${posterFile}` : null,
    backdrop: IMG_FILE.test(backdropFile) ? `/api/poster/img/w1280/${backdropFile}` : null,
    title: data?.name || null,
    title_ru: data?.name || null,
    overview: typeof data?.overview === "string" && data.overview.trim() ? data.overview.trim().slice(0, 600) : null,
    type: "collection",
    scope: "collection",
    tmdb_collection_id: Number.isInteger(collectionId) && collectionId > 0 ? collectionId : null,
    tid: null
  };
  if (provisional) {
    body.lookupUnavailable = true;
    body.provisional = true;
  } else {
    body.matcher_version = POSTER_MATCHER_VERSION;
  }
  return body;
}

function saveCollectionCoverResult(key, body, { revision, lang }) {
  collectionCoverCache.delete(key);
  collectionCoverCache.set(key, { at: Date.now(), body, matcherVersion: POSTER_MATCHER_VERSION, lang, revision });
  if (collectionCoverCache.size > 1000) collectionCoverCache.delete(collectionCoverCache.keys().next().value);
  savePosterDiskCache();
}

async function fetchTmdbCollectionDetails(collectionId, lang, budget) {
  const id = Number(collectionId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, data: null };
  const cacheKey = `${id}\0${lang}`;
  const hit = tmdbCollectionCache.get(cacheKey);
  if (hit && Date.now() - Number(hit.at || 0) < POSTER_HIT_TTL_MS && hit.data) {
    return { ok: true, data: hit.data };
  }
  const res = await budgetedTmdbGet(budget, `https://api.themoviedb.org/3/collection/${id}`, {
    api_key: config.TMDB_API_KEY, language: lang
  });
  if (!res.ok || Number(res.data?.id) !== id) {
    return { ok: false, data: null, skipped: res.skipped, status: res.status };
  }
  const partIds = (Array.isArray(res.data.parts) ? res.data.parts : [])
    .map(p => Number(p?.id))
    .filter(n => Number.isInteger(n) && n > 0);
  const data = {
    id,
    name: typeof res.data.name === "string" ? res.data.name.trim() : "",
    poster_path: res.data.poster_path || null,
    backdrop_path: res.data.backdrop_path || null,
    overview: typeof res.data.overview === "string" ? res.data.overview : "",
    partIds
  };
  tmdbCollectionCache.delete(cacheKey);
  tmdbCollectionCache.set(cacheKey, { at: Date.now(), data });
  if (tmdbCollectionCache.size > 500) tmdbCollectionCache.delete(tmdbCollectionCache.keys().next().value);
  savePosterDiskCache();
  return { ok: true, data };
}

function collectConfirmedMovieIds(magnet, videos) {
  const entries = [];
  const seenIds = new Set();
  for (let i = 0; i < videos.length; i++) {
    const file = videos[i];
    const queries = collectionQueries(file.path, undefined, { releaseName: magnet.name, filePath: file.path });
    const cached = cachedCollectionQueries(queries, undefined, { collectionMagnetId: magnet.id });
    const id = cached?.ref?.media_type === "movie" ? Number(cached.ref.id) : 0;
    if (Number.isInteger(id) && id > 0 && !seenIds.has(id)) {
      seenIds.add(id);
      entries.push({ id, index: i, path: file.path });
    }
  }
  return entries;
}

function spreadSamples(items, maxCount) {
  if (items.length <= maxCount) return items.slice();
  if (maxCount <= 0) return [];
  if (maxCount === 1) return [items[0]];
  const out = [];
  const used = new Set();
  // Pick start, end, then evenly distributed interior points.
  const pushIdx = idx => {
    if (idx < 0 || idx >= items.length || used.has(idx)) return;
    used.add(idx);
    out.push(items[idx]);
  };
  pushIdx(0);
  pushIdx(items.length - 1);
  const steps = maxCount - out.length;
  for (let i = 1; i <= steps; i++) {
    pushIdx(Math.round((items.length - 1) * i / (steps + 1)));
  }
  for (let i = 0; i < items.length && out.length < maxCount; i++) pushIdx(i);
  return out;
}

function isExactCollectionNameMatch(candidateName, variant) {
  const candNorm = normalizeCollectionTitle(candidateName);
  const varNorm = normalizeCollectionTitle(variant);
  if (!candNorm || !varNorm) return false;
  if (candNorm === varNorm) return true;
  const candBase = stripCollectionSuffix(candidateName);
  const varBase = stripCollectionSuffix(variant);
  if (!candBase || !varBase) return false;
  return candBase === varBase;
}

async function fetchMovieCollectionIdBudgeted(movieId, budget) {
  const id = Number(movieId);
  if (!Number.isInteger(id) || id <= 0) return { ok: true, collectionId: null };
  const hit = movieCollectionCache.get(id);
  if (hit && Date.now() - Number(hit.at || 0) < POSTER_HIT_TTL_MS) {
    return { ok: true, collectionId: hit.collectionId };
  }
  const res = await budgetedTmdbGet(budget, `https://api.themoviedb.org/3/movie/${id}`, {
    api_key: config.TMDB_API_KEY
  });
  if (!res.ok || Number(res.data?.id) !== id) {
    return { ok: false, collectionId: undefined, skipped: res.skipped, status: res.status };
  }
  const cid = Number(res.data?.belongs_to_collection?.id) || null;
  rememberMovieCollection(id, cid);
  return { ok: true, collectionId: cid };
}

async function searchCollectionCover(rawQuery, { magnetId, lang = "ru-RU" } = {}) {
  const validId = typeof magnetId === "string" || typeof magnetId === "number" ? String(magnetId).trim() : "";
  if (!/^\d{1,20}$/.test(validId)) {
    throw Object.assign(new Error("Не указан корректный magnetId сборника."), { status: 400 });
  }
  const magnet = require("./library").watchMagnet(validId);
  if (!magnet) {
    throw Object.assign(new Error("Раздача не найдена."), { status: 400 });
  }
  const aiResult = require("./aititle").resultFor(magnet.id, { link: false });
  const ai = aiResult?.status === "accepted" ? aiResult : null;
  if (!collectionOf(magnet, ai)) {
    throw Object.assign(new Error("Раздача не является распознанным сборником."), { status: 400 });
  }
  if (!config.TMDB_API_KEY) {
    throw Object.assign(new Error("На сервере не задан TMDB_API_KEY."), { status: 503 });
  }

  const videos = collectionVideos(magnet, ai);
  const revision = collectionRevision(magnet, ai, videos);
  const cacheKey = collectionCoverCacheKey({ magnetId: magnet.id, revision, lang });
  const cached = collectionCoverCache.get(cacheKey);
  if (isValidCollectionCoverEntry(cached)) return cached.body;

  const retryUntil = collectionCoverRetryAfter.get(cacheKey) || 0;
  if (Date.now() < retryUntil) {
    return collectionCoverBody({ provisional: true });
  }

  if (collectionCoverInflight.has(cacheKey)) return collectionCoverInflight.get(cacheKey);

  const job = (async () => {
    const budget = { used: 0, limit: COLLECTION_TMDB_BUDGET, exhausted: false, retryAfterMs: 0, transientError: false };
    const confirmedAll = collectConfirmedMovieIds(magnet, videos);
    const confirmedSample = spreadSamples(confirmedAll, 4);
    const variants = collectionCoverSearchVariants({ magnet, ai, rawQuery });

    // Pre-check cached belongs_to_collection for all confirmed films (0 TMDB requests).
    const cachedCids = new Map(); // collectionId -> Set(movieId)
    let hasCachedNullCid = false;
    for (const entry of confirmedAll) {
      const hit = movieCollectionCache.get(entry.id);
      if (hit && Date.now() - Number(hit.at || 0) < POSTER_HIT_TTL_MS) {
        if (hit.collectionId) {
          if (!cachedCids.has(hit.collectionId)) cachedCids.set(hit.collectionId, new Set());
          cachedCids.get(hit.collectionId).add(entry.id);
        } else {
          hasCachedNullCid = true;
        }
      }
    }

    const finalize = (body) => {
      if (body.provisional || body.lookupUnavailable) {
        const delay = budget.retryAfterMs || COLLECTION_DEFAULT_RETRY_MS;
        collectionCoverRetryAfter.set(cacheKey, Date.now() + delay);
        return body;
      }
      collectionCoverRetryAfter.delete(cacheKey);
      saveCollectionCoverResult(cacheKey, body, { revision, lang });
      return body;
    };

    // Branch 1: /3/search/collection (max 2 title variants to preserve budget for details/verification).
    const titleVariants = variants.slice(0, 2);
    let titleContradicted = false;
    for (const variant of titleVariants) {
      const res = await budgetedTmdbGet(budget, "https://api.themoviedb.org/3/search/collection", {
        api_key: config.TMDB_API_KEY, query: variant, include_adult: false, language: lang
      });
      if (!res.ok) continue;
      const results = Array.isArray(res.data?.results) ? res.data.results : [];
      const exact = results.filter(item => Number(item?.id) > 0 && isExactCollectionNameMatch(item.name, variant));
      if (exact.length === 1) {
        const cid = Number(exact[0].id);
        const det = await fetchTmdbCollectionDetails(cid, lang, budget);
        if (!det.ok) {
          if (budget.transientError || budget.exhausted) return finalize(collectionCoverBody({ provisional: true }));
          continue;
        }
        if (confirmedAll.length > 0) {
          const partSet = new Set(det.data.partIds);
          const allInParts = confirmedSample.every(s => partSet.has(s.id));
          if (!allInParts) {
            titleContradicted = true;
            continue;
          }
        }
        return finalize(collectionCoverBody({ data: det.data, collectionId: cid }));
      }
      if (exact.length > 1) {
        if (confirmedAll.length === 0) {
          // Ambiguous title with no confirmed composition to verify against.
          return finalize(collectionCoverBody({}));
        }
        const candidates = exact.slice(0, 4);
        const matched = [];
        let incomplete = false;
        for (const cand of candidates) {
          const det = await fetchTmdbCollectionDetails(Number(cand.id), lang, budget);
          if (!det.ok) { incomplete = true; continue; }
          const partSet = new Set(det.data.partIds);
          const hits = confirmedSample.filter(s => partSet.has(s.id)).length;
          if (hits > 0 && hits === confirmedSample.length) matched.push(det.data);
          else if (hits > 0) titleContradicted = true;
        }
        if (matched.length === 1 && !incomplete) {
          return finalize(collectionCoverBody({ data: matched[0], collectionId: matched[0].id }));
        }
        if (incomplete || budget.transientError || budget.exhausted) {
          return finalize(collectionCoverBody({ provisional: true }));
        }
        return finalize(collectionCoverBody({}));
      }
    }

    // Branch 2: Composition fallback via movieCollectionCache and belongs_to_collection.
    if (cachedCids.size > 1 || (cachedCids.size >= 1 && hasCachedNullCid)) {
      return finalize(collectionCoverBody({}));
    }

    if (confirmedSample.length >= 2) {
      const checkedCids = new Map(); // collectionId -> Set(movieId)
      let sawNull = hasCachedNullCid;
      let incomplete = false;
      for (const sample of confirmedSample) {
        // Reserve 1 request for /3/collection/{id} when we don't have details cached yet.
        const isCached = movieCollectionCache.has(sample.id) && Date.now() - Number(movieCollectionCache.get(sample.id).at || 0) < POSTER_HIT_TTL_MS;
        if (!isCached && budget.used >= budget.limit - 1) {
          incomplete = true;
          continue;
        }
        const res = await fetchMovieCollectionIdBudgeted(sample.id, budget);
        if (!res.ok) { incomplete = true; continue; }
        if (res.collectionId) {
          if (!checkedCids.has(res.collectionId)) checkedCids.set(res.collectionId, new Set());
          checkedCids.get(res.collectionId).add(sample.id);
        } else {
          sawNull = true;
        }
      }
      // Merge any cached ids from other positions for contradiction check.
      for (const [cid, ids] of cachedCids) {
        if (!checkedCids.has(cid)) checkedCids.set(cid, new Set());
        for (const id of ids) checkedCids.get(cid).add(id);
      }
      if (checkedCids.size > 1 || (checkedCids.size >= 1 && sawNull)) {
        // Competing collections or mixed compilation.
        return finalize(collectionCoverBody({}));
      }
      if (checkedCids.size === 1) {
        const [[cid, idSet]] = [...checkedCids.entries()];
        if (idSet.size >= 2) {
          const det = await fetchTmdbCollectionDetails(cid, lang, budget);
          if (!det.ok) {
            return finalize(collectionCoverBody({ provisional: true }));
          }
          const partSet = new Set(det.data.partIds);
          if ([...idSet].every(id => partSet.has(id))) {
            return finalize(collectionCoverBody({ data: det.data, collectionId: cid }));
          }
          return finalize(collectionCoverBody({}));
        }
      }
      if (incomplete || budget.transientError || budget.exhausted) {
        return finalize(collectionCoverBody({ provisional: true }));
      }
    }

    if (budget.transientError && !titleContradicted) {
      return finalize(collectionCoverBody({ provisional: true }));
    }
    return finalize(collectionCoverBody({}));
  })().finally(() => collectionCoverInflight.delete(cacheKey));

  collectionCoverInflight.set(cacheKey, job);
  return job;
}

function cachedCollectionQueries(queries, resultKey, { collectionMagnetId = null, strictScope = false } = {}) {
  const effectiveResultKey = resultKey || collectionResultKey(queries, collectionMagnetId);
  const now = Date.now();
  const readFrom = (scopeId, rKey) => {
    const saved = collectionResultCache.get(rKey);
    let confirmed = saved?.ref && saved.matchedKey && isValidLookupEntry(saved, { now, key: saved.matchedKey, allowProvisional: false })
      && (!scopeId || saved.matchedKey.startsWith(`col:${scopeId}\0`) || !saved.contextDependent)
      ? saved
      : null;
    if (confirmed) {
      const current = posterLookupCache.get(confirmed.matchedKey);
      if (current && !current.ref && isValidLookupEntry(current, { now, key: confirmed.matchedKey, allowProvisional: false }) && current.at >= confirmed.at) {
        confirmed = null;
      }
    }
    for (const name of queries) {
      const key = lookupKey(name, "movie", true, scopeId);
      const lookup = posterLookupCache.get(key);
      const fresh = isValidLookupEntry(lookup, { now, key, allowProvisional: false });
      // Banner and details caches can be refreshed without revalidating the search match.
      if (fresh && lookup.ref) return { key, body: lookup.body, ref: lookup.ref };
      if (confirmed?.matchedKey === key) return { key, body: confirmed.body, ref: confirmed.ref };
      // Without a confirmed result for these ordered queries, require a fresh miss before proceeding.
      if (!confirmed && !fresh) return null;
    }
    return null;
  };
  const scoped = readFrom(collectionMagnetId, effectiveResultKey);
  if (scoped || !collectionMagnetId || strictScope) return scoped;
  // Unscoped entries are only eligible as fallback when they did not depend on another collection's context.
  const unscoped = readFrom(null, collectionResultKey(queries, null));
  if (!unscoped) return null;
  const entry = posterLookupCache.get(unscoped.key);
  if (entry?.contextDependent) return null;
  return unscoped;
}

function collectionDetailsKey(key, hero, tid) {
  return key + "\0" + tid + (hero ? "" : "\0details");
}

function collectionPosterBody(body, details) {
  return { ...details, title: body.title, title_ru: body.title_ru, original: body.original };
}

// Older clients can cache any response that includes artwork or a TMDB ID.
function provisionalPoster() {
  return { ...posterBody(null), tid: null, lookupUnavailable: true, provisional: true };
}

async function searchCollectionPart(query, { hero, magnetId }) {
  const partContext = magnetId ? posterIdentity(query, { magnetId }) : null;
  let collectionMagnetId = magnetId || null;
  if (collectionMagnetId && partContext?.filePath) {
    const ai = require("./aititle").resultFor(collectionMagnetId, { link: false });
    if (ai?.status === "accepted" && !ai.filmsPending && Array.isArray(ai.films)
      && ai.films.some(film => film?.path === partContext.filePath)) {
      collectionMagnetId = null;
    }
  }
  const queries = collectionQueries(query, undefined, {
    releaseName: partContext?.releaseName || null,
    filePath: partContext?.filePath || null
  });
  const resultKey = collectionResultKey(queries, collectionMagnetId);
  const previous = cachedCollectionQueries(queries, resultKey, { collectionMagnetId })?.body;
  for (const name of queries) {
    let base;
    try {
      base = await searchBase(name, "movie", true, {
        collectionMagnetId,
        excludePath: partContext?.filePath || null,
        releaseName: partContext?.releaseName || null
      });
    } catch (error) {
      if (!(error.status >= 500)) throw error;
      // Recheck freshness and query priority after the upstream request fails.
      const cached = cachedCollectionQueries(queries, resultKey, { collectionMagnetId });
      if (!cached) throw error;
      const tid = `tmdb:${cached.ref.media_type}:${cached.ref.id}`;
      const details = heroCache.get(collectionDetailsKey(cached.key, hero, tid));
      if (details && Date.now() - details.at < POSTER_HIT_TTL_MS
        && hasFilmDetails(details.body) && details.body.poster === cached.body.poster) {
        return { ...collectionPosterBody(cached.body, details.body), tid, lookupUnavailable: true };
      }
      return { ...cached.body, tid, lookupUnavailable: true };
    }
    if (base.provisional) return provisionalPoster();
    if (!base.ref) continue;
    const match = posterLookupCache.get(base.ck);
    if (queries.length > 1 && !base.contextDependent) {
      const confirmed = collectionResultCache.get(resultKey);
      if (match?.body === base.body) {
        // A newly confirmed preferred match supersedes any previous fallback.
        if (confirmed?.body !== base.body) {
          savePosterLookup(collectionResultCache, resultKey, { ...match, matchedKey: base.ck });
        }
      } else if (confirmed && confirmed.matchedKey !== base.ck) {
        collectionResultCache.delete(resultKey);
        savePosterDiskCache();
      }
      if (collectionMagnetId) {
        const unscopedResultKey = collectionResultKey(queries, null);
        const unscopedKey = lookupKey(name, "movie", true, null);
        const unscopedMatch = posterLookupCache.get(unscopedKey);
        if (unscopedMatch && !unscopedMatch.contextDependent && unscopedMatch.body === base.body) {
          const unscopedConfirmed = collectionResultCache.get(unscopedResultKey);
          if (unscopedConfirmed?.body !== base.body) {
            savePosterLookup(collectionResultCache, unscopedResultKey, { ...unscopedMatch, matchedKey: unscopedKey });
          }
        }
      }
    } else if (queries.length > 1) {
      const confirmed = collectionResultCache.get(resultKey);
      if (match?.body === base.body && confirmed?.body !== base.body) {
        savePosterLookup(collectionResultCache, resultKey, { ...match, matchedKey: base.ck });
      }
    }
    const tid = `tmdb:${base.ref.media_type}:${base.ref.id}`;
    const details = await cachedHero(collectionDetailsKey(base.ck, hero, tid), async () => {
      const body = { ...base.body };
      await addBannerExtras(body, base.ref, query, hero);
      return body;
    });
    const body = { ...collectionPosterBody(base.body, details), tid };
    const matchedYear = Number(base.body.year);
    if (partContext?.rawKey && base.ref.media_type === "movie"
      && (!partContext.expectedYear || !matchedYear || Math.abs(matchedYear - partContext.expectedYear) <= 1)) {
      const { scopedCollectionPartKey } = require("./watch-titles");
      const rawKey = base.contextDependent
        ? scopedCollectionPartKey(collectionMagnetId, partContext.rawKey)
        : partContext.rawKey;
      upsertTitleFromTmdb(partContext.fileName || query, null, body, base.ref, { rawKey });
    }
    const cached = cachedCollectionQueries(queries, resultKey, { collectionMagnetId })?.body;
    if (cached !== previous) require("./library").libraryChanged({ metadataOnly: true });
    return base.translationPending
      ? { ...body, lookupUnavailable: true }
      : { ...body, matcher_version: POSTER_MATCHER_VERSION };
  }
  if (collectionResultCache.delete(resultKey)) savePosterDiskCache();
  if (previous) require("./library").libraryChanged({ metadataOnly: true });
  return { ...posterBody(null), matcher_version: POSTER_MATCHER_VERSION };
}

function hasFilmDetails(body) {
  return body.details_version === FILM_DETAILS_VERSION
    && ["cast", "directors", "country"].every(field => typeof body[field] === "string");
}

async function cachedHero(key, load) {
  const hit = heroCache.get(key);
  if (hit && Date.now() - hit.at < (hasFilmDetails(hit.body) ? POSTER_HIT_TTL_MS : 60000)) {
    heroCache.delete(key);
    heroCache.set(key, hit);
    return hit.body;
  }
  if (heroInflight.has(key)) return heroInflight.get(key);
  const job = (async () => {
    const body = await load();
    const changed = !samePosterMeta(hit?.body, body);
    heroCache.delete(key);
    heroCache.set(key, { at: Date.now(), body });
    if (heroCache.size > 300) heroCache.delete(heroCache.keys().next().value);
    savePosterDiskCache();
    if (key.startsWith("part\0") && body.title && changed) require("./library").libraryChanged({ metadataOnly: true });
    return body;
  })().finally(() => heroInflight.delete(key));
  heroInflight.set(key, job);
  return job;
}

function fetchPosterTranslations({ media_type, id }) {
  return axios.get("https://api.themoviedb.org/3/" + media_type + "/" + id + "/translations", {
    params: { api_key: config.TMDB_API_KEY }, timeout: 5000
  }).then(response => response.data).catch(() => null);
}

function rememberMovieCollection(movieId, collectionId) {
  const id = Number(movieId);
  if (!Number.isInteger(id) || id <= 0) return;
  const cid = Number(collectionId);
  movieCollectionCache.set(id, { at: Date.now(), collectionId: Number.isInteger(cid) && cid > 0 ? cid : null });
  if (movieCollectionCache.size > 3000) movieCollectionCache.delete(movieCollectionCache.keys().next().value);
}

async function fetchMovieCollectionId(movieId) {
  const id = Number(movieId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const hit = movieCollectionCache.get(id);
  if (hit && Date.now() - hit.at < POSTER_HIT_TTL_MS) return hit.collectionId;
  if (!config.TMDB_API_KEY) return undefined;
  const data = await axios.get(`https://api.themoviedb.org/3/movie/${id}`, {
    params: { api_key: config.TMDB_API_KEY }, timeout: 5000
  }).then(r => r.data).catch(() => null);
  if (!data || Number(data.id) !== id) return undefined;
  const cid = Number(data.belongs_to_collection?.id) || null;
  rememberMovieCollection(id, cid);
  return cid;
}

async function preferredCollectionIdFor(magnetId, excludePath = null) {
  if (!magnetId) return null;
  const magnet = require("./library").watchMagnet(magnetId);
  if (!magnet) return null;
  const ai = require("./aititle").resultFor(magnet.id, { link: false });
  const { collectionVideos } = require("./watch-titles");
  const videos = collectionVideos(magnet, ai?.status === "accepted" ? ai : null);
  if (videos.length < 2) return null;
  const siblingIds = [];
  const seen = new Set();
  for (const file of videos) {
    if (excludePath && file.path === excludePath) continue;
    const queries = collectionQueries(file.path, undefined, { releaseName: magnet.name, filePath: file.path });
    const cached = cachedCollectionQueries(queries, undefined, { collectionMagnetId: magnetId, strictScope: true });
    const id = cached?.ref?.media_type === "movie" ? Number(cached.ref.id) : 0;
    if (id > 0 && !seen.has(id)) {
      seen.add(id);
      siblingIds.push(id);
    }
    if (siblingIds.length >= 16) break;
  }
  if (!siblingIds.length) return null;
  const cids = await Promise.all(siblingIds.map(fetchMovieCollectionId));
  const counts = new Map();
  for (const cid of cids) {
    if (!Number.isInteger(cid) || cid <= 0) continue;
    counts.set(cid, (counts.get(cid) || 0) + 1);
  }
  if (!counts.size) return null;
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) return null;
  return ranked[0][0];
}

const DOCUMENTARY_HINT = /(?<![\p{L}\p{N}])(?:документальн\p{L}*|документалк\p{L}*|док\.?\s*фильм\p{L}*|documentar(?:y|ies)|docu-?film|docu-?series)(?![\p{L}\p{N}])/iu;

function preferFeatureOverObscureDoc(items, { query = "", rawQuery = "", year = null } = {}) {
  if (!year || items.length < 2) return { items, applied: false };
  if (DOCUMENTARY_HINT.test(rawQuery) || DOCUMENTARY_HINT.test(query)) return { items, applied: false };
  const hasGenres = x => Array.isArray(x?.genre_ids) && x.genre_ids.length > 0;
  const isDoc = x => hasGenres(x) && x.genre_ids.includes(99);
  const isKnownNonDoc = x => hasGenres(x) && !x.genre_ids.includes(99);
  const top = items[0];
  if (!isDoc(top) || !Number.isFinite(top.vote_count)) return { items, applied: false };
  const topVotes = Math.max(0, top.vote_count);
  const better = items.find(x =>
    isKnownNonDoc(x)
    && Number.isFinite(x.vote_count)
    && x.vote_count >= Math.max(50, topVotes * 10)
  );
  if (!better) return { items, applied: false };
  return { items: [better, ...items.filter(x => x !== better)], applied: true };
}

async function searchBase(rawQuery, type, part = false, { collectionMagnetId = null, excludePath = null, releaseName = null } = {}) {
  const query = typeof rawQuery === "string" ? rawQuery.trim().slice(0, 160) : "";
  if (!query) {
    const err = new Error("Не указано название.");
    err.status = 400;
    throw err;
  }
  if (!config.TMDB_API_KEY) {
    const err = new Error("На сервере не задан TMDB_API_KEY.");
    err.status = 503;
    throw err;
  }

  const ck = lookupKey(query, type, part, collectionMagnetId);
  const hit = posterLookupCache.get(ck);
  const freshHit = isValidLookupEntry(hit, { key: ck, allowProvisional: true });
  if (freshHit && !hit.translationPending && !hit.provisional) {
    posterLookupCache.delete(ck);
    posterLookupCache.set(ck, hit);
    return { ck, body: hit.body, ref: hit.ref, provisional: false, contextDependent: hit.contextDependent };
  }
  if (freshHit && hit.provisional) {
    const preferredCid = collectionMagnetId ? await preferredCollectionIdFor(collectionMagnetId, excludePath) : null;
    if (!preferredCid) {
      return { ck, body: hit.body, ref: hit.ref, provisional: true };
    }
  }
  if (searchInflight.has(ck)) return searchInflight.get(ck);

  const job = (async () => {
    if (freshHit && !hit.provisional) {
      // Retry the optional translation without extending the search match's lifetime.
      const translations = await fetchPosterTranslations(hit.ref);
      if (!translations) return { ck, ...hit, provisional: false };
      const titleRu = russianTitle(translations, { ...hit.ref, original_title: hit.body.original });
      const entry = {
        ...hit, body: { ...hit.body, title: titleRu || hit.body.title, title_ru: titleRu || null },
        matcherVersion: POSTER_MATCHER_VERSION,
        translationPending: false
      };
      savePosterLookup(posterLookupCache, ck, entry);
      if (part) reconcileCollectionCache(ck, entry);
      if (part && collectionMagnetId && !entry.contextDependent) {
        const unscopedKey = lookupKey(query, type, part, null);
        savePosterLookup(posterLookupCache, unscopedKey, entry);
        reconcileCollectionCache(unscopedKey, entry);
      }
      return { ck, ...entry, provisional: false };
    }

    // Название из библиотеки — имя раздачи: «Severance Season 1», «Show - S01-10», «Фильм TrueHD Atmos», «Erai-raws Show - 01 ~ 10».
    // Если по самому названию постера нет, пробуем очищенное и без дефисов.
    // «Dune (2021)» — название и год (так ищут по названию от ИИ, services/aititle.js): TMDB ищет год как часть
    // названия, поэтому ищем без него и берём результат того же года (±1: премьера на фестивале, сериал под Новый год).
    // Без совпадения по году в search/multi — search/movie и search/tv с годом (multi отдаёт первые 20 по популярности,
    // нужный фильм может не попасть). Фильм другого года не берётся (pickTmdb, «Айда»): лучше без постера, чем чужой.
    let failed = 0;
    const parsed = parseMediaName(query);
    const year = parsed.year;
    const title = (year || (parsed.ruTitle && parsed.enTitle)) ? parsed.queries[0] || query : query;
    const normalize = normalizeSearchTitle;
    const meaningfulTokens = value => value.split(/\s+/).filter(w => (/\d/.test(w) || w.length > 1) && !/^(?:и|в|на|с|к|о|по|от|из|the|a|an|of|and|in|to|part|часть|фильм)$/u.test(w));
    const PART_SUFFIX_TOKEN = /^(?:vol|volume|part|pt|chapter|ч|часть|том|cour|episode|ep|\d+|[ivx]{1,4})(?:\s|$)/iu;
    const FIRST_PART_SUFFIX = /^(?:(?:vol|volume|part|pt|chapter|ч|часть|том) )?(?:0?1|i|one|один|первая)$/iu;
    const matchesCollectionTitle = (candidate, name) => {
      if (!candidate || !name) return false;
      if (candidate === name) return true;
      if (!year) return false;
      if (name.length >= 5 && candidate.endsWith(" " + name) && /\p{L}/u.test(candidate.slice(0, -name.length - 1))) return true;
      if (name.length >= 4 && candidate.startsWith(name + " ")) {
        const tail = candidate.slice(name.length + 1).trim();
        if (FIRST_PART_SUFFIX.test(tail) || !PART_SUFFIX_TOKEN.test(tail)) return true;
      }
      const stripped = stripMidPartNumber(name);
      if (stripped && (candidate === stripped || (candidate.endsWith(" " + stripped) && /\p{L}/u.test(candidate.slice(0, -stripped.length - 1))))) return true;
      const nameTokens = meaningfulTokens(stripped || name);
      if (nameTokens.length >= 2) {
        const candTokens = meaningfulTokens(candidate);
        if (candTokens.length >= 2 && nameTokens.join(" ") === candTokens.join(" ")) return true;
      }
      return false;
    };
    const pickCandidates = (results, query, defaultType) => {
      if (!part) {
        const list = tmdbCandidates(results, { query, year, defaultType, needPoster: true });
        return year ? list.filter(x => yearOfTmdb(x) === year).length >= 2 ? list.filter(x => yearOfTmdb(x) === year) : list : list;
      }
      const name = normalize(query);
      const candidates = tmdbCandidates(results, { query, year, defaultType });
      const filterTitle = group => {
        const exact = group.filter(match => [match.title, match.original_title].some(value => normalize(value) === name));
        if (exact.length) return exact;
        return group.filter(match => [match.title, match.original_title].some(value => matchesCollectionTitle(normalize(value), name)));
      };
      const direct = year
        ? filterTitle(candidates.filter(match => yearOfTmdb(match) === year))
        : filterTitle(candidates);
      if (direct.length) return direct;
      if (year) {
        const near = filterTitle(candidates.filter(match => yearOfTmdb(match) !== year));
        if (near.length) return near;
      }
      if (year && /\p{Script=Latin}/u.test(query) && !/\p{Script=Cyrillic}/u.test(query)) {
        return candidates.filter(match => yearOfTmdb(match) === year
          && match.original_language && match.original_language !== "en"
          && match.original_title && !/\p{Script=Latin}/u.test(match.original_title));
      }
      return [];
    };
    let preferredCidPromise = null;
    const resolveAmbiguous = async (list, variantQuery = title) => {
      if (list.length === 0) return { match: null, provisional: false, ambiguous: false, contextDependent: false };
      if (list.length === 1) return { match: list[0], provisional: false, ambiguous: false, contextDependent: false };
      const topYear = year ? yearOfTmdb(list[0]) : 0;
      const sameTier = topYear ? list.filter(x => yearOfTmdb(x) === topYear) : list;
      if (sameTier.length === 1) return { match: sameTier[0], provisional: false, ambiguous: false, contextDependent: false };
      if (collectionMagnetId && sameTier.length >= 2) {
        if (!preferredCidPromise) preferredCidPromise = preferredCollectionIdFor(collectionMagnetId, excludePath);
        const preferredCid = await preferredCidPromise;
        if (preferredCid) {
          const probe = sameTier.slice(0, 8).filter(x => x.media_type === "movie");
          const cids = await Promise.all(probe.map(x => fetchMovieCollectionId(x.id)));
          const hits = probe.filter((_, i) => cids[i] === preferredCid);
          if (hits.length === 1) return { match: hits[0], provisional: false, ambiguous: false, contextDependent: true };
          if (hits.length > 1) return { match: hits[0], provisional: true, ambiguous: true, contextDependent: true };
          if (cids.some(cid => cid === undefined)) return { match: null, provisional: true, ambiguous: true, contextDependent: true };
        }
      }
      const docContext = [rawQuery, releaseName, excludePath].filter(Boolean).join(" ");
      const heuristic = preferFeatureOverObscureDoc(sameTier, { query: variantQuery, rawQuery: docContext, year });
      if (heuristic.applied) {
        return { match: heuristic.items[0], provisional: Boolean(collectionMagnetId), ambiguous: false, contextDependent: Boolean(collectionMagnetId) };
      }
      if (collectionMagnetId && sameTier.length >= 2) {
        return { match: null, provisional: true, ambiguous: true, contextDependent: true };
      }
      return { match: heuristic.items[0] || list[0], provisional: false, ambiguous: false, contextDependent: false };
    };
    const language = part ? { language: "ru-RU" } : {};

    async function findPoster(name) {
      const variants = posterQueryVariants(name);
      for (const q of variants) {
        try {
          const response = await axios.get("https://api.themoviedb.org/3/search/multi", {
            params: { api_key: config.TMDB_API_KEY, query: q, include_adult: false, ...language },
            timeout: 5000
          });
          const results = response.data?.results;
          const eligible = type && Array.isArray(results) ? results.filter(item => item?.media_type === type) : results;
          const resolved = await resolveAmbiguous(pickCandidates(eligible, q), q);
          if (resolved.match || resolved.ambiguous) return resolved;
        } catch {
          failed++;
        }
      }
      if (!year && !type) return { match: null, provisional: false, ambiguous: false, contextDependent: false };
      const endpoints = [["movie", "primary_release_year"], ["tv", "first_air_date_year"]]
        .filter(([endpoint]) => !type || type === endpoint);
      for (const [endpoint, yearParam] of endpoints) {
        try {
          const response = await axios.get(`https://api.themoviedb.org/3/search/${endpoint}`, {
            params: { api_key: config.TMDB_API_KEY, query: variants[0], include_adult: false, ...language, ...(year ? { [yearParam]: year } : {}) },
            timeout: 5000
          });
          const resolved = await resolveAmbiguous(pickCandidates(response.data?.results, variants[0], endpoint), variants[0]);
          if (resolved.match || resolved.ambiguous) return resolved;
        } catch {
          failed++;
        }
      }
      return { match: null, provisional: false, ambiguous: false, contextDependent: false };
    }

    const initial = await findPoster(title);
    let match = initial.match;
    let provisional = initial.provisional;
    let ambiguous = initial.ambiguous;
    let contextDependent = initial.contextDependent;
    let fallbackFailed = false;
    const matchIsNearYear = Boolean(match && year && yearOfTmdb(match) !== year);
    const matchHasWeakVotes = Boolean(match && Number.isFinite(match.vote_count) && match.vote_count < 25);
    if (!ambiguous && (!match || matchIsNearYear || matchHasWeakVotes)) {
      const cyrillic = latinToCyrillic(title);
      if (cyrillic) {
        const failedBefore = failed;
        const fallbackResolved = await findPoster(cyrillic);
        const fallback = fallbackResolved.match;
        fallbackFailed = !fallback && !fallbackResolved.ambiguous && failed > failedBefore;
        if (!match) {
          match = fallback;
          provisional = fallbackResolved.provisional;
          ambiguous = fallbackResolved.ambiguous;
          contextDependent = fallbackResolved.contextDependent;
        } else if (fallback?.original_language === "ru") {
          const fallbackIsExactYear = Boolean(year && yearOfTmdb(fallback) === year);
          const preservesExactYear = !year || yearOfTmdb(match) !== year || fallbackIsExactYear;
          const votesNeeded = Math.min(25, 3 * Math.max(1, tmdbStat(match, "vote_count")));
          const upgradesYear = matchIsNearYear && fallbackIsExactYear && tmdbStat(fallback, "vote_count") >= 5;
          if (upgradesYear || (preservesExactYear && tmdbStat(fallback, "vote_count") >= votesNeeded)) {
            match = fallback;
            provisional = fallbackResolved.provisional;
            ambiguous = fallbackResolved.ambiguous;
            contextDependent = fallbackResolved.contextDependent;
          }
        }
      }
    }

    // Название по-русски: поиск идёт без языка (с ru-RU TMDB отдал бы и другие постеры, а клиенты 30 дней помнят путь
    // постера и по нему сливают версии), поэтому переводы — отдельным запросом.
    const matchedAt = Date.now();
    const translations = match ? await fetchPosterTranslations(match) : null;
    const trFailed = Boolean(match && !translations);
    const ruTitle = match ? russianTitle(translations, match) : "";

    const body = posterBody(match, ruTitle);

    const ref = match && match.id ? {
      id: match.id,
      media_type: match.media_type,
      original_language: match.original_language || null,
      animation: !!match && Array.isArray(match.genre_ids) && match.genre_ids.includes(16)
    } : null;

    // «Постера нет» после сбоя сети по части вариантов — не окончательный ответ: не запоминаем, клиент спросит снова.
    if (!match && !ambiguous && failed) {
      const err = new Error("Не удалось найти постер.");
      err.status = 502;
      throw err;
    }

    const translationPending = Boolean(part && ref && trFailed && !provisional);
    if (!fallbackFailed && (!trFailed || translationPending || provisional)) {
      const entry = {
        at: matchedAt, body, ref,
        matcherVersion: POSTER_MATCHER_VERSION,
        ...(contextDependent ? { contextDependent: true } : {}),
        ...(provisional ? { provisional: true } : {}),
        ...(translationPending ? { translationPending } : {})
      };
      savePosterLookup(posterLookupCache, ck, entry);
      if (part && !provisional) reconcileCollectionCache(ck, entry);
      if (part && collectionMagnetId && !provisional && !contextDependent) {
        const unscopedKey = lookupKey(query, type, part, null);
        savePosterLookup(posterLookupCache, unscopedKey, entry);
        reconcileCollectionCache(unscopedKey, entry);
      }
    } else if (part && ref && !provisional) {
      reconcileCollectionCache(ck, { at: matchedAt, body, ref, matcherVersion: POSTER_MATCHER_VERSION, ...(contextDependent ? { contextDependent: true } : {}) }, { saveMatch: false });
    }

    return { ck, body, ref, translationPending, provisional, contextDependent };
  })().finally(() => searchInflight.delete(ck));
  searchInflight.set(ck, job);
  return job;
}

function getPosterImagePath(size, file) {
  return path.join(config.POSTER_DIR, `${size}_${file}`);
}

async function fetchPosterImage(size, file) {
  if (!POSTER_SIZES.has(size) || !/^[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/.test(file)) {
    const err = new Error("Invalid parameters");
    err.status = 400;
    throw err;
  }

  const cached = getPosterImagePath(size, file);
  try {
    await fs.promises.access(cached);
    return cached;
  } catch {}

  const key = `${size}/${file}`;
  if (!posterInflight.has(key)) {
    posterInflight.set(
      key,
      (async () => {
        const r = await axios.get(`https://image.tmdb.org/t/p/${size}/${file}`, {
          responseType: "arraybuffer",
          timeout: 15000,
          maxContentLength: 5 * 1024 * 1024,
          validateStatus: () => true
        });
        if (r.status !== 200 || !String(r.headers["content-type"] || "").startsWith("image/")) {
          throw new Error("HTTP " + r.status);
        }
        const tmp = cached + "." + process.pid + ".tmp";
        await fs.promises.writeFile(tmp, r.data);
        await fs.promises.rename(tmp, cached);
      })().finally(() => posterInflight.delete(key))
    );
  }

  await posterInflight.get(key);
  return cached;
}

async function fetchAvatarImage(userId, avatarUrl) {
  const safeId = String(userId || "").replace(/[^A-Za-z0-9_-]/g, "");
  if (!safeId || typeof avatarUrl !== "string" || !avatarUrl.startsWith("https://cdn.discordapp.com/")) {
    const err = new Error("Invalid avatar");
    err.status = 404;
    throw err;
  }
  const ext = avatarUrl.includes(".gif") ? "gif" : avatarUrl.includes(".webp") ? "webp" : "png";
  const contentType = ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/png";
  const cached = path.join(config.POSTER_DIR, `avatar_${safeId}.${ext}`);
  try {
    const st = await fs.promises.stat(cached);
    if (Date.now() - st.mtimeMs < AVATAR_TTL_MS && st.size > 0) {
      return { file: cached, contentType };
    }
  } catch {}

  const key = `${safeId}|${avatarUrl}`;
  if (!avatarInflight.has(key)) {
    avatarInflight.set(
      key,
      (async () => {
        const r = await axios.get(avatarUrl, {
          responseType: "arraybuffer",
          timeout: 10000,
          maxContentLength: 2 * 1024 * 1024,
          validateStatus: () => true
        });
        if (r.status !== 200 || !String(r.headers["content-type"] || "").startsWith("image/")) {
          throw new Error("HTTP " + r.status);
        }
        const tmp = cached + "." + process.pid + ".tmp";
        await fs.promises.writeFile(tmp, r.data);
        await fs.promises.rename(tmp, cached);
      })().finally(() => avatarInflight.delete(key))
    );
  }

  await avatarInflight.get(key);
  return { file: cached, contentType };
}

/** Ссылка для TheIntroDB из того же поиска и кэша, что у постеров. */
async function tmdbRef(query, type) {
  return (await searchBase(query, type)).ref || null;
}

module.exports = {
  POSTER_SIZES,
  GENRES_RU,
  FILM_DETAILS_VERSION,
  POSTER_MATCHER_VERSION,
  genresOf,
  IMG_FILE,
  searchPoster,
  tmdbRef,
  cachedPoster,
  cachedCollectionPart,
  cachedCollectionCover,
  collectionRevision,
  collectionCoverSearchVariants,
  getPosterImagePath,
  fetchPosterImage,
  fetchAvatarImage
};

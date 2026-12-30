"use strict";

const { parseMediaName, withQueryYear } = require("./title-parser");
const { titles, resolveTid } = require("./titles");
const { cachedPoster, cachedCollectionPart } = require("./posters");

const IMG_FILE = /^[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/;

function cachedPosterPath(tmdb, cached) {
  const fromTmdb = typeof tmdb?.posterPath === "string" ? tmdb.posterPath.trim() : "";
  if (fromTmdb && IMG_FILE.test(fromTmdb)) return `/api/poster/img/w500/${fromTmdb}`;
  const fromCache = typeof cached?.poster === "string" ? cached.poster.trim() : "";
  return /^\/api\/poster\/img\/(?:w185|w342|w500|w1280)\/[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/.test(fromCache) ? fromCache : null;
}

function resolveRelease({ name, tid, ai: result, collection, kind, year }) {
  const ai = result?.status === "accepted" ? result : null;
  const parsed = parseMediaName(name);
  const target = resolveTid(tid);
  const tmdb = target?.startsWith("tmdb:") && titles.items[target];
  const localized = tmdb?.title_ru || (!parsed.ruTitle ? tmdb?.title : null);
  const title = ai?.base || localized || parsed.title;
  const original = ai?.original || tmdb?.origTitle || parsed.enTitle || parsed.title;
  const releaseYear = ai?.year || tmdb?.year || year || parsed.year;
  const catalogKind = tmdb?.kind || kind;
  const type = ai?.kind || (collection ? "collection" : catalogKind === "tv" ? "series" : catalogKind);
  // A season pack can be dated later than the series premiere used by TMDB.
  const queryYear = type === "series" ? ai?.year || tmdb?.year : releaseYear;
  const posterQueries = [...new Set([original, title, ...parsed.queries].filter(Boolean)
    .map(query => withQueryYear(query, queryYear)))].slice(0, 5);
  const cached = posterQueries.length ? cachedPoster(posterQueries, type === "series" ? "tv" : type === "movie" ? "movie" : null) : null;
  const poster = cachedPosterPath(tmdb, cached);
  const titleRu = tmdb?.title_ru || cached?.title_ru || null;
  const animation = typeof cached?.animation === "boolean"
    ? cached.animation
    : Array.isArray(tmdb?.genres) && tmdb.genres.length > 0
      ? tmdb.genres.includes("мультфильм")
      : null;
  const lang = tmdb?.originalLanguage || cached?.lang || null;
  return {
    ...(title ? { title } : {}),
    ...(original ? { original } : {}),
    ...(releaseYear ? { year: releaseYear } : {}),
    ...(type ? { kind: type } : {}),
    edition: ai?.edition || parsed.edition,
    source: ai?.base ? "ai" : localized ? "tmdb" : "parser",
    ...(posterQueries.length ? { posterQueries } : {}),
    ...(poster ? { poster } : {}),
    ...(titleRu && titleRu !== title ? { title_ru: titleRu } : {}),
    ...(typeof animation === "boolean" ? { animation } : {}),
    ...(lang ? { lang } : {})
  };
}

function resolvePart(path, ai) {
  if (ai) {
    const { base: title, original, year, edition } = ai;
    const posterQueries = [...new Set([original, title].filter(Boolean).map(name => withQueryYear(name, year)))];
    return { title, ...(original ? { original } : {}), ...(year ? { year } : {}), edition, posterQueries, source: "ai" };
  }
  const parsed = parseMediaName(path, { collectionPart: true });
  const cached = cachedCollectionPart(path, parsed);
  const localized = cached?.title_ru || cached?.title || cached?.original;
  const title = localized || parsed.title;
  const year = Number(cached?.year) || parsed.year;
  return title ? { title, ...(year ? { year } : {}), source: localized ? "tmdb" : "parser" } : null;
}

module.exports = { resolveRelease, resolvePart };

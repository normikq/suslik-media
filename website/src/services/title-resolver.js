"use strict";

const { fastCollectionOpening, parseMediaName, stripEdition, decimalVersionFallback, collectionBaseTitles, withQueryYear } = require("./title-parser");
const { titles, resolveTid } = require("./titles");
const { cachedPoster, cachedCollectionPart } = require("./posters");

const IMG_FILE = /^[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/;
const hasCyrillic = s => /\p{Script=Cyrillic}/u.test(String(s || ""));

function cachedPosterPath(tmdb, cached) {
  const fromTmdb = typeof tmdb?.posterPath === "string" ? tmdb.posterPath.trim() : "";
  if (fromTmdb && IMG_FILE.test(fromTmdb)) return `/api/poster/img/w500/${fromTmdb}`;
  const fromCache = typeof cached?.poster === "string" ? cached.poster.trim() : "";
  return /^\/api\/poster\/img\/(?:w185|w342|w500|w1280)\/[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/.test(fromCache) ? fromCache : null;
}

function buildPosterQueries({ candidates = [], parsedQueries = [], year = null } = {}) {
  const items = [];
  for (const raw of candidates) {
    if (!raw) continue;
    const stripped = stripEdition(raw).title;
    if (stripped && stripped !== raw) {
      items.push(stripped, raw);
    } else {
      items.push(raw);
    }
  }
  for (const query of parsedQueries || []) {
    if (query) items.push(query);
  }
  // Decimal fallback ("2.1" -> "2") is appended only at the tail and only with a year.
  if (year) {
    for (const raw of candidates) {
      if (!raw) continue;
      const stripped = stripEdition(raw).title;
      const fallback = decimalVersionFallback(stripped) || decimalVersionFallback(raw);
      if (fallback) items.push(fallback);
    }
  }
  return [...new Set(items.map(query => withQueryYear(query, year)).filter(Boolean))].slice(0, 6);
}

function resolveRelease({ name, tid, ai: result, collection, kind, year }) {
  const ai = result?.status === "accepted" ? result : null;
  const parsed = parseMediaName(name);
  const target = resolveTid(tid);
  const tmdb = target?.startsWith("tmdb:") && titles.items[target];
  const tmdbTitle = tmdb?.title_ru || (!hasCyrillic(ai?.base) && !parsed.ruTitle ? tmdb?.title : null);
  const title = tmdbTitle || ai?.base || parsed.title || tmdb?.title;
  const original = tmdb?.origTitle || ai?.original || parsed.enTitle || parsed.title;
  const releaseYear = tmdb?.year || ai?.year || year || parsed.year;
  const catalogKind = tmdb?.kind || kind;
  const type = ai?.kind || (collection ? "collection" : catalogKind === "tv" ? "series" : catalogKind);
  // A season pack can be dated later than the series premiere used by TMDB.
  const queryYear = type === "series" ? (tmdb?.year || ai?.year) : releaseYear;
  const baseCandidates = collection && !tmdb && !ai?.base ? collectionBaseTitles(name) : [];
  const opening = collection && !ai && fastCollectionOpening(name, baseCandidates[0], queryYear);
  const posterQueries = buildPosterQueries({
    candidates: [opening?.original, tmdb?.origTitle, tmdb?.title_ru, ai?.original, ai?.base, ...baseCandidates],
    parsedQueries: parsed.queries,
    year: queryYear
  });
  const cached = !opening && posterQueries.length ? cachedPoster(posterQueries, type === "series" ? "tv" : type === "movie" ? "movie" : null) : null;
  const poster = cachedPosterPath(tmdb, cached);
  const titleRu = tmdb?.title_ru || cached?.title_ru || null;
  const animation = typeof cached?.animation === "boolean"
    ? cached.animation
    : Array.isArray(tmdb?.genres) && tmdb.genres.length > 0
      ? tmdb.genres.includes("мультфильм")
      : null;
  const lang = tmdb?.originalLanguage || cached?.lang || null;
  const edition = (ai?.edition && ai.edition !== "default" ? ai.edition : null) || parsed.edition || "default";
  const source = (tmdbTitle || (tmdb?.title && title === tmdb.title)) ? "tmdb" : ai?.base ? "ai" : "parser";
  return {
    ...(title ? { title } : {}),
    ...(original ? { original } : {}),
    ...(releaseYear ? { year: releaseYear } : {}),
    ...(type ? { kind: type } : {}),
    edition,
    source,
    ...(posterQueries.length ? { posterQueries } : {}),
    ...(poster ? { poster } : {}),
    ...(titleRu && titleRu !== title ? { title_ru: titleRu } : {}),
    ...(typeof animation === "boolean" ? { animation } : {}),
    ...(lang ? { lang } : {})
  };
}

function resolvePart(path, ai, releaseName = null) {
  const parsed = parseMediaName(path, { collectionPart: true });
  const partYear = ai?.year || parsed.year;
  const opening = !ai && fastCollectionOpening(releaseName, parsed.title, partYear);
  const posterQueries = buildPosterQueries({
    candidates: [opening?.original, ai?.original, ai?.base],
    parsedQueries: ai ? [] : parsed.queries,
    year: partYear
  });
  const cached = opening ? null : cachedCollectionPart(path, parsed, posterQueries, { releaseName, filePath: path });
  const tmdbRu = cached?.title_ru || (hasCyrillic(cached?.title) ? cached.title : null);
  const tmdbTitle = tmdbRu || (!hasCyrillic(ai?.base) && !parsed.ruTitle ? cached?.title : null);
  const title = tmdbTitle || ai?.base || (parsed.ruTitle ? parsed.title : null) || cached?.title || parsed.title;
  const original = opening?.original || cached?.original || ai?.original || (ai ? null : parsed.enTitle || parsed.title);
  const year = Number(cached?.year) || ai?.year || parsed.year;
  const edition = (ai?.edition && ai.edition !== "default" ? ai.edition : null) || parsed.edition || "default";
  const source = (tmdbTitle || (cached?.title && title === cached.title)) ? "tmdb" : ai ? "ai" : "parser";
  if (!title) return null;
  return {
    title,
    ...(original ? { original } : {}),
    ...(year ? { year } : {}),
    edition,
    source,
    ...(posterQueries.length ? { posterQueries } : {})
  };
}

module.exports = { resolveRelease, resolvePart, buildPosterQueries };

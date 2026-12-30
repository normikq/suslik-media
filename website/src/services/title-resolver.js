"use strict";

const { parseMediaName, withQueryYear } = require("./title-parser");
const { titles, resolveTid } = require("./titles");
const { cachedCollectionPart } = require("./posters");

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
  return {
    ...(title ? { title } : {}),
    ...(original ? { original } : {}),
    ...(releaseYear ? { year: releaseYear } : {}),
    ...(type ? { kind: type } : {}),
    edition: ai?.edition || parsed.edition,
    source: ai?.base ? "ai" : localized ? "tmdb" : "parser",
    ...(posterQueries.length ? { posterQueries } : {})
  };
}

function resolvePart(path) {
  const parsed = parseMediaName(path, { collectionPart: true });
  const cached = cachedCollectionPart(path, parsed);
  const localized = cached?.title_ru || cached?.title || cached?.original;
  const title = localized || parsed.title;
  const year = Number(cached?.year) || parsed.year;
  return title ? { title, ...(year ? { year } : {}), source: localized ? "tmdb" : "parser" } : null;
}

module.exports = { resolveRelease, resolvePart };

"use strict";

// Сведения /api/poster для Discord Activity: оригинальное название, язык, жанры по-русски (категории «Мультфильмы» и «Аниме»),
// а с ?hero=1 — жанры и длительность из подробностей TMDB (карточка фильма)
const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-posters-act-test-"));
process.env.TMDB_API_KEY = "test-tmdb-key";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

let images = { backdrops: [], logos: [] };
let imageLangs = null;
axios.get = async (url, opts) => {
  if (/images/.test(url)) imageLangs = opts && opts.params && opts.params.include_image_language;
  if (/search\/multi/.test(url)) {
    return { data: { results: [{ id: 7, media_type: "tv", name: "Frieren", original_name: "葬送のフリーレン", original_language: "ja",
      first_air_date: "2023-09-29", poster_path: "/fr.jpg", genre_ids: [16, 10759, 999] }] } };
  }
  if (url.endsWith("/movie/42/translations")) return { data: { translations: [] } };
  if (/translations/.test(url)) return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { name: "Провожающая в последний путь Фрирен" } }] } };
  if (/images/.test(url)) return { data: images };
  if (/movie\/42$/.test(url)) {
    assert.equal(opts.params.append_to_response, "credits");
    return { data: { id: 42, title: "Film", runtime: 112, production_countries: [{ iso_3166_1: "FR", name: "France" }],
      credits: { cast: [{ name: "Actor" }], crew: [{ name: "Producer", job: "Producer" }, { name: "Director", job: "Director" }] } } };
  }
  return { data: { id: 7, name: "Frieren", overview: "Эльфийка-маг…", genres: [{ name: "Мультфильм" }, { name: "Драма" }],
    episode_run_time: [24], number_of_seasons: 2, production_countries: [], origin_country: ["US", "XX"],
    created_by: [{ name: "Creator" }], credits: { cast: [], crew: [{ name: "Producer", job: "Producer" }] } } };
};

// Fresh entries from older versions lack credits or the corrected TV metadata.
const matrixKey = "part\0the matrix (1999)";
const matrixQueries = JSON.stringify(["part\0" + "12 the matrix (1999)", matrixKey]);
const harborKey = "part\0harbor light (2004)";
const bayKey = "part\0lighthouse bay (2004)";
const harbor = { title: "Harbor Light", original: "Harbor Light", year: "2004", poster: "/api/poster/img/w500/harbor.jpg" };
const bay = { title: "Lighthouse Bay", original: "Lighthouse Bay", year: "2004", poster: "/api/poster/img/w500/bay.jpg" };
const at = Date.now();
const legacyDetails = (body, runtime) => ({
  at,
  body: { ...body, runtime, details_version: 2, cast: "Actor", country: "France", directors: "Director" }
});
const matcherVersion = 3;
fs.writeFileSync(path.join(process.env.DATA_DIR, "poster-lookup-cache.json"), JSON.stringify({
  lookup: [
    [harborKey, { at, matcherVersion, body: harbor, ref: { id: 11, media_type: "movie" } }],
    [bayKey, { at, matcherVersion, body: bay, ref: { id: 22, media_type: "movie" } }],
    ["fargo", { at, matcherVersion, body: { ...harbor, type: "movie" }, ref: { id: 33, media_type: "movie" } }],
    ["dune", { at, body: { ...bay, type: "tv" } }],
    ["legacy", { at, body: harbor }]
  ],
  collection: [[matrixQueries, {
    at: Date.now() - 25 * 60 * 60 * 1000,
    matcherVersion,
    body: { title: "The Matrix", year: "1999", poster: "/api/poster/img/w500/matrix.jpg" },
    ref: { id: 603, media_type: "movie" },
    matchedKey: matrixKey
  }]],
  hero: [
    [matrixKey, legacyDetails({ title: "The Matrix", year: "1999", poster: "/api/poster/img/w500/matrix.jpg" }, 136)],
    [harborKey + "\0details", legacyDetails(harbor, 137)],
    [bayKey + "\0details", legacyDetails({ ...bay, poster: "/api/poster/img/w500/other-bay.jpg" }, 140)],
    ["id:tmdb:movie:42", { at: Date.now(), body: { title: "Film", genres: ["драма"], cast: null, country: null, directors: null } }],
    ["id:tmdb:tv:7", { at: Date.now(), body: { title: "Frieren", cast: "", country: "", directors: "" } }]
  ]
}));
const { cachedPoster, searchPoster } = require("../src/services/posters");

test("untyped cached posters only fall back to compatible media types", () => {
  assert.equal(cachedPoster("Fargo", "tv"), null);
  assert.equal(cachedPoster("Dune", "movie"), null);
  assert.equal(cachedPoster("Fargo", "movie").poster, harbor.poster);
  assert.equal(cachedPoster("Dune", "tv").poster, bay.poster);
  assert.equal(cachedPoster(["Fargo", "Dune"], "tv").poster, bay.poster);
  assert.equal(cachedPoster("Legacy", "tv").poster, harbor.poster);
});

test("collection fallback is restored from disk without the expired primary miss", async t => {
  const { resolvePart } = require("../src/services/title-resolver");
  const file = "01. 12.The.Matrix.1999.1080p.mkv";
  assert.deepEqual(resolvePart(file), {
    title: "The Matrix",
    original: "12 The Matrix",
    year: 1999,
    edition: "default",
    source: "tmdb",
    posterQueries: ["12 The Matrix (1999)", "The Matrix (1999)"]
  });
  const outage = t.mock.method(axios, "get", async () => { throw new Error("TMDB unavailable"); });
  const result = await searchPoster(file, { collectionPart: true, hero: true });
  assert.equal(result.poster, "/api/poster/img/w500/matrix.jpg");
  assert.equal(result.title, "The Matrix");
  assert.equal(result.tid, "tmdb:movie:603");
  assert.equal(result.runtime, undefined);
  assert.equal(result.lookupUnavailable, true);
  outage.mock.restore();

  const request = t.mock.method(axios, "get", async url => {
    if (url.endsWith("/search/multi")) {
      return { data: { results: [{ id: 603, media_type: "movie", title: "The Matrix",
        release_date: "1999-03-31", poster_path: "/matrix.jpg" }] } };
    }
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    assert.ok(url.endsWith("/movie/603"), url);
    return { data: { runtime: 130 } };
  });
  const online = await searchPoster("The Matrix (1999)", { collectionPart: true, hero: true });
  assert.equal(online.tid, "tmdb:movie:603");
  assert.equal(online.runtime, 130);
  assert.ok(request.mock.calls.some(call => call.arguments[0].endsWith("/movie/603")));
});

test("collection part fetches details by TMDB ID even when legacy details have the same poster", async t => {
  const request = t.mock.method(axios, "get", async url => {
    assert.ok(url.endsWith("/movie/11"), url);
    return { data: { runtime: 92, credits: { cast: [{ name: "Current Actor" }] } } };
  });
  const result = await searchPoster("Harbor Light (2004)", { collectionPart: true });
  assert.equal(result.tid, "tmdb:movie:11");
  assert.equal(result.poster, harbor.poster);
  assert.equal(result.runtime, 92);
  assert.equal(result.cast, "Current Actor");
  assert.deepEqual(await searchPoster("Harbor Light (2004)", { collectionPart: true }), result);
  assert.equal(request.mock.callCount(), 1);
});

test("collection part does not reuse legacy runtime from a different poster", async t => {
  const request = t.mock.method(axios, "get", async () => { throw new Error("TMDB unavailable"); });
  const result = await searchPoster("Lighthouse Bay (2004)", { collectionPart: true });
  assert.equal(result.tid, "tmdb:movie:22");
  assert.equal(result.poster, bay.poster);
  assert.equal(result.runtime, undefined);
  assert.equal(request.mock.callCount(), 1);
});

test("карточка по TMDB ID содержит длительность, страну, актёров и режиссёров", async () => {
  const film = await searchPoster("", { hero: true, tid: "tmdb:movie:42" });
  assert.equal(film.runtime, 112);
  assert.equal(film.title, "Film");
  assert.equal(film.title_ru, null);
  assert.equal(film.country, "Франция");
  assert.equal(film.cast, "Actor");
  assert.equal(film.directors, "Director");
});

test("баннер: логотип русский, иначе на языке оригинала; английский к японскому — нет", async () => {
  const logo = (lang, file, votes = 5) => ({ iso_639_1: lang, file_path: `/${file}.png`, vote_average: votes, vote_count: 10 });
  const run = async (q, logos) => {
    images = { backdrops: [{ iso_639_1: null, width: 1920, file_path: "/bd.jpg", vote_average: 5, vote_count: 3 }], logos };
    return searchPoster(q, { hero: true, season: 0 });
  };
  const ru = await run("Frieren ru", [logo("en", "en"), logo("ja", "ja", 9), logo("ru", "ru", 1)]);
  assert.equal(ru.logo, "/api/poster/img/w500/ru.png");
  assert.equal(ru.backdrop, "/api/poster/img/w1280/bd.jpg");
  assert.equal(imageLangs, "ru,ja,null");
  assert.equal((await run("Frieren ja", [logo("en", "en", 9), logo("ja", "ja")])).logo, "/api/poster/img/w500/ja.png");
  assert.equal((await run("Frieren en", [logo("en", "en")])).logo, undefined);
});

test("posters: оригинал, язык и жанры по-русски; с hero — длительность и сезоны", async () => {
  const base = await searchPoster("Frieren");
  assert.equal(base.original, "葬送のフリーレン");
  assert.equal(base.lang, "ja");
  assert.equal(base.animation, true);
  assert.deepEqual(base.genres, ["мультфильм", "боевик и приключения"]);
  const hero = await searchPoster("Frieren", { hero: true });
  assert.equal(hero.overview, "Эльфийка-маг…");
  assert.deepEqual(hero.genres, ["мультфильм", "драма"]);
  assert.equal(hero.runtime, 24);
  assert.equal(hero.seasons, 2);
  assert.equal(hero.directors, "Creator");
  assert.equal(hero.country, "Соединенные Штаты, XX");
});

test("карточка сериала по TMDB ID использует создателей и сохраняет неизвестный код страны", async () => {
  const series = await searchPoster("", { hero: true, tid: "tmdb:tv:7" });
  assert.equal(series.directors, "Creator");
  assert.equal(series.creators, "Creator");
  assert.equal(series.title_ru, "Провожающая в последний путь Фрирен");
  assert.equal(series.country, "Соединенные Штаты, XX");
});

"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const axios = require("axios");
const express = require("express");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-library-meta-"));
process.env.TMDB_API_KEY = "test-key";
process.env.GEMINI_API_KEY = "test-key";
process.env.PASSWORD_AUTH_ENABLED = "true";
process.env.SITE_PASSWORD = "test-password";

const key = "a".repeat(40);
const key97 = "b".repeat(40);
const key99 = "c".repeat(40);
const key100 = "d".repeat(40);
fs.writeFileSync(path.join(process.env.DATA_DIR, "ai-titles.json"), JSON.stringify({
  r: {
    [key]: { status: "suggested", base: "Дюна (ИИ)", original: "Dune", year: 2021, kind: "movie" },
    [key97]: { status: "suggested", base: "Правильный фильм", original: "Right Movie", year: 2024, kind: "movie", edition: "default" },
    [key99]: { status: "suggested", base: "Брат", original: "Брат", year: 1997, kind: "movie" },
    [key100]: { status: "suggested", base: "New Race Title", year: 2024, kind: "movie" }
  },
  i: { 91: key, 97: key97, 99: key99, 100: key100 }
}));

const ai = require("../src/services/aititle");
const { treeCache } = require("../src/services/alldebrid");
const { rawTid } = require("../src/services/titles");

test("raw:* identifiers from history and collection cache keys remain stable", () => {
  for (const [name, raw, precise] of [
    ["Blade.Runner.2049.2017.2160p.mkv", "cf2ffe862d62", "88299dc3e73f"],
    ["Дюна / Dune (2021)", "267ae4e729f2", "9af95edb99c6"],
    ["Dune (1984).mkv", "9dc0593cda2f", "079d2c21ba0b"],
    ["Dune (2021).mkv", "9dc0593cda2f", "66be39b424e7"],
    ["[SubsPlease] Frieren - 01 (1080p).mkv", "924a7582474a", "924a7582474a"],
    ["Northern.Lights.2022.1080p.mkv", "f05e2b86b713", "7f933ec77710"],
    ["WALL-E.2008.BDRip", "b60692ef061c", "481df0d36c58"],
    ["1917 (2019).mkv", "bc0d64ab9735", "21f383248a13"]
  ]) {
    assert.equal(rawTid(name), "raw:" + raw);
    assert.equal(rawTid(name, true), "raw:" + precise);
  }
});

test("release tags yield a clean first poster query with the release year", async t => {
  const { resolveRelease } = require("../src/services/title-resolver");
  const { tmdbRef } = require("../src/services/posters");
  const name = "Million Dollar Baby 2004 IVC";
  const meta = resolveRelease({ name, kind: "movie" });
  assert.equal(meta.title, "Million Dollar Baby");
  assert.equal(meta.year, 2004);
  assert.deepEqual(meta.posterQueries, ["Million Dollar Baby (2004)"]);

  const mock = t.mock.method(axios, "get", async (url, { params }) => {
    if (url.endsWith("/2004/translations")) return { data: { translations: [] } };
    assert.ok(url.endsWith("/search/multi"), url);
    assert.equal(params.query, "Million Dollar Baby");
    const film = { media_type: "movie", title: params.query, original_title: params.query, poster_path: "/film.jpg" };
    return { data: { results: [
      { ...film, id: 2001, release_date: "2001-01-01", vote_count: 1000 },
      { ...film, id: 2004, release_date: "2004-01-01", vote_count: 100 }
    ] } };
  });
  for (const query of [meta.posterQueries[0], name]) {
    assert.equal((await tmdbRef(query, "movie"))?.id, 2004);
  }
  assert.equal(mock.mock.callCount(), 4);
});

test("GET /api/library refreshes titles and ETags from local metadata and part lookups", async t => {
  const film = "Дюна / Dune (2021) WEB-DL 2160p";
  const part = "1.Зов джунглей Jumanji Welcome to the Jungle (2017).mkv";
  const video = name => ({ name, path: name, type: "file", size: 800_000_000 });
  treeCache.set(91, [video("Dune.2021.mkv")]);
  treeCache.set(92, [video(part), video("2 - Jumanji The Next Level (2019).mkv")]);
  let statusRequests = 0;
  let tmdbRequests = 0;
  t.mock.method(axios, "post", async url => {
    assert.ok(url.endsWith("/magnet/status"));
    statusRequests++;
    return { status: 200, data: { data: { magnets: [
      { id: 91, filename: film, statusCode: 4 },
      { id: 92, filename: "Джуманджи: Коллекция", statusCode: 4 }
    ] } } };
  });
  t.mock.method(axios, "get", async (url, { params }) => {
    tmdbRequests++;
    if (url.endsWith("/search/multi")) {
      if (params.query === "Dune") return { data: { results: [{
        id: 90, media_type: "movie", title: "Dune", original_title: "Dune", release_date: "2021-10-01",
        poster_path: "/dune.jpg", vote_count: 100
      }] } };
      if (params.query === "Jumanji Welcome to the Jungle") return { data: { results: [{
        id: 94, media_type: "movie", title: "Джуманджи: Зов джунглей", original_title: "Jumanji: Welcome to the Jungle",
        release_date: "2017-12-20"
      }] } };
    }
    if (url.endsWith("/90/translations")) return { data: { translations: [{
      iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Дюна (TMDB)" }
    }] } };
    if (url.endsWith("/94/translations")) return { data: { translations: [] } };
    if (url.endsWith("/movie/94")) return { data: {} };
    assert.fail(`Unexpected TMDB request ${url}`);
  });
  const app = express();
  app.use((req, res, next) => { req.session = { authenticated: true }; next(); });
  app.use(require("../src/routes/library"));
  app.use(require("../src/routes/media"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const get = (path, etag) => new Promise((resolve, reject) => {
    const headers = etag ? { "If-None-Match": etag } : {};
    http.get({ host: "127.0.0.1", port: server.address().port, path, headers }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({
        status: res.statusCode, etag: res.headers.etag, data: text ? JSON.parse(text) : null
      }));
      res.on("error", reject);
    }).on("error", reject);
  });
  const read = etag => get("/api/library", etag);
  const initial = await read();
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.magnets[0].meta, {
    title: "Дюна", original: "Dune", year: 2021, kind: "movie", edition: "default",
    source: "parser", posterQueries: ["Dune (2021)", "Дюна (2021)"]
  });
  assert.equal(initial.data.magnets[1].meta.kind, "collection");
  assert.deepEqual(initial.data.magnets[1].files[0].meta, {
    title: "1 Зов джунглей",
    original: "Jumanji Welcome to the Jungle",
    year: 2017,
    edition: "default",
    source: "parser",
    posterQueries: [
      "Jumanji Welcome to the Jungle (2017)",
      "1 Зов джунглей (2017)",
      "1 Зов джунглей Jumanji Welcome to the Jungle (2017)",
      "Зов джунглей (2017)",
      "Зов джунглей Jumanji Welcome to the Jungle (2017)"
    ]
  });
  assert.equal(tmdbRequests, 0);
  assert.equal((await read(initial.etag)).status, 304);

  const poster = await get("/api/poster?magnetId=91&q=" + encodeURIComponent("Dune (2021)"));
  assert.equal(poster.data.tid, "tmdb:movie:90");
  const enriched = await read(initial.etag);
  assert.equal(enriched.status, 200);
  assert.equal(enriched.data.magnets[0].meta.title, "Дюна (TMDB)");
  assert.equal(enriched.data.magnets[0].meta.source, "tmdb");
  assert.equal(enriched.data.magnets[0].tid, "tmdb:movie:90");

  ai.decide(91, true);
  const accepted = await read(enriched.etag);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.magnets[0].meta.title, "Дюна (TMDB)");
  assert.equal(accepted.data.magnets[0].meta.source, "tmdb");

  ai.decide(91, false);
  const rejected = await read(accepted.etag);
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.magnets[0].meta.title, "Дюна (TMDB)");

  const partPoster = await get("/api/poster?part=1&q=" + encodeURIComponent(part));
  assert.equal(partPoster.data.title, "Джуманджи: Зов джунглей");
  assert.equal(partPoster.data.tid, "tmdb:movie:94");
  const beforeRead = tmdbRequests;
  const withPart = await read(rejected.etag);
  assert.equal(withPart.status, 200);
  assert.deepEqual(withPart.data.magnets[1].files[0].meta, {
    title: "Джуманджи: Зов джунглей",
    original: "Jumanji: Welcome to the Jungle",
    year: 2017,
    edition: "default",
    source: "tmdb",
    posterQueries: [
      "Jumanji Welcome to the Jungle (2017)",
      "1 Зов джунглей (2017)",
      "1 Зов джунглей Jumanji Welcome to the Jungle (2017)",
      "Зов джунглей (2017)",
      "Зов джунглей Jumanji Welcome to the Jungle (2017)"
    ]
  });
  assert.equal(withPart.data.magnets[1].files[0].path, part);
  assert.equal(treeCache.get(92)[0].meta, undefined);
  assert.equal((await read(withPart.etag)).status, 304);
  const model = require("../public/activity/model");
  {
    const [movie, collection] = model.prepareItems(model.parseLibrary(withPart.data));
    assert.equal(model.tileTitle(movie, () => "Локальное название"), "Дюна (TMDB)");
    assert.equal(model.itemYear(movie), 2021);
    assert.deepEqual(movie.posterQueries, withPart.data.magnets[0].meta.posterQueries);
    const season = collection.playable.seasons[0];
    assert.equal(model.episodeLabel(collection.baseTitle, season, season.items[0]), "Джуманджи: Зов джунглей");
  }
  assert.equal(tmdbRequests, beforeRead);
  assert.equal(statusRequests, 1);

  const collection = withPart.data.magnets[1];
  const { files, id } = collection;
  const key = ai.keyOf(collection.name, files);
  const legacyCollection = { r: { [key]: { status: "accepted", base: "Джуманджи", kind: "collection", at: 1 } }, i: { [id]: key } };
  ai._load(structuredClone(legacyCollection));
  assert.equal(ai.resultFor(id).stale, true);
  const parts = [
    { file: 2, base: "Джуманджи: Новый уровень", original: "Jumanji: The Next Level", year: 2019 },
    { file: 1, base: "Джуманджи: Зов джунглей", original: "Jumanji: Welcome to the Jungle", year: 2017 },
    { file: 3, base: "Неизвестный фильм" }
  ];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const prompt = JSON.parse(init.body).contents[0].parts[0].text;
    assert.ok(prompt.includes("1. " + files[0].path));
    assert.ok(prompt.includes("2. " + files[1].path));
    return {
      ok: true, status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        items: [{ n: 1, base: "Новое название раздачи", kind: "collection", films: parts }]
      }) }] } }] })
    };
  });
  const { aiTitle } = await ai.suggest(collection, "u_1", Date.now());
  assert.equal(aiTitle.base, "Джуманджи");
  assert.equal(aiTitle.status, "accepted");
  assert.equal(aiTitle.filmsPending, true);
  assert.equal(aiTitle.films.length, 2);
  assert.notEqual((await read()).data.magnets[1].files[1].meta.source, "ai");
  const declined = ai.decide(collection, false);
  assert.equal(declined.status, "accepted");
  assert.equal(declined.filmsPending, undefined);
  assert.equal(declined.films, undefined);
  assert.equal(declined.stale, false);
  for (const file of (await read()).data.magnets[1].files) assert.notEqual(file.meta?.source, "ai");

  ai._load(structuredClone(legacyCollection));
  await ai.suggest(collection, "u_2", Date.now());
  ai.decide(collection, true);
  const decided = await read();
  assert.equal(decided.data.magnets[1].files[1].meta.title, "Джуманджи: Новый уровень");
  assert.deepEqual(decided.data.magnets[1].files[0].meta.posterQueries, [
    "Jumanji: Welcome to the Jungle (2017)",
    "Джуманджи: Зов джунглей (2017)"
  ]);
  assert.equal(decided.data.magnets[1].files[1].path, files[1].path);
});

test("activity model: tileTitle respects meta.source and falls back to ruTitleOf for parser", () => {
  const model = require("../public/activity/model");
  const make = source => model.prepareItems(model.parseLibrary({
    magnets: [{
      id: 1, name: "Dune.2021.2160p", statusCode: 4,
      meta: { title: "Dune", source, kind: "movie", posterQueries: ["Dune (2021)", "Dune"] },
      files: [{ name: "Dune.2021.mkv", path: "Dune.2021.mkv", type: "file", size: 4_000_000_000 }]
    }]
  }))[0];

  assert.equal(model.tileTitle(make("parser"), () => "Дюна"), "Дюна");
  assert.equal(model.tileTitle(make("parser"), () => ""), "Dune");
  assert.equal(model.tileTitle(make("ai"), () => "Дюна"), "Dune");
  assert.equal(model.tileTitle(make("tmdb"), () => "Дюна"), "Dune");
});

test("activity model: applyAiTitle only collapses series to movie for authoritative meta", () => {
  const model = require("../public/activity/model");
  const make = source => model.parseLibrary({
    magnets: [{
      id: 2, name: "Show.S01.1080p", statusCode: 4,
      meta: { title: "Show", kind: "movie", source },
      files: [
        { name: "Show.S01E01.mkv", path: "Show/Show.S01E01.mkv", type: "file", size: 500_000_000 },
        { name: "Show.S01E02.mkv", path: "Show/Show.S01E02.mkv", type: "file", size: 500_000_000 }
      ]
    }]
  })[0];

  const parserPlayable = model.buildPlayable(make("parser"));
  assert.equal(parserPlayable.kind, "series");
  assert.equal(parserPlayable.seasons[0].items.length, 2);

  const aiPlayable = model.buildPlayable(make("ai"));
  assert.equal(aiPlayable.kind, "movie");

  const tmdbPlayable = model.buildPlayable(make("tmdb"));
  assert.equal(tmdbPlayable.kind, "movie");
});

test("activity model: isCollection and applyAiTitle ignore parser meta.kind", () => {
  const model = require("../public/activity/model");
  const bluray = model.parseLibrary({
    magnets: [{
      id: 3, name: "Movie (2020) BDMV", statusCode: 4,
      meta: { title: "Movie", kind: "collection", source: "parser" },
      files: [
        { name: "00000.m2ts", path: "BDMV/STREAM/00000.m2ts", type: "file", size: 30_000_000_000 },
        { name: "00001.m2ts", path: "BDMV/STREAM/00001.m2ts", type: "file", size: 1_000_000_000 }
      ]
    }]
  })[0];
  const blurayPlayable = model.buildPlayable(bluray);
  assert.equal(blurayPlayable.kind, "movie");
  assert.equal(model.isCollection(blurayPlayable, bluray), false);

  const bonusMovie = model.parseLibrary({
    magnets: [{
      id: 4, name: "Film (2021)", statusCode: 4,
      meta: { title: "Film", kind: "collection", source: "parser" },
      files: [
        { name: "Film.mkv", path: "Film.mkv", type: "file", size: 5_000_000_000 },
        { name: "Интервью.mkv", path: "Доп. материалы/Интервью.mkv", type: "file", size: 1_000_000_000 }
      ]
    }]
  })[0];
  const bonusPlayable = model.buildPlayable(bonusMovie);
  assert.equal(bonusPlayable.kind, "movie");
  assert.equal(model.isCollection(bonusPlayable, bonusMovie), false);

  const anime = model.parseLibrary({
    magnets: [{
      id: 5, name: "Frieren", statusCode: 4,
      meta: { title: "Frieren", kind: "collection", source: "parser" },
      files: [1, 2, 3, 4, 5].map(n => ({
        name: `Frieren [0${n}] [1080p].mkv`, path: `Frieren [0${n}] [1080p].mkv`, type: "file", size: 800_000_000
      }))
    }]
  })[0];
  const animePlayable = model.buildPlayable(anime);
  assert.equal(animePlayable.kind, "series");
  assert.equal(model.isCollection(animePlayable, anime), false);
});

test("watch-titles collectionOf ignores BDMV, Russian extras, small clips, and numbered episodes", () => {
  const { collectionOf, releaseKind } = require("../src/services/watch-titles");
  assert.equal(collectionOf({
    name: "Movie (2020) BDMV",
    files: [
      { path: "BDMV/STREAM/00000.m2ts", size: 30_000_000_000 },
      { path: "BDMV/STREAM/00001.m2ts", size: 12_000_000_000 }
    ]
  }), false);
  assert.equal(collectionOf({
    name: "Film (2021)",
    files: [
      { path: "Film.mkv", size: 5_000_000_000 },
      { path: "Доп. материалы/Интервью.mkv", size: 2_000_000_000 }
    ]
  }), false);
  assert.equal(collectionOf({
    name: "Film (2021)",
    files: [
      { path: "Film.mkv", size: 10_000_000_000 },
      { path: "MakingOf.mkv", size: 200_000_000 }
    ]
  }), false);
  const frieren = {
    name: "Frieren",
    files: [1, 2, 3, 4, 5].map(n => ({ path: `Frieren [0${n}] [1080p].mkv`, size: 800_000_000 }))
  };
  assert.equal(collectionOf(frieren), false);
  assert.equal(releaseKind(frieren), "tv");
  assert.equal(collectionOf({
    name: "Dekalog (Criterion Collection)",
    files: [1, 2, 3, 4, 5].map(n => ({ path: `Dekalog ${n}.mkv`, size: 2_000_000_000 }))
  }), false);
});

test("resolvePart omits an unknown original title and year from AI metadata", () => {
  const { resolvePart } = require("../src/services/title-resolver");
  assert.deepEqual(resolvePart("part.mkv", { base: "Фильм", original: null, year: null, edition: "default" }), {
    title: "Фильм", edition: "default", posterQueries: ["Фильм"], source: "ai"
  });
});

test("hero lookup without a Russian translation preserves the parsed release title", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolveRelease } = require("../src/services/title-resolver");
  const { titles } = require("../src/services/titles");
  const tid = "tmdb:tv:55502";
  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    assert.ok(url.endsWith("/tv/55502"), url);
    return { data: {
      id: 55502, name: "Northern Lights", original_name: "Aurores boréales",
      original_language: "fr", first_air_date: "2025-01-01"
    } };
  });

  const hero = await searchPoster("", { hero: true, tid });
  assert.equal(hero.title, "Northern Lights");
  assert.equal(hero.title_ru, null);
  assert.equal(titles.items[tid].title_ru, undefined);
  const meta = resolveRelease({ name: "Северное сияние / Northern Lights S01", tid, kind: "tv" });
  assert.equal(meta.title, "Северное сияние");
  assert.equal(meta.source, "parser");
});

test("resolvePart preserves the subtitle and year of an internally numbered film", () => {
  const { resolvePart } = require("../src/services/title-resolver");
  assert.deepEqual(resolvePart("Star Wars - 01 - The Phantom Menace (1999).mkv"), {
    title: "Star Wars - 01 - The Phantom Menace",
    original: "Star Wars - 01 - The Phantom Menace",
    year: 1999,
    edition: "default",
    source: "parser",
    posterQueries: ["Star Wars - 01 - The Phantom Menace (1999)"]
  });
});

test("resolveRelease keeps Russian parsed title when TMDB has no title_ru", () => {
  const { resolveRelease } = require("../src/services/title-resolver");
  const { titles } = require("../src/services/titles");
  titles.items["tmdb:movie:55501"] = {
    title: "It Was Just an Accident",
    origTitle: "Yek tasadef sadeh",
    kind: "movie",
    year: 2025,
    updatedAt: Date.now()
  };
  const meta = resolveRelease({
    name: "Простая случайность / Yek tasadef sadeh [2025, WEB-DL]",
    tid: "tmdb:movie:55501",
    collection: false,
    kind: "movie",
    year: 2025
  });
  assert.equal(meta.title, "Простая случайность");
  assert.equal(meta.source, "parser");
});

test("searchPoster with magnetId for known tmdb tid does not call heroByTid without hero=1", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { identify, titles } = require("../src/services/titles");
  const heroCalls = [];
  treeCache.set(95, [{ name: "Untranslated.2025.mkv", path: "Untranslated.2025.mkv", type: "file", size: 2_000_000_000 }]);
  t.after(() => treeCache.delete(95));
  identify({ magnetId: 95, tmdbId: 9501, kind: "movie", name: "Untranslated (2025)", year: 2025 });
  titles.items["tmdb:movie:9501"] = {
    title: "Untranslated", origTitle: "Untranslated", kind: "movie", year: 2025, updatedAt: Date.now()
  };
  t.mock.method(axios, "get", async (url, { params }) => {
    if (url.endsWith("/movie/9501") || url.endsWith("/movie/9501/images")) {
      heroCalls.push(url);
      return { data: { id: 9501, title: "Untranslated", poster_path: "/ru-localized.jpg", genres: [] } };
    }
    if (url.endsWith("/search/multi")) {
      assert.equal(params.language, undefined);
      return { data: { results: [{
        id: 9501, media_type: "movie", title: "Untranslated", original_title: "Untranslated",
        release_date: "2025-05-01", poster_path: "/orig.jpg", vote_count: 50
      }] } };
    }
    if (url.endsWith("/movie/9501/translations")) return { data: { translations: [] } };
    assert.fail(`Unexpected TMDB request ${url}`);
  });
  const tile = await searchPoster("Untranslated (2025)", { magnetId: 95 });
  assert.equal(tile.tid, "tmdb:movie:9501");
  assert.equal(tile.poster, "/api/poster/img/w500/orig.jpg");
  assert.equal(tile.title_ru, null);
  assert.deepEqual(heroCalls, []);
});

test("searchPoster uses the saved TMDB ID when search prefers a namesake", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { identify } = require("../src/services/titles");
  const name = "Namesake.2020.mkv";
  let unavailable = true;
  treeCache.set(98, [{ name, path: name, type: "file", size: 2_000_000_000 }]);
  t.after(() => treeCache.delete(98));
  identify({ magnetId: 98, tmdbId: 9801, kind: "movie", name });
  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/search/multi")) return { data: { results: [{
      id: 9802, media_type: "movie", title: "Namesake", original_title: "Namesake",
      release_date: "2020-05-01", poster_path: "/wrong.jpg", vote_count: 500
    }] } };
    if (url.endsWith("/9802/translations")) return { data: { translations: [] } };
    if (url.endsWith("/movie/9801") && unavailable) throw Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
    if (url.endsWith("/movie/9801")) return { data: {
      id: 9801, title: "Namesake", release_date: "2020-11-28", poster_path: "/saved.jpg"
    } };
    if (url.endsWith("/movie/9801/images")) return { data: { backdrops: [], logos: [] } };
    assert.fail(`Unexpected TMDB request ${url}`);
  });
  assert.deepEqual(await searchPoster("Namesake (2020)", { magnetId: 98 }), {
    poster: null, tid: "tmdb:movie:9801", lookupUnavailable: true
  });
  unavailable = false;
  const tile = await searchPoster("Namesake (2020)", { magnetId: 98 });
  assert.equal(tile.tid, "tmdb:movie:9801");
  assert.equal(tile.poster, "/api/poster/img/w500/saved.jpg");
});

test("collection poster lookup prefers numeric titles and falls back for numbered files", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const started = Date.now();
  let now = started;
  t.mock.method(Date, "now", () => now);
  const candidates = [
    { id: 871, title: "2 Fast 2 Furious", release_date: "2003-06-06" },
    { id: 872, title: "8-Bit Christmas", release_date: "2021-11-24" },
    { id: 873, title: "Movie", release_date: "2001-02-01" },
    { id: 874, title: "Bit Movie", release_date: "2001-01-02", vote_count: 70 },
    { id: 875, title: "Bit Movie", release_date: "2024-01-02", vote_count: 500 },
    { id: 876, title: "The Matrix", release_date: "1999-03-31" },
    { id: 877, title: "12 Monkeys", release_date: "1995-12-29", vote_count: 500 },
    { id: 878, title: "Monkeys", release_date: "1995-05-01", vote_count: 900 }
  ];
  let unavailable = false;
  t.mock.method(axios, "get", async (url, { params }) => {
    if (unavailable) throw new Error("TMDB unavailable");
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      const results = [...candidates].reverse().filter(movie => params.query === movie.title)
        .map(movie => ({ ...movie, media_type: "movie", poster_path: "/" + movie.id + ".jpg" }));
      return { data: { results } };
    }
    if (/\/movie\/87[1-8]$/.test(url)) return { data: { runtime: 120 } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    assert.fail("Unexpected TMDB request " + url);
  });
  const assertPart = (actual, expected) => {
    assert.equal(actual.title, expected.title);
    assert.equal(actual.year, expected.year);
    assert.equal(actual.source, expected.source);
    assert.equal(actual.edition, expected.edition ?? "default");
    assert.ok(Array.isArray(actual.posterQueries) && actual.posterQueries.length > 0);
  };
  const matrix = "01. 12.The.Matrix.1999.1080p.mkv";
  const monkeys = "01. 12.Monkeys.1995.BDRip";
  const unrelated = await searchPoster("Monkeys (1995)", { collectionPart: true });
  assert.equal(unrelated.title, "Monkeys");
  assertPart(resolvePart(monkeys), { title: "12 Monkeys", year: 1995, source: "parser" });
  unavailable = true;
  await assert.rejects(searchPoster(monkeys, { collectionPart: true }), { status: 502 });
  unavailable = false;

  for (const [file, movie] of [
    ["2.Fast.2.Furious.2003.mkv", candidates[0]],
    ["8-Bit.Christmas.2021.1080p.WEB-DL.mkv", candidates[1]],
    ["1.Movie.2001.1080p.mkv", candidates[2]],
    ["1-Movie (2001).mkv", candidates[2]],
    ["01. 1.Movie.2001.1080p.mkv", candidates[2]],
    ["1-Bit.Movie.2001.1080p.mkv", candidates[3]],
    ["01. 12.The.Matrix.1999.1080p.mkv", candidates[5]],
    ["01. 0_The.Matrix.1999.1080p.mkv", candidates[5]],
    ["01. 12-Movie.2001.1080p.mkv", candidates[2]],
    ["01. 12.Monkeys.1995.BDRip", candidates[6]],
    ["12.Monkeys.1995.BDRip", candidates[6]]
  ]) {
    const poster = await searchPoster(file, { collectionPart: true });
    assert.equal(poster.poster, "/api/poster/img/w500/" + movie.id + ".jpg");
    assertPart(resolvePart(file), {
      title: movie.title, year: Number(movie.release_date.slice(0, 4)), source: "tmdb"
    });
  }

  now = started + 25 * 60 * 60 * 1000;
  unavailable = true;
  assertPart(resolvePart(matrix), { title: "The Matrix", year: 1999, source: "tmdb" });
  assertPart(resolvePart(monkeys), { title: "12 Monkeys", year: 1995, source: "tmdb" });

  const cachedMatrix = await searchPoster(matrix, { collectionPart: true });
  assert.equal(cachedMatrix.poster, "/api/poster/img/w500/876.jpg");
  assert.equal(cachedMatrix.runtime, 120);
  assert.equal(cachedMatrix.lookupUnavailable, true);
  assert.equal((await searchPoster(monkeys, { collectionPart: true })).poster, "/api/poster/img/w500/877.jpg");

  const hour = 60 * 60 * 1000;
  now = started + (7 * 24 - 1) * hour;
  unavailable = false;
  const lateHero = await searchPoster(matrix, { collectionPart: true, hero: true });
  assert.equal(lateHero.poster, "/api/poster/img/w500/876.jpg");
  assert.equal(lateHero.runtime, 120);

  unavailable = true;
  now += hour;
  await assert.rejects(searchPoster(matrix, { collectionPart: true }), { status: 502 });
  await assert.rejects(searchPoster(matrix, { collectionPart: true, hero: true }), { status: 502 });
  assertPart(resolvePart(matrix), { title: "12 The Matrix", year: 1999, source: "parser" });
});

test("a preferred collection result retires the old fallback even if the new result cannot be cached", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const file = "01. 12.Monkeys.1997.BDRip";
  let now = Date.now();
  let preferred = false;
  let unavailable = false;
  t.mock.method(Date, "now", () => now);
  t.mock.method(axios, "get", async (url, { params }) => {
    if (unavailable) throw new Error("TMDB unavailable");
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      if (preferred && /\p{Script=Cyrillic}/u.test(params.query)) throw new Error("TMDB alternate lookup unavailable");
      const id = preferred && params.query === "12 Monkeys" ? 889 : params.query === "Monkeys" ? 890 : null;
      const title = id === 889 ? "12 Monkeys" : "Monkeys";
      return { data: { results: id ? [{ id, media_type: "movie", title, original_title: title,
        release_date: "1997-01-01", vote_count: id === 889 ? 10 : 100, poster_path: "/" + id + ".jpg" }] : [] } };
    }
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (/\/movie\/(?:889|890)$/.test(url)) return { data: { runtime: 120 } };
    assert.fail("Unexpected TMDB request " + url);
  });
  assert.equal((await searchPoster(file, { collectionPart: true })).title, "Monkeys");
  now += 25 * 60 * 60 * 1000;
  preferred = true;
  assert.equal((await searchPoster(file, { collectionPart: true })).title, "12 Monkeys");
  assert.equal(resolvePart(file).title, "12 Monkeys");
  assert.equal(resolvePart(file).year, 1997);
  assert.equal(resolvePart(file).source, "parser");
  unavailable = true;
  await assert.rejects(searchPoster(file, { collectionPart: true }), { status: 502 });
});

test("collection search keeps an exact numeric match when its translation is unavailable", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const { resolveTid, titles } = require("../src/services/titles");
  const file = "02. 12.Monkeys.1996.BDRip.mkv";
  const magnetId = 887;
  const files = [file, "01 - Brazil (1985).mkv"].map(name => ({
    name, path: name, type: "file", size: 800_000_000
  }));
  t.mock.method(require("../src/services/library"), "watchMagnet", id =>
    id === magnetId ? { id, name: "Terry Gilliam Collection", files } : null
  );
  const options = { collectionPart: true, hero: true, magnetId };
  const hour = 60 * 60 * 1000;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let exactAvailable = false;
  let translationsAvailable = false;
  let unavailable = false;
  let searches = 0;
  let exactDetails = 0;
  t.mock.method(axios, "get", async (url, { params }) => {
    if (unavailable) throw new Error("TMDB unavailable");
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      searches++;
      const id = params.query === "12 Monkeys" && exactAvailable ? 887
        : params.query === "Monkeys" ? 888 : null;
      const title = id === 887 ? "12 Monkeys" : "Monkeys";
      return { data: { results: id ? [{ id, media_type: "movie", title, original_title: title,
        release_date: "1996-12-29", vote_count: 500, poster_path: "/" + id + ".jpg" }] : [] } };
    }
    if (url.endsWith("/887/translations")) {
      if (!translationsAvailable) throw new Error("TMDB translations unavailable");
      return { data: { translations: [{ iso_639_1: "ru", data: { title: "Двенадцать обезьян" } }] } };
    }
    if (url.endsWith("/888/translations")) return { data: { translations: [] } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    if (/\/movie\/88[78]$/.test(url)) {
      if (url.endsWith("/887")) exactDetails++;
      return { data: { runtime: 120, credits: {}, production_countries: [] } };
    }
    assert.fail("Unexpected TMDB request " + url);
  });
  assert.equal((await searchPoster(file, { collectionPart: true })).title, "Monkeys");

  now += 25 * hour;
  exactAvailable = true;
  const exact = await searchPoster(file, options);
  assert.equal(resolveTid(rawTid("12 Monkeys (1996)", true)), "tmdb:movie:887");
  assert.equal(titles.items[exact.tid].title_ru, undefined);
  assert.equal(exact.poster, "/api/poster/img/w500/887.jpg");
  assert.equal(exact.lookupUnavailable, true);
  assert.equal(resolvePart(file).title, "12 Monkeys");
  assert.equal(resolvePart(file).year, 1996);
  assert.equal(resolvePart(file).source, "tmdb");

  unavailable = true;
  assert.equal((await searchPoster(file, { collectionPart: true, hero: true })).poster, exact.poster);

  unavailable = false;
  translationsAvailable = true;
  now += hour;
  const searchesBefore = searches;
  const translated = await searchPoster(file, options);
  assert.equal(translated.title_ru, "Двенадцать обезьян");
  assert.equal(translated.runtime, 120);
  assert.equal(titles.items[exact.tid].title_ru, "Двенадцать обезьян");
  assert.equal(searches, searchesBefore);
  assert.equal(exactDetails, 1);
  assert.equal(resolvePart(file).title, "Двенадцать обезьян");
  assert.equal(resolvePart(file).year, 1996);
  assert.equal(resolvePart(file).source, "tmdb");

  now += (7 * 24 - 1) * hour;
  unavailable = true;
  await assert.rejects(searchPoster(file, { collectionPart: true, hero: true }), { status: 502 });
});

test("rejecting AI keeps a TMDB link verified by the transliterated release name", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolveTid, titles } = require("../src/services/titles");
  const name = "Brat.1997.mkv";
  const magnet = { id: 99, name, files: [{ name, path: name, type: "file", size: 2_000_000_000 }] };
  const library = require("../src/services/library");
  t.mock.method(library, "watchMagnet", id => Number(id) === magnet.id ? magnet : null);
  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      return { data: { results: params.query === "Брат" ? [{
        id: 9901, media_type: "movie", title: "Brother", original_title: "Брат", original_language: "ru",
        release_date: "1997-12-12", poster_path: "/brat.jpg", vote_count: 100
      }] : [] } };
    }
    if (url.endsWith("/9901/translations")) return { data: { translations: [] } };
    assert.fail("Unexpected TMDB request " + url);
  });
  await searchPoster("Brat (1997)", { magnetId: magnet.id });
  assert.equal(resolveTid("magnet:99"), "tmdb:movie:9901");
  assert.equal(titles.items["tmdb:movie:9901"].originalLanguage, "ru");
  ai.decide(magnet, true);
  assert.equal(resolveTid("magnet:99"), "tmdb:movie:9901");
  ai.decide(magnet, false);
  assert.equal(resolveTid("magnet:99"), "tmdb:movie:9901");
});

test("poster request cannot bind an old title after an AI decision", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolveTid } = require("../src/services/titles");
  const library = require("../src/services/library");
  const name = "Old.Race.Title.2024.mkv";
  const magnet = { id: 100, name, files: [{ path: name, type: "file" }] };
  t.mock.method(library, "watchMagnet", id => Number(id) === magnet.id ? magnet : null);
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/search/multi")) {
      started.resolve();
      return reply.promise;
    }
    if (url.endsWith("/9900/translations")) return { data: { translations: [] } };
    assert.fail("Unexpected TMDB request " + url);
  });
  const pending = searchPoster("Old Race Title (2024)", { magnetId: 100 });
  await started.promise;
  const accepted = ai.decide(magnet, true);
  assert.equal(accepted.status, "accepted");
  reply.resolve({ data: { results: [{ id: 9900, media_type: "movie", title: "Old Race Title",
    original_title: "Old Race Title", release_date: "2024-01-01", poster_path: "/old.jpg", vote_count: 100 }] } });
  assert.equal((await pending).lookupUnavailable, true);
  assert.equal(resolveTid("magnet:100"), "cid:" + accepted.canonical_id);
});

test("searchPoster backfills title_ru for legacy tmdb entries without hero=1", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { identify, titles } = require("../src/services/titles");
  treeCache.set(96, [{ name: "Arrival.2016.mkv", path: "Arrival.2016.mkv", type: "file", size: 2_000_000_000 }]);
  t.after(() => treeCache.delete(96));
  identify({ magnetId: 96, tmdbId: 9601, kind: "movie", name: "Прибытие / Arrival (2016)", year: 2016 });
  titles.items["tmdb:movie:9601"] = {
    title: "Прибытие", origTitle: "Arrival", kind: "movie", year: 2016, updatedAt: Date.now()
  };
  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/search/multi")) {
      return { data: { results: [{
        id: 9601, media_type: "movie", title: "Arrival", original_title: "Arrival",
        release_date: "2016-11-11", poster_path: "/arrival9601.jpg", vote_count: 100
      }] } };
    }
    if (url.endsWith("/movie/9601/translations")) {
      return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Прибытие (TMDB)" } }] } };
    }
    assert.fail(`Unexpected TMDB request ${url}`);
  });
  const tile = await searchPoster("Arrival (2016)", { magnetId: 96 });
  assert.equal(tile.tid, "tmdb:movie:9601");
  assert.equal(tile.title_ru, "Прибытие (TMDB)");
  assert.equal(titles.items["tmdb:movie:9601"].title_ru, "Прибытие (TMDB)");
});

test("accepting AI title unlinks conflicting same-year TMDB alias and reloads poster/hero", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { identify, resolveTid, titles } = require("../src/services/titles");
  const library = require("../src/services/library");
  const magnet = {
    id: 97,
    name: "Mislabeled.Release.2024.1080p.mkv",
    files: [{ name: "Mislabeled.Release.2024.1080p.mkv", path: "Mislabeled.Release.2024.1080p.mkv", type: "file", size: 2_000_000_000 }]
  };
  treeCache.set(97, magnet.files);
  t.after(() => treeCache.delete(97));

  // Previously misidentified as a different movie from the same year.
  identify({ magnetId: 97, tmdbId: 9700, kind: "movie", name: "Wrong Movie (2024)", year: 2024, skipRaw: true });
  titles.items["tmdb:movie:9700"] = {
    title: "Неверный фильм", origTitle: "Wrong Movie", kind: "movie", year: 2024, updatedAt: Date.now()
  };
  assert.equal(resolveTid("magnet:97"), "tmdb:movie:9700");

  // AI suggests the actual movie (same year 2024) and owner accepts it.
  const decided = ai.decide(magnet, true);
  assert.equal(decided.status, "accepted");
  assert.equal(resolveTid("magnet:97"), "cid:" + decided.canonical_id);
  assert.equal(library.magnetTid({ ...magnet, tid: "tmdb:movie:9700" }, decided), "cid:" + decided.canonical_id);
  const oldSnapshot = { ...magnet, tid: "cid:" + decided.canonical_id };

  // Subsequent poster/hero request searches TMDB for the new AI title instead of returning the old wrong TMDB ID.
  t.mock.method(axios, "get", async (url, { params }) => {
    if (url.endsWith("/search/multi")) {
      return {
        data: {
          results: params.query.toLowerCase().includes("right movie")
            ? [{
              id: 9701, media_type: "movie", title: "Right Movie", original_title: "Right Movie",
              release_date: "2024-05-10", poster_path: "/right9701.jpg", backdrop_path: "/bg9701.jpg",
              overview: "Right overview", vote_average: 8.2, vote_count: 150
            }]
            : []
        }
      };
    }
    if (url.endsWith("/movie/9701/translations")) {
      return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Правильный фильм" } }] } };
    }
    if (url.endsWith("/movie/9701")) {
      return { data: { id: 9701, overview: "Описание правильного фильма", runtime: 124, credits: { cast: [], crew: [] }, production_countries: [] } };
    }
    if (url.endsWith("/movie/9701/images")) {
      return { data: { backdrops: [], logos: [] } };
    }
    assert.fail(`Unexpected TMDB request ${url}`);
  });

  const result = await searchPoster("Right Movie (2024)", { magnetId: 97, hero: true });
  assert.equal(result.tid, "tmdb:movie:9701");
  assert.equal(result.poster, "/api/poster/img/w500/right9701.jpg");
  assert.equal(result.overview, "Описание правильного фильма");
  assert.equal(resolveTid("magnet:97"), "tmdb:movie:9701");

  // Store progress while the AI result is still accepted, as an older device would.
  const sync = require("../src/services/sync");
  const owner = "u_207001";
  const fileKey = "97|" + magnet.files[0].path;
  const now = Date.now();
  assert.equal(sync.apply(owner, { watch: [{ key: fileKey, pos: 20, at: now - 1000, cid: decided.canonical_id }] }, now).watch, 1);

  // A raw alias written before this fix must not reattach the rejected movie.
  identify({ magnetId: 97, name: magnet.name, kind: "movie", year: 2024 });
  assert.equal(resolveTid(rawTid(magnet.name)), "tmdb:movie:9701");
  const rejected = ai.decide(magnet, false);
  assert.equal(rejected.status, "rejected");
  assert.equal(resolveTid(rawTid(magnet.name)), rawTid(magnet.name));
  const tid = resolveTid(identify({ magnetId: 97, name: magnet.name, kind: "movie", year: 2024 }));
  assert.equal(tid, "magnet:97");
  const { resolveRelease } = require("../src/services/title-resolver");
  const meta = resolveRelease({ ...magnet, tid, ai: rejected, kind: "movie" });
  assert.equal(meta.title, "Mislabeled Release");
  assert.equal(meta.source, "parser");
  assert.equal(resolveTid("cid:" + decided.canonical_id), "tmdb:movie:9701");
  assert.equal(library.magnetTid(oldSnapshot, rejected), "magnet:97");
  assert.equal(library.magnetTid({ ...magnet, tid: "tmdb:movie:9701" }, rejected), "magnet:97");
  // The next sync upload omits the CID, so sync reuses the saved value.
  assert.equal(sync.apply(owner, { watch: [{ key: fileKey, pos: 30, at: now }] }, now).watch, 1);
  assert.equal(resolveTid("magnet:97"), "magnet:97");
  const { roomFileTid } = require("../src/services/watch-titles");
  const roomFile = { key: fileKey, canonical_id: decided.canonical_id };
  assert.equal(roomFileTid(roomFile), "magnet:97");

  t.mock.method(globalThis, "fetch", async () => ({
    ok: true, status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify({
        items: [{ n: 1, base: "Mislabeled Release", original: "Mislabeled Release", year: 2024, kind: "movie" }]
      }) }] } }]
    })
  }));
  const forced = await ai.suggest(magnet, owner, now + 1000, { force: true, noCooldown: true });
  assert.equal(forced.aiTitle.status, "suggested");
  assert.notEqual(forced.aiTitle.canonical_id, decided.canonical_id);
  assert.equal(roomFileTid(roomFile), "magnet:97");
  assert.equal(roomFileTid({ key: fileKey }), "magnet:97");
  assert.equal(sync.apply(owner, { watch: [{ key: fileKey, pos: 40, at: now + 1000 }] }, now + 1000).watch, 1);
  assert.equal(resolveTid("magnet:97"), "magnet:97");
  const replacement = ai.decide(magnet, true);
  const { watchIdentity } = require("../src/services/watch-titles");
  assert.equal(watchIdentity(fileKey, decided.canonical_id).tid, "cid:" + replacement.canonical_id);
  assert.equal(roomFileTid(roomFile), "cid:" + replacement.canonical_id);
});

test("collection cache reconciles separate higher-priority matches and clears stale confirmed hits on fresh miss", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const numbered = "03. 12.Monkeys.1997.BDRip";
  const standalone = "12.Monkeys.1997.BDRip";
  const hour = 60 * 60 * 1000;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);

  let mode = "fallback_only";
  t.mock.method(axios, "get", async (url, { params }) => {
    if (mode === "unavailable") throw new Error("TMDB unavailable");
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      let match = null;
      if (params.query === "12 Monkeys" && mode === "exact") {
        match = { id: 891, media_type: "movie", title: "12 Monkeys", original_title: "12 Monkeys", release_date: "1997-12-29", vote_count: 500, poster_path: "/891.jpg" };
      } else if (params.query === "Monkeys" && (mode === "fallback_only" || mode === "exact")) {
        match = { id: 892, media_type: "movie", title: "Monkeys", original_title: "Monkeys", release_date: "1997-05-01", vote_count: 900, poster_path: "/892.jpg" };
      }
      return { data: { results: match ? [match] : [] } };
    }
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    if (/\/movie\/89[12]$/.test(url)) return { data: { runtime: 120 } };
    assert.fail("Unexpected TMDB request " + url);
  });

  // 1. Numbered file initially falls back to "Monkeys" and records it in collectionResultCache.
  assert.equal((await searchPoster(numbered, { collectionPart: true })).title, "Monkeys");
  assert.equal(resolvePart(numbered).title, "Monkeys");
  assert.equal(resolvePart(numbered).source, "tmdb");

  // 2. After the primary miss expires, a separate standalone query finds "12 Monkeys".
  now += 25 * hour;
  mode = "exact";
  assert.equal((await searchPoster(standalone, { collectionPart: true })).title, "12 Monkeys");
  assert.equal(resolvePart(numbered).title, "12 Monkeys");
  assert.equal(resolvePart(numbered).source, "tmdb");

  // While the standalone hit is fresh, the numbered file resolves to "12 Monkeys" even when TMDB is unavailable,
  // and does not regress to the superseded "Monkeys" fallback.
  now += 6 * 24 * hour;
  mode = "unavailable";
  assert.equal(resolvePart(numbered).title, "12 Monkeys");
  assert.equal(resolvePart(numbered).source, "tmdb");
  const offline = await searchPoster(numbered, { collectionPart: true });
  assert.equal(offline.title, "12 Monkeys");

  // 3. After the confirmed hit expires, a fresh miss clears the old confirmed poster.
  now += 25 * hour;
  mode = "all_miss";
  const missed = await searchPoster(numbered, { collectionPart: true });
  assert.equal(missed.poster, null);
  assert.equal(resolvePart(numbered).title, "12 Monkeys");
  assert.equal(resolvePart(numbered).source, "parser");
});

test("separate higher-priority match invalidates stale fallback even when cyrillic fallback fails", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const numbered = "04. 12.Monkeys.1998.BDRip";
  const standalone = "12.Monkeys.1998.BDRip";
  const hour = 60 * 60 * 1000;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);

  let mode = "fallback_only";
  t.mock.method(axios, "get", async (url, { params }) => {
    if (mode === "unavailable") throw new Error("TMDB unavailable");
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      if (mode === "weak_exact_cyrillic_fail") {
        if (params.query === "12 Monkeys") {
          return { data: { results: [{ id: 895, media_type: "movie", title: "12 Monkeys", original_title: "12 Monkeys", release_date: "1998-12-29", vote_count: 10, poster_path: "/895.jpg" }] } };
        }
        if (/[\u0400-\u04FF]/.test(params.query)) throw new Error("TMDB cyrillic fallback failed");
        return { data: { results: [] } };
      }
      if (params.query === "Monkeys" && mode === "fallback_only") {
        return { data: { results: [{ id: 896, media_type: "movie", title: "Monkeys", original_title: "Monkeys", release_date: "1998-05-01", vote_count: 900, poster_path: "/896.jpg" }] } };
      }
      return { data: { results: [] } };
    }
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    if (/\/movie\/89[56]$/.test(url)) return { data: { runtime: 120 } };
    assert.fail("Unexpected TMDB request " + url);
  });

  // 1. Numbered file falls back to "Monkeys" and stores it in collectionResultCache.
  assert.equal((await searchPoster(numbered, { collectionPart: true })).title, "Monkeys");
  assert.equal(resolvePart(numbered).title, "Monkeys");
  assert.equal(resolvePart(numbered).source, "tmdb");

  // 2. Separate search finds weak-vote "12 Monkeys", but cyrillic fallback fails -> not cached, yet stale "Monkeys" must be cleared.
  now += 25 * hour;
  mode = "weak_exact_cyrillic_fail";
  assert.equal((await searchPoster(standalone, { collectionPart: true })).title, "12 Monkeys");
  assert.equal(resolvePart(numbered).title, "12 Monkeys");
  assert.equal(resolvePart(numbered).source, "parser");

  // 3. When TMDB is unavailable, the numbered file must not return the stale "Monkeys" fallback.
  mode = "unavailable";
  await assert.rejects(searchPoster(numbered, { collectionPart: true }), { status: 502 });
});

test("resolveRelease and resolvePart prefer TMDB title_ru over AI while preserving Russian AI fallback and edition", () => {
  const { resolveRelease, resolvePart, buildPosterQueries } = require("../src/services/title-resolver");
  const { titles } = require("../src/services/titles");

  titles.items["tmdb:movie:77701"] = {
    title: "Dune",
    title_ru: "Дюна (TMDB)",
    origTitle: "Dune",
    kind: "movie",
    year: 2021,
    updatedAt: Date.now()
  };
  const withRu = resolveRelease({
    name: "Dune.2021.mkv",
    tid: "tmdb:movie:77701",
    ai: { status: "accepted", base: "Дюна (ИИ)", original: "Dune", year: 2021, kind: "movie", edition: "extended" },
    collection: false,
    kind: "movie",
    year: 2021
  });
  assert.equal(withRu.title, "Дюна (TMDB)");
  assert.equal(withRu.original, "Dune");
  assert.equal(withRu.edition, "extended");
  assert.equal(withRu.source, "tmdb");

  titles.items["tmdb:movie:77702"] = {
    title: "Unknown Film",
    origTitle: "Unknown Film",
    kind: "movie",
    year: 2022,
    updatedAt: Date.now()
  };
  const withoutRu = resolveRelease({
    name: "Unknown.Film.2022.mkv",
    tid: "tmdb:movie:77702",
    ai: { status: "accepted", base: "Неизвестный фильм", original: "Unknown Film", year: 2022, kind: "movie", edition: "directors_cut" },
    collection: false,
    kind: "movie",
    year: 2022
  });
  assert.equal(withoutRu.title, "Неизвестный фильм");
  assert.equal(withoutRu.edition, "directors_cut");
  assert.equal(withoutRu.source, "ai");

  assert.deepEqual(
    buildPosterQueries({ candidates: ["Title 2.1"], parsedQueries: [], year: 2020 }),
    ["Title 2.1 (2020)", "Title 2 (2020)"]
  );
  assert.deepEqual(
    buildPosterQueries({ candidates: ["Title 2.1"], parsedQueries: [], year: null }),
    ["Title 2.1"]
  );
  assert.deepEqual(
    buildPosterQueries({ candidates: ["Apocalypse Now Redux"], parsedQueries: [], year: 1979 }),
    ["Apocalypse Now (1979)", "Apocalypse Now Redux (1979)"]
  );

  // Two releases with different cuts share TMDB ID but keep distinct edition and canonical_id.
  const theatrical = ai.canonicalIdOf({ kind: "movie", original: "Blade Runner", year: 1982, edition: "theatrical" });
  const directorsCut = ai.canonicalIdOf({ kind: "movie", original: "Blade Runner", year: 1982, edition: "directors_cut" });
  assert.notEqual(theatrical, directorsCut);
  assert.equal(resolvePart("Blade.Runner.1982.Final.Cut.mkv").edition, "directors_cut");
});

test("legacy AI cache (Spider-Man 2.1, Apocalypse Now Redux) matches TMDB, keeps links, and unifies collection cuts", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const { identify, resolveTid, unlinkMagnet, titles } = require("../src/services/titles");
  const library = require("../src/services/library");

  const spiderKey = "e".repeat(40);
  const apocKey = "f".repeat(40);
  const spiderName = "Spider-Man.2.1.2004.mkv";
  const apocName = "Apocalypse.Now.Redux.1979.mkv";
  const spiderMagnet = { id: 201, name: spiderName, files: [{ name: spiderName, path: spiderName, type: "file", size: 4_000_000_000 }] };
  const apocMagnet = { id: 202, name: apocName, files: [{ name: apocName, path: apocName, type: "file", size: 4_000_000_000 }] };
  ai._load({
    r: {
      [spiderKey]: { status: "accepted", base: "Человек-паук 2.1", original: "Spider-Man 2.1", year: 2004, kind: "movie", edition: "extended", v: 8, at: 1 },
      [apocKey]: { status: "accepted", base: "Апокалипсис сегодня Redux", original: "Apocalypse Now Redux", year: 1979, kind: "movie", edition: "default", v: 8, at: 1 }
    },
    i: { 201: spiderKey, 202: apocKey }
  });
  t.mock.method(library, "watchMagnet", id => Number(id) === 201 ? spiderMagnet : Number(id) === 202 ? apocMagnet : null);
  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      if (params.query === "Spider-Man 2") {
        return { data: { results: [{ id: 55702, media_type: "movie", title: "Spider-Man 2", original_title: "Spider-Man 2", release_date: "2004-06-25", poster_path: "/sm2.jpg", vote_count: 5000 }] } };
      }
      if (params.query === "Apocalypse Now") {
        return { data: { results: [{ id: 28079, media_type: "movie", title: "Apocalypse Now", original_title: "Apocalypse Now", release_date: "1979-08-15", poster_path: "/apoc.jpg", vote_count: 5000 }] } };
      }
      return { data: { results: [] } };
    }
    if (url.endsWith("/55702/translations")) return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Человек-паук 2" } }] } };
    if (url.endsWith("/28079/translations")) return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Апокалипсис сегодня" } }] } };
    if (/\/movie\/(?:55702|28079)$/.test(url)) return { data: { runtime: 127 } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    assert.fail("Unexpected TMDB request " + url);
  });

  // Single-movie releases link through canLink without rejecting legacy AI cache.
  const smPoster = await searchPoster("Spider-Man 2.1 (2004)", { magnetId: 201 });
  assert.equal(smPoster.tid, "tmdb:movie:55702");
  assert.equal(resolveTid("magnet:201"), "tmdb:movie:55702");
  assert.equal(unlinkMagnet(201, ai.resultFor(201, { link: false })), false);

  const apocPoster = await searchPoster("Apocalypse Now Redux (1979)", { magnetId: 202 });
  assert.equal(apocPoster.tid, "tmdb:movie:28079");
  assert.equal(resolveTid("magnet:202"), "tmdb:movie:28079");
  assert.equal(unlinkMagnet(202, ai.resultFor(202, { link: false })), false);

  // Two versions of the same film in a collection resolve to the same TMDB title and different editions.
  const partRes = await searchPoster("Spider-Man 2.1 (2004)", { collectionPart: true });
  assert.equal(partRes.title, "Человек-паук 2");
  const defaultCut = resolvePart("Spider-Man.2.2004.mkv", { base: "Человек-паук 2", original: "Spider-Man 2", year: 2004, edition: "default" });
  const extendedCut = resolvePart("Spider-Man.2.1.2004.mkv", { base: "Человек-паук 2.1", original: "Spider-Man 2.1", year: 2004, edition: "extended" });
  assert.equal(defaultCut.title, "Человек-паук 2");
  assert.equal(defaultCut.source, "tmdb");
  assert.equal(defaultCut.edition, "default");
  assert.equal(extendedCut.title, "Человек-паук 2");
  assert.equal(extendedCut.source, "tmdb");
  assert.equal(extendedCut.edition, "extended");
  assert.ok(extendedCut.posterQueries.includes("Spider-Man 2 (2004)"));

  // Explicit check that tmdbConflictsWithAi allows legacy Spider-Man 2.1 when year is present.
  identify({ magnetId: 203, tmdbId: 55702, kind: "movie", name: "Spider-Man 2 (2004)", year: 2004 });
  assert.equal(titles.items["tmdb:movie:55702"].title_ru, "Человек-паук 2");
  assert.equal(unlinkMagnet(203, { base: "Человек-паук 2.1", original: "Spider-Man 2.1", year: 2004, kind: "movie", edition: "extended" }), false);

  // resolvePart keeps parsed Russian title when TMDB has no Russian translation (matching resolveRelease).
  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url) && params.query === "Indie Film") {
      return { data: { results: [{ id: 88801, media_type: "movie", title: "Indie Film", original_title: "Indie Film", release_date: "2023-05-01", poster_path: "/indie.jpg", vote_count: 100 }] } };
    }
    if (url.endsWith("/88801/translations")) return { data: { translations: [] } };
    if (url.endsWith("/movie/88801")) return { data: {} };
    return { data: { results: [] } };
  });
  await searchPoster("Инди-фильм / Indie Film (2023).mkv", { collectionPart: true });
  const ruPart = resolvePart("Инди-фильм / Indie Film (2023).mkv");
  assert.equal(ruPart.title, "Инди-фильм");
  assert.equal(ruPart.source, "parser");
});

test("collection posters use individual titles from branded files and accepted AI", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const release = "Киновселенная Марвел: Коллекция / Marvel Cinematic Universe: Collection (2008-2025)";
  const films = [
    { number: 4, title: "Тор", original: "Thor", year: 2011 },
    { number: 12, title: "Человек-муравей", original: "Ant-Man", year: 2015 },
    { number: 36, title: "Громовержцы*", original: "Thunderbolts*", year: 2025 }
  ];
  t.mock.method(axios, "get", async (url, { params } = {}) => {
    if (url.endsWith("/search/multi")) {
      const film = films.find(item => item.original === params.query);
      return { data: { results: film ? [{
        id: 9200 + film.number, media_type: "movie", title: film.title, original_title: film.original,
        release_date: `${film.year}-01-01`, poster_path: `/marvel-${film.number}.jpg`
      }] : [] } };
    }
    if (url.endsWith("/translations")) {
      const film = films.find(item => url.endsWith(`/${9200 + item.number}/translations`));
      return { data: { translations: [{ iso_639_1: "ru", data: { title: film.title } }] } };
    }
    return { data: {} };
  });
  for (const { number, title, original, year } of films) {
    const branded = `Marvel Cinematic Universe: ${title} ${original}`;
    const path = `${String(number).padStart(2, "0")}. ${branded} (${year}).mkv`;
    const raw = resolvePart(path, null, release);
    assert.equal(raw.title, title);
    assert.deepEqual(raw.posterQueries, [`${original} (${year})`, `${title} (${year})`]);

    const ai = resolvePart(path, { base: branded, original: `Marvel Cinematic Universe: ${original}`, year }, release);
    assert.equal(ai.title, title);
    assert.deepEqual(ai.posterQueries, raw.posterQueries);
    const fromFile = await searchPoster(path, { collectionPart: true });
    const fromAi = await searchPoster(ai.posterQueries[0], { collectionPart: true });
    assert.equal(fromFile.poster, `/api/poster/img/w500/marvel-${number}.jpg`);
    assert.equal(fromAi.poster, fromFile.poster);
    assert.equal(fromFile.year, String(year));
    assert.equal(resolvePart(path, null, release).source, "tmdb");
  }
  const sequel = resolvePart("07. Captain America: The Winter Soldier (2014).mkv", null, release);
  assert.deepEqual(sequel.posterQueries, ["Captain America: The Winter Soldier (2014)"]);
});

test("numbered bilingual collection files resolve single-word English titles before AI alternatives", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const library = require("../src/services/library");
  const name = "Marvel Cinematic Universe Collection";
  const films = [
    { number: "04", title: "Тор", original: "Thor", year: 2011 },
    { number: "12", title: "Человек-муравей", original: "Ant-Man", year: 2015 },
    { number: "26", title: "Вечные", original: "Eternals", year: 2021 },
    { number: "36", title: "Громовержцы", original: "Thunderbolts", year: 2025 }
  ].map(film => {
    const basename = `${film.number}.${film.title}.${film.original}.${film.year}.BDRip-HEVC.1080p.mkv`;
    return { ...film, name: basename, path: `${name}/${basename}`, type: "file", size: 2_000_000_000 };
  });
  const id = 9410;
  t.mock.method(library, "watchMagnet", magnetId => Number(magnetId) === id ? { id, name, files: films } : null);
  t.mock.method(axios, "get", async (url, { params } = {}) => {
    if (url.endsWith("/search/multi")) {
      const film = films.find(item => params.query === item.original);
      assert.ok(film, `Unexpected search: ${params.query}`);
      return { data: { results: [{
        id: 9400 + Number(film.number), media_type: "movie", title: film.title, original_title: film.original,
        release_date: `${film.year}-01-01`, poster_path: `/scene-${film.number}.jpg`
      }] } };
    }
    if (url.endsWith("/translations")) {
      const film = films.find(item => url.endsWith(`/${9400 + Number(item.number)}/translations`));
      return { data: { translations: [{ iso_639_1: "ru", data: { title: film.title } }] } };
    }
    return { data: {} };
  });
  for (const film of films) {
    const expected = [`${film.original} (${film.year})`, `${film.title} (${film.year})`];
    const parsedMeta = resolvePart(film.path, null, name, id);
    assert.equal(parsedMeta.title, film.title);
    assert.deepEqual(parsedMeta.posterQueries, expected);
    const aiMeta = resolvePart(film.path, {
      base: film.title, original: `${film.title} ${film.original}`, year: film.year
    }, name, id);
    assert.deepEqual(aiMeta.posterQueries.slice(0, 2), expected);

    const byName = await searchPoster(film.name, { collectionPart: true, magnetId: id });
    const byAi = await searchPoster(aiMeta.posterQueries[0], { collectionPart: true });
    assert.equal(byName.poster, `/api/poster/img/w500/scene-${film.number}.jpg`);
    assert.equal(byAi.poster, byName.poster);
    assert.equal(resolvePart(film.path, null, name, id).source, "tmdb");
  }
  const outsideCollection = resolvePart("12.Человек-муравей.Ant-Man.2015.1080p.mkv", null);
  assert.notEqual(outsideCollection.posterQueries[0], "Ant-Man (2015)");
});

test("parser resolves collection parts without AI (sequel numbers, franchise+year, franchise prefix, non-English in English)", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolvePart } = require("../src/services/title-resolver");
  const library = require("../src/services/library");

  const magnet = {
    id: 301,
    name: "Джуманджи: Кинотрилогия / Jumanji: Trilogy (1995-2019) BDRip",
    files: [
      { name: "01. Джуманджи (Jumanji) (1995).mkv", path: "01. Джуманджи (Jumanji) (1995).mkv", type: "file", size: 2_000_000_000 },
      { name: "02. Зов джунглей.mkv", path: "02. Зов джунглей.mkv", type: "file", size: 2_000_000_000 },
      { name: "Jumanji.2017.BDRip.1080p.mkv", path: "Jumanji.2017.BDRip.1080p.mkv", type: "file", size: 2_000_000_000 },
      { name: "Джуманджи 3 - Новый уровень (2019).mkv", path: "Джуманджи 3 - Новый уровень (2019).mkv", type: "file", size: 2_000_000_000 }
    ]
  };
  t.mock.method(library, "watchMagnet", id => Number(id) === magnet.id ? magnet : null);
  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      if (params.query === "Jumanji" && !params.primary_release_year) {
        return {
          data: {
            results: [
              { id: 8844, media_type: "movie", title: "Jumanji", original_title: "Jumanji", release_date: "1995-12-15", poster_path: "/j1995.jpg", vote_count: 1000 },
              { id: 353486, media_type: "movie", title: "Jumanji: Welcome to the Jungle", original_title: "Jumanji: Welcome to the Jungle", release_date: "2017-12-09", poster_path: "/j2017.jpg", vote_count: 2000 }
            ]
          }
        };
      }
      if (params.query === "Джуманджи: Зов джунглей" || params.query === "Джуманджи Зов джунглей") {
        return {
          data: {
            results: [{ id: 353486, media_type: "movie", title: "Джуманджи: Зов джунглей", original_title: "Jumanji: Welcome to the Jungle", release_date: "2017-12-09", poster_path: "/j2017.jpg", vote_count: 2000 }]
          }
        };
      }
      if (params.query === "Джуманджи Новый уровень" || params.query === "Джуманджи 3 - Новый уровень") {
        return {
          data: {
            results: [{ id: 512200, media_type: "movie", title: "Джуманджи: Новый уровень", original_title: "Jumanji: The Next Level", release_date: "2019-12-04", poster_path: "/j2019.jpg", vote_count: 1800 }]
          }
        };
      }
      if (params.query === "Oldboy") {
        assert.equal(params.language, "ru-RU");
        return {
          data: {
            results: [{ id: 670, media_type: "movie", title: "Олдбой", original_title: "올드보이", original_language: "ko", release_date: "2003-11-21", poster_path: "/oldboy.jpg", vote_count: 3000 }]
          }
        };
      }
      return { data: { results: [] } };
    }
    if (url.endsWith("/8844/translations")) return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Джуманджи" } }] } };
    if (url.endsWith("/353486/translations")) return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Джуманджи: Зов джунглей" } }] } };
    if (url.endsWith("/512200/translations")) return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Джуманджи: Новый уровень" } }] } };
    if (url.endsWith("/670/translations")) return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Олдбой" } }] } };
    if (/\/movie\/(?:8844|353486|512200|670)$/.test(url)) return { data: { runtime: 110 } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    return { data: {} };
  });

  const p1 = await searchPoster("01. Джуманджи (Jumanji) (1995).mkv", { collectionPart: true, magnetId: 301 });
  assert.equal(p1.title, "Джуманджи");
  assert.equal(p1.poster, "/api/poster/img/w500/j1995.jpg");

  const p2 = await searchPoster("02. Зов джунглей.mkv", { collectionPart: true, magnetId: 301 });
  assert.equal(p2.title, "Джуманджи: Зов джунглей");
  assert.equal(p2.poster, "/api/poster/img/w500/j2017.jpg");
  const resolved2 = resolvePart("02. Зов джунглей.mkv", null, magnet.name);
  assert.equal(resolved2.title, "Джуманджи: Зов джунглей");
  assert.equal(resolved2.source, "tmdb");

  const p3 = await searchPoster("Jumanji.2017.BDRip.1080p.mkv", { collectionPart: true, magnetId: 301 });
  assert.equal(p3.title, "Джуманджи: Зов джунглей");
  assert.equal(p3.poster, "/api/poster/img/w500/j2017.jpg");

  const p4 = await searchPoster("Джуманджи 3 - Новый уровень (2019).mkv", { collectionPart: true, magnetId: 301 });
  assert.equal(p4.title, "Джуманджи: Новый уровень");
  assert.equal(p4.poster, "/api/poster/img/w500/j2019.jpg");

  const oldboy = await searchPoster("Oldboy (2003).mkv", { collectionPart: true });
  assert.equal(oldboy.title, "Олдбой");
  assert.equal(oldboy.poster, "/api/poster/img/w500/oldboy.jpg");
});

test("numbered Форсаж files with abbreviated years get distinct posters", async t => {
  const { searchPoster } = require("../src/services/posters");
  const library = require("../src/services/library");
  const id = 949921844;
  const name = "Форсаж Коллекция";
  const filenames = ["1 Форсаж 2001г. BDRip 1080p.mkv", "2 Двойной форсаж 2003г.BDRip 1080p.mkv"];
  const files = filenames.map(file => ({ name: file, path: name + "/" + file, type: "file", size: 2_000_000_000 }));
  treeCache.set(id, files);
  t.mock.method(axios, "post", async () => ({ status: 200, data: { data: { magnets: [{ id, filename: name, statusCode: 4 }] } } }));
  const [magnet] = (await library.buildLibrary()).magnets;
  t.mock.method(library, "watchMagnet", queryId => Number(queryId) === id ? magnet : null);
  assert.equal(magnet.meta.year, 2001);
  assert.equal(magnet.meta.posterQueries[0], "Форсаж (2001)");
  assert.deepEqual(magnet.files.map(({ meta }) => [meta.title, meta.year]), [["Форсаж", 2001], ["Двойной форсаж", 2003]]);

  const documentary = { id: 88001, media_type: "movie", title: "Форсаж", original_title: "Форсаж",
    original_language: "ru", poster_path: "/documentary.jpg" };
  const fast = { id: 9799, media_type: "movie", title: "Форсаж", original_title: "The Fast and the Furious",
    original_language: "en", release_date: "2001-06-22", poster_path: "/fast1.jpg" };
  const sequel = { id: 584, media_type: "movie", title: "Двойной форсаж", original_title: "2 Fast 2 Furious",
    original_language: "en", release_date: "2003-06-06", poster_path: "/fast2.jpg" };
  let includeFeature = false;
  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      if (params.query === "Форсаж") return { data: { results: includeFeature ? [documentary, fast] : [documentary] } };
      if (params.query === "Двойной форсаж") return { data: { results: [sequel] } };
      return { data: { results: [] } };
    }
    if (url.endsWith("/translations")) {
      const title = url.endsWith("/584/translations") ? sequel.title : fast.title;
      return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title } }] } };
    }
    return { data: {} };
  });

  assert.equal((await searchPoster("Форсаж")).poster, "/api/poster/img/w500/documentary.jpg");
  assert.equal((await searchPoster("Форсаж", { magnetId: id })).poster, null);
  includeFeature = true;
  const afterMissExpires = Date.now() + 2 * 24 * 60 * 60 * 1000;
  t.mock.method(Date, "now", () => afterMissExpires);
  assert.equal((await searchPoster(magnet.meta.posterQueries[0], { magnetId: id })).poster, "/api/poster/img/w500/fast1.jpg");
  const posters = [];
  for (const file of filenames) posters.push((await searchPoster(file, { collectionPart: true, magnetId: id })).poster);
  assert.deepEqual(posters, ["/api/poster/img/w500/fast1.jpg", "/api/poster/img/w500/fast2.jpg"]);
  const { parseMediaName } = require("../src/services/title-parser");
  const numericTitle = parseMediaName("Сборник/12 разгневанных мужчин 1957г.mkv", { collectionPart: true });
  assert.equal(numericTitle.title, "12 разгневанных мужчин");
  assert.equal(numericTitle.year, 1957);
  assert.equal(numericTitle.partNumber, null);
});

test("audit regressions: !year ranking, collection base queries, Vol/Part guards, parent folders, and client parity", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolveRelease } = require("../src/services/title-resolver");
  const { collectionOf, posterIdentity } = require("../src/services/watch-titles");
  const library = require("../src/services/library");

  // 1. watch-titles: Кинотрилогия strong, Сага weak, parent-folder years in filmsByYear
  assert.equal(collectionOf({
    name: "Джуманджи: Кинотрилогия",
    files: [
      { path: "Jumanji (1995)/01.mkv", size: 2_000_000_000 },
      { path: "Jumanji - Welcome to the Jungle (2017)/01.mkv", size: 2_000_000_000 }
    ]
  }), true);
  assert.equal(collectionOf({
    name: "Сага о Винланде",
    files: [
      { path: "Episode 01.mkv", size: 500_000_000 },
      { path: "Episode 02.mkv", size: 500_000_000 }
    ]
  }), false);
  assert.equal(collectionOf({
    name: "Jumanji Collection",
    files: [
      { path: "Jumanji (1995)/01.mkv", size: 2_000_000_000 },
      { path: "Jumanji - Welcome to the Jungle (2017)/02.mkv", size: 2_000_000_000 }
    ]
  }), true);

  // 2. posterIdentity recovers parent folder year/title and provides titleKeys
  const folderCollection = {
    id: 401,
    name: "Jumanji: Trilogy (1995-2019)",
    files: [
      { name: "01.mkv", path: "Jumanji (1995)/01.mkv", size: 2_000_000_000 },
      { name: "02.mkv", path: "Jumanji - Welcome to the Jungle (2017)/02.mkv", size: 2_000_000_000 }
    ]
  };
  t.mock.method(library, "watchMagnet", id => Number(id) === 401 ? folderCollection : null);
  const pid = posterIdentity("Jumanji (1995)/01.mkv", { magnetId: 401 });
  assert.equal(pid.expectedYear, 1995);
  assert.equal(pid.collection, true);
  assert.ok(pid.titleKeys instanceof Set && pid.titleKeys.size > 0);
  const unmatchedPid = posterIdentity("Jumanji: Trilogy", { magnetId: 401 });
  assert.equal(unmatchedPid.skipRaw, true);
  assert.equal(unmatchedPid.collection, true);

  // 3. resolveRelease includes cleaned collection base titles in posterQueries
  const colMeta = resolveRelease({
    name: "Jumanji: Trilogy (1995-2019)",
    tid: "magnet:401",
    collection: true,
    kind: "movie",
    year: 1995
  });
  assert.equal(colMeta.posterQueries[0], "Jumanji (1995)");
  assert.equal(colMeta.year, 1995);

  // 4. !year TMDB ranking avoids obscure "Jumanji Open World" and picks exact/popular "Jumanji"
  //    AND matchesCollectionTitle rejects Vol 2 / Part Two for bare titles and numeric prefix bypass.
  const tmdbQueries = [];
  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      tmdbQueries.push({ query: params.query, lang: params.language || null, year: params.primary_release_year || null });
      if (params.query === "AuditJumanji") {
        return { data: { results: [
          { id: 9101, media_type: "movie", title: "AuditJumanji Open World", original_title: "AuditJumanji Open World", release_date: "2024-01-01", poster_path: "/openworld.jpg", vote_count: 1, popularity: 0.5 },
          { id: 9102, media_type: "movie", title: "AuditJumanji", original_title: "AuditJumanji", release_date: "1995-12-15", poster_path: "/jumanji-real.jpg", vote_count: 10000, popularity: 40 }
        ] } };
      }
      if (params.query === "KillBillAudit") {
        return { data: { results: [
          { id: 9103, media_type: "movie", title: "KillBillAudit Vol 2", original_title: "KillBillAudit Vol 2", release_date: "2004-04-16", poster_path: "/kb2.jpg", vote_count: 9000 }
        ] } };
      }
      if (params.query === "ExactWins") {
        return { data: { results: [
          { id: 9104, media_type: "movie", title: "ExactWins: Extended Story", original_title: "ExactWins: Extended Story", release_date: "2020-05-01", poster_path: "/sub.jpg", vote_count: 9999 },
          { id: 9105, media_type: "movie", title: "ExactWins", original_title: "ExactWins", release_date: "2020-05-01", poster_path: "/exact.jpg", vote_count: 50 }
        ] } };
      }
      if (params.query === "PartTwoAudit") {
        return { data: { results: [
          { id: 9106, media_type: "movie", title: "12 PartTwoAudit", original_title: "12 PartTwoAudit", release_date: "2020-05-01", poster_path: "/bad.jpg", vote_count: 500 }
        ] } };
      }
      return { data: { results: [] } };
    }
    if (url.endsWith("/9102/translations")) {
      return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Джуманджи" } }] } };
    }
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (/\/movie\/910\d$/.test(url)) return { data: { runtime: 104 } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    return { data: {} };
  });

  const bestNoYear = await searchPoster("AuditJumanji");
  assert.equal(bestNoYear.poster, "/api/poster/img/w500/jumanji-real.jpg");
  assert.equal(bestNoYear.title_ru, "Джуманджи");

  // Vol 2 must NOT match bare query in collectionPart mode
  const kb = await searchPoster("KillBillAudit (2004).mkv", { collectionPart: true });
  assert.equal(kb.poster, null);

  // Exact match beats higher-vote subtitle match
  const exact = await searchPoster("ExactWins (2020).mkv", { collectionPart: true });
  assert.equal(exact.poster, "/api/poster/img/w500/exact.jpg");

  // Numeric prefix does not bypass /p{L}/ guard even for length >= 8
  const partTwo = await searchPoster("PartTwoAudit (2020).mkv", { collectionPart: true });
  assert.equal(partTwo.poster, null);

  // 5. Numeric basename collection part searches parent folder title first (not "01")
  const uniqueFolderCollection = {
    id: 402,
    name: "UniqueFolderSeries: Trilogy (1995-2019)",
    files: [
      { name: "01.mkv", path: "UniqueFolderFilm (1995)/01.mkv", size: 2_000_000_000 },
      { name: "02.mkv", path: "UniqueFolderFilm - Part 2 (2017)/02.mkv", size: 2_000_000_000 }
    ]
  };
  t.mock.method(library, "watchMagnet", id => Number(id) === 401 ? folderCollection : Number(id) === 402 ? uniqueFolderCollection : null);
  tmdbQueries.length = 0;
  const numeric = await searchPoster("01.mkv", { collectionPart: true, magnetId: 402 });
  assert.ok(tmdbQueries.length > 0);
  assert.ok(tmdbQueries[0].query.includes("UniqueFolderFilm"), `Expected UniqueFolderFilm first, got ${tmdbQueries[0].query}`);
  assert.equal(numeric.poster, null);

  // 6. Client parity: activity & tizen models recognize Кинотрилогия, parent-folder years, and Russian tileTitle for English collections
  for (const modPath of ["../public/activity/model", "../../tizen/js/model"]) {
    const model = require(modPath);
    const col = model.prepareItems(model.parseLibrary({
      magnets: [{
        id: 501, name: "Jumanji: Кинотрилогия", statusCode: 4,
        meta: { title: "Jumanji", kind: "collection", source: "parser", posterQueries: ["Jumanji (1995)"] },
        files: [
          { name: "01.mkv", path: "Jumanji (1995)/01.mkv", type: "file", size: 2_000_000_000 },
          { name: "02.mkv", path: "Jumanji - Welcome to the Jungle (2017)/02.mkv", type: "file", size: 2_000_000_000 }
        ]
      }]
    }))[0];
    assert.equal(model.isCollection(col.playable, col.m), true, modPath);
    assert.equal(model.collectionLabel(3, "Джуманджи: Кинотрилогия"), "Кинотрилогия", modPath);
    assert.equal(model.tileTitle(col, q => q === "Jumanji (1995)" ? "Джуманджи" : ""), "Джуманджи", modPath);

    const ruCol = model.prepareItems(model.parseLibrary({
      magnets: [{
        id: 502, name: "Джуманджи: Кинотрилогия", statusCode: 4,
        meta: { title: "Джуманджи: Кинотрилогия", kind: "collection", source: "parser", posterQueries: ["Jumanji (1995)"] },
        files: [
          { name: "01.mkv", path: "Jumanji (1995)/01.mkv", type: "file", size: 2_000_000_000 },
          { name: "02.mkv", path: "Jumanji - Welcome to the Jungle (2017)/02.mkv", type: "file", size: 2_000_000_000 }
        ]
      }]
    }))[0];
    assert.equal(model.tileTitle(ruCol, () => "Джуманджи: Зов джунглей"), "Джуманджи: Кинотрилогия", modPath);
  }
});


for (const { label, query, search, collectionPart, results, expected } of [
  {
    label: "collection part prefers the requested year over an exact name from an adjacent year",
    query: "Year Priority (2020).mkv",
    search: "Year Priority",
    collectionPart: true,
    results: [
      { id: 9201, title: "Year Priority: A Special Story", release_date: "2020-05-01", vote_count: 70 },
      { id: 9202, title: "Year Priority", release_date: "2021-05-01", vote_count: 10000 }
    ],
    expected: 9201
  },
  {
    label: "TMDB search without a year preserves the upstream order among non-exact titles",
    query: "Космическая одиссея",
    search: "Космическая одиссея",
    collectionPart: false,
    results: [
      { id: 9203, title: "Космическая одиссея: Полёт", release_date: "2020-05-01", vote_count: 80, original_language: "en" },
      { id: 9204, title: "Открытый космос", release_date: "2021-05-01", vote_count: 10000, original_language: "ru" }
    ],
    expected: 9203
  },
  {
    label: "collection part accepts an explicit first volume when TMDB adds it to the title",
    query: "Kill Bill (2003).mkv",
    search: "Kill Bill",
    collectionPart: true,
    results: [
      { id: 9205, title: "Kill Bill: Vol. 2", release_date: "2004-04-16", vote_count: 10000 },
      { id: 9206, title: "Kill Bill: Vol. 1", release_date: "2003-10-10", vote_count: 70 }
    ],
    expected: 9206
  }
]) {
  test(label, async t => {
    const { searchPoster } = require("../src/services/posters");
    t.mock.method(axios, "get", async (url, { params }) => {
      if (/\/search\/(?:multi|movie)$/.test(url)) {
        return { data: { results: params.query === search ? results.map(movie => ({
          ...movie,
          media_type: "movie",
          original_title: movie.title,
          poster_path: "/" + movie.id + ".jpg"
        })) : [] } };
      }
      return { data: {} };
    });

    const match = await searchPoster(query, { collectionPart });
    assert.equal(match.poster, "/api/poster/img/w500/" + expected + ".jpg");
  });
}

test("collection homonym of the same year is disambiguated by sibling TMDB collection and documentary fallback", async t => {
  const { searchPoster } = require("../src/services/posters");
  const library = require("../src/services/library");
  const id = 949921999;
  const folder = "Форсаж Коллекция";
  const part1 = "1 Форсаж 2001г. BDRip 1080p.mkv";
  const part2 = "2 Двойной форсаж 2003г.BDRip 1080p.mkv";
  const part3 = "3 Тройной форсаж Токийский Дрифт 2006г. BDRip 1080p.mkv";
  const files = [part1, part2, part3].map(file => ({ name: file, path: folder + "/" + file, type: "file", size: 2_000_000_000 }));
  treeCache.set(id, files);
  t.mock.method(axios, "post", async () => ({ status: 200, data: { data: { magnets: [{ id, filename: folder, statusCode: 4 }] } } }));
  const [magnet] = (await library.buildLibrary()).magnets;
  t.mock.method(library, "watchMagnet", queryId => Number(queryId) === id ? magnet : null);

  const documentary = {
    id: 88001, media_type: "movie", title: "Форсаж", original_title: "Форсаж",
    original_language: "ru", release_date: "2001-01-01", vote_count: 4, genre_ids: [99], poster_path: "/doc.jpg"
  };
  const feature = {
    id: 9799, media_type: "movie", title: "Форсаж", original_title: "The Fast and the Furious",
    original_language: "en", release_date: "2001-06-22", vote_count: 9500, genre_ids: [28, 80, 53], poster_path: "/fast1.jpg"
  };
  const sequel2 = {
    id: 584, media_type: "movie", title: "Двойной форсаж", original_title: "2 Fast 2 Furious",
    original_language: "en", release_date: "2003-06-06", vote_count: 7200, genre_ids: [28, 80, 53], poster_path: "/fast2.jpg"
  };
  const sequel3 = {
    id: 9615, media_type: "movie", title: "Тройной форсаж: Токийский дрифт", original_title: "The Fast and the Furious: Tokyo Drift",
    original_language: "en", release_date: "2006-06-03", vote_count: 6800, genre_ids: [28, 80, 53], poster_path: "/fast3.jpg"
  };
  const detailsById = {
    88001: { id: 88001, title: "Форсаж", runtime: 51, genres: [{ id: 99, name: "документальный" }], belongs_to_collection: null, credits: { cast: [], crew: [] } },
    9799: { id: 9799, title: "Форсаж", runtime: 106, genres: [{ id: 28, name: "боевик" }], belongs_to_collection: { id: 9485, name: "The Fast and the Furious Collection" }, credits: { cast: [], crew: [] } },
    584: { id: 584, title: "Двойной форсаж", runtime: 107, genres: [{ id: 28, name: "боевик" }], belongs_to_collection: { id: 9485, name: "The Fast and the Furious Collection" }, credits: { cast: [], crew: [] } },
    9615: { id: 9615, title: "Тройной форсаж: Токийский дрифт", runtime: 104, genres: [{ id: 28, name: "боевик" }], belongs_to_collection: { id: 9485, name: "The Fast and the Furious Collection" }, credits: { cast: [], crew: [] } }
  };

  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      if (params.query === "Форсаж") return { data: { results: [documentary, feature] } };
      if (params.query === "Двойной форсаж") return { data: { results: [sequel2] } };
      if (params.query === "Тройной форсаж Токийский Дрифт") return { data: { results: [sequel3] } };
      return { data: { results: [] } };
    }
    const detail = /\/3\/movie\/(\d+)$/.exec(url);
    if (detail) return { data: detailsById[detail[1]] || {} };
    if (url.endsWith("/translations")) {
      const m = /\/3\/movie\/(\d+)\/translations$/.exec(url);
      const t = detailsById[m?.[1]]?.title || "";
      return { data: { translations: t ? [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: t } }] : [] } };
    }
    return { data: {} };
  });

  // Resolve siblings first so they populate the collection consensus (TMDB collection 9485).
  const p2 = await searchPoster(part2, { collectionPart: true, magnetId: id });
  const p3 = await searchPoster(part3, { collectionPart: true, magnetId: id });
  assert.equal(p2.poster, "/api/poster/img/w500/fast2.jpg");
  assert.equal(p3.poster, "/api/poster/img/w500/fast3.jpg");

  // Part 1 and the collection hero must pick the feature film over the same-year Russian documentary.
  const p1 = await searchPoster(part1, { collectionPart: true, magnetId: id, hero: true });
  assert.equal(p1.poster, "/api/poster/img/w500/fast1.jpg");
  assert.equal(p1.tid, "tmdb:movie:9799");
  assert.equal(p1.runtime, 106);

  const mainCard = await searchPoster("Форсаж (2001)", { magnetId: id, hero: true });
  assert.equal(mainCard.poster, "/api/poster/img/w500/fast1.jpg");
  assert.equal(mainCard.tid, "tmdb:movie:9799");
  assert.equal(mainCard.details_version, 4);
});

test("same-year obscure Russian documentary loses to high-vote feature film even without sibling collection", async t => {
  const { searchPoster } = require("../src/services/posters");
  const documentary = {
    id: 77001, media_type: "movie", title: "Анонимный тест", original_title: "Анонимный тест",
    original_language: "ru", release_date: "2005-01-01", vote_count: 3, genre_ids: [99], poster_path: "/doc-solo.jpg"
  };
  const feature = {
    id: 77002, media_type: "movie", title: "Анонимный тест", original_title: "Anonymous Feature",
    original_language: "en", release_date: "2005-06-01", vote_count: 4200, genre_ids: [28, 12], poster_path: "/feat-solo.jpg"
  };
  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url) && params.query === "Анонимный тест") {
      return { data: { results: [documentary, feature] } };
    }
    if (url.endsWith("/translations")) {
      return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Анонимный тест" } }] } };
    }
    return { data: {} };
  });
  const res = await searchPoster("Анонимный тест (2005)");
  assert.equal(res.poster, "/api/poster/img/w500/feat-solo.jpg");
});

test("homonym disambiguation works without genre_ids/vote_count in both cold-start and warm-sibling orders, keeping main card and magnetId separate", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { resolveTid } = require("../src/services/titles");
  const library = require("../src/services/library");
  const { execFileSync } = require("node:child_process");

  const makeCollection = (id, folder) => {
    const part1 = "1 Форсаж 2001г. BDRip 1080p.mkv";
    const part2 = "2 Двойной форсаж 2003г.BDRip 1080p.mkv";
    const part3 = "3 Тройной форсаж Токийский Дрифт 2006г. BDRip 1080p.mkv";
    const files = [part1, part2, part3].map(file => ({ name: file, path: folder + "/" + file, type: "file", size: 2_000_000_000 }));
    return { id, folder, part1, part2, part3, files, magnet: { id, name: folder, statusCode: 4, files } };
  };

  // Cold-start order: Part 1 BEFORE siblings, ZERO genre_ids and ZERO vote_count on candidates.
  const cold = makeCollection(949922001, "Форсаж Коллекция");
  const warm = makeCollection(949922002, "Форсаж Коллекция");
  const byId = new Map([[cold.id, cold.magnet], [warm.id, warm.magnet]]);
  t.mock.method(library, "watchMagnet", queryId => byId.get(Number(queryId)) || null);

  const docNoMeta = {
    id: 88001, media_type: "movie", title: "Форсаж", original_title: "Форсаж",
    original_language: "ru", release_date: "2001-01-01", poster_path: "/tiXtmh7lPheqk0DHwAqLHNuc5b2.jpg"
  };
  const featNoMeta = {
    id: 9799, media_type: "movie", title: "Форсаж", original_title: "The Fast and the Furious",
    original_language: "en", release_date: "2001-06-22", poster_path: "/fast1-nometa.jpg"
  };
  const seq2NoMeta = {
    id: 584, media_type: "movie", title: "Двойной форсаж", original_title: "2 Fast 2 Furious",
    original_language: "en", release_date: "2003-06-06", poster_path: "/fast2-nometa.jpg"
  };
  const seq3NoMeta = {
    id: 9615, media_type: "movie", title: "Тройной форсаж: Токийский дрифт", original_title: "The Fast and the Furious: Tokyo Drift",
    original_language: "en", release_date: "2006-06-03", poster_path: "/fast3-nometa.jpg"
  };
  const detailsById = {
    88001: { id: 88001, title: "Форсаж", runtime: 51, genres: [{ id: 99, name: "документальный" }], belongs_to_collection: null, credits: { cast: [], crew: [] } },
    9799: { id: 9799, title: "Форсаж", runtime: 106, genres: [{ id: 28, name: "боевик" }], belongs_to_collection: { id: 9485, name: "F&F" }, credits: { cast: [], crew: [] } },
    584: { id: 584, title: "Двойной форсаж", runtime: 107, genres: [{ id: 28, name: "боевик" }], belongs_to_collection: { id: 9485, name: "F&F" }, credits: { cast: [], crew: [] } },
    9615: { id: 9615, title: "Тройной форсаж: Токийский дрифт", runtime: 104, genres: [{ id: 28, name: "боевик" }], belongs_to_collection: { id: 9485, name: "F&F" }, credits: { cast: [], crew: [] } }
  };

  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      if (params.query === "Форсаж") return { data: { results: [docNoMeta, featNoMeta] } };
      if (params.query === "Двойной форсаж") return { data: { results: [seq2NoMeta] } };
      if (params.query === "Тройной форсаж Токийский Дрифт") return { data: { results: [seq3NoMeta] } };
      return { data: { results: [] } };
    }
    const detail = /\/3\/movie\/(\d+)$/.exec(url);
    if (detail) return { data: detailsById[detail[1]] || {} };
    if (url.endsWith("/translations")) {
      const m = /\/3\/movie\/(\d+)\/translations$/.exec(url);
      const title = detailsById[m?.[1]]?.title || "";
      return { data: { translations: title ? [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title } }] : [] } };
    }
    return { data: {} };
  });

  // Order A: Part 1 requested BEFORE siblings -> reversible provisional (no documentary locked in).
  const firstCold = await searchPoster(cold.part1, { collectionPart: true, magnetId: cold.id, hero: true });
  assert.equal(firstCold.lookupUnavailable, true);
  assert.equal(firstCold.provisional, true);
  assert.equal(firstCold.poster, null);
  assert.equal(firstCold.tid, null);

  // Now resolve siblings 2 and 3.
  const c2 = await searchPoster(cold.part2, { collectionPart: true, magnetId: cold.id });
  const c3 = await searchPoster(cold.part3, { collectionPart: true, magnetId: cold.id });
  assert.equal(c2.poster, "/api/poster/img/w500/fast2-nometa.jpg");
  assert.equal(c3.poster, "/api/poster/img/w500/fast3-nometa.jpg");

  // Re-request Part 1 immediately after siblings resolved -> must replace provisional with 9799!
  const retried = await searchPoster(cold.part1, { collectionPart: true, magnetId: cold.id, hero: true });
  assert.equal(retried.tid, "tmdb:movie:9799");
  assert.equal(retried.poster, "/api/poster/img/w500/fast1-nometa.jpg");
  assert.equal(retried.runtime, 106);
  assert.equal(retried.provisional, undefined);
  assert.equal(retried.lookupUnavailable, undefined);

  // Main collection card must also use sibling context without binding magnet:<id> -> tid!
  const coldMain = await searchPoster("Форсаж (2001)", { magnetId: cold.id, hero: true });
  assert.equal(coldMain.tid, "tmdb:movie:9799");
  assert.equal(coldMain.poster, "/api/poster/img/w500/fast1-nometa.jpg");
  assert.equal(coldMain.runtime, 106);
  assert.equal(coldMain.details_version, 4);
  assert.equal(resolveTid("magnet:" + cold.id), "magnet:" + cold.id);

  // Order B: Siblings BEFORE Part 1 and main card.
  assert.equal((await searchPoster(warm.part2, { collectionPart: true, magnetId: warm.id })).poster, "/api/poster/img/w500/fast2-nometa.jpg");
  assert.equal((await searchPoster(warm.part3, { collectionPart: true, magnetId: warm.id })).poster, "/api/poster/img/w500/fast3-nometa.jpg");
  const warmP1 = await searchPoster(warm.part1, { collectionPart: true, magnetId: warm.id, hero: true });
  const warmMain = await searchPoster("Форсаж (2001)", { magnetId: warm.id, hero: true });
  assert.equal(warmP1.tid, "tmdb:movie:9799");
  assert.equal(warmMain.tid, "tmdb:movie:9799");
  assert.equal(resolveTid("magnet:" + warm.id), "magnet:" + warm.id);
  // Sanity: child_process imported cleanly if needed below.
  assert.equal(typeof execFileSync, "function");
});

test("two collections with identical query string stay isolated sequentially and in parallel", async t => {
  const { searchPoster, cachedPoster, cachedCollectionPart } = require("../src/services/posters");
  const library = require("../src/services/library");
  const { parseMediaName } = require("../src/services/title-parser");

  const makeCol = (id, folder, sequelFile) => {
    const part1 = "01. Echo (2001).mkv";
    const files = [part1, sequelFile].map(name => ({ name, path: folder + "/" + name, type: "file", size: 2_000_000_000 }));
    return { id, folder, part1, sequelFile, magnet: { id, name: folder, statusCode: 4, files } };
  };
  const colA = makeCol(951001, "Alpha Collection", "02. Alpha Sequel (2003).mkv");
  const colB = makeCol(951002, "Beta Collection", "02. Beta Sequel (2003).mkv");
  const colC = makeCol(951003, "Alpha Parallel", "02. Alpha Sequel (2003).mkv");
  const colD = makeCol(951004, "Beta Parallel", "02. Beta Sequel (2003).mkv");
  const byId = new Map([colA, colB, colC, colD].map(c => [c.id, c.magnet]));
  t.mock.method(library, "watchMagnet", id => byId.get(Number(id)) || null);

  const echoA = { id: 6101, media_type: "movie", title: "Echo", original_title: "Echo", release_date: "2001-01-01", poster_path: "/echoA.jpg" };
  const echoB = { id: 6102, media_type: "movie", title: "Echo", original_title: "Echo", release_date: "2001-06-01", poster_path: "/echoB.jpg" };
  const seqA = { id: 6111, media_type: "movie", title: "Alpha Sequel", original_title: "Alpha Sequel", release_date: "2003-01-01", poster_path: "/seqA.jpg" };
  const seqB = { id: 6112, media_type: "movie", title: "Beta Sequel", original_title: "Beta Sequel", release_date: "2003-01-01", poster_path: "/seqB.jpg" };
  const details = {
    6101: { id: 6101, title: "Echo", runtime: 95, belongs_to_collection: { id: 7001 } },
    6102: { id: 6102, title: "Echo", runtime: 120, belongs_to_collection: { id: 7002 } },
    6111: { id: 6111, title: "Alpha Sequel", runtime: 100, belongs_to_collection: { id: 7001 } },
    6112: { id: 6112, title: "Beta Sequel", runtime: 105, belongs_to_collection: { id: 7002 } }
  };

  let barrierCount = 0;
  let releaseBarrier;
  const barrier = new Promise(resolve => { releaseBarrier = resolve; });
  let useBarrier = false;

  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      if (params.query === "Echo") {
        if (useBarrier) {
          if (++barrierCount >= 2) releaseBarrier();
          await barrier;
        }
        return { data: { results: [echoA, echoB] } };
      }
      if (params.query === "Alpha Sequel") return { data: { results: [seqA] } };
      if (params.query === "Beta Sequel") return { data: { results: [seqB] } };
      return { data: { results: [] } };
    }
    const detail = /\/3\/movie\/(\d+)$/.exec(url);
    if (detail) return { data: details[detail[1]] || {} };
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    return { data: {} };
  });

  // Resolve siblings for all four collections first.
  for (const c of [colA, colB, colC, colD]) {
    await searchPoster(c.sequelFile, { collectionPart: true, magnetId: c.id });
  }

  // Sequential A -> B (both part and main card).
  const resA = await searchPoster(colA.part1, { collectionPart: true, magnetId: colA.id, hero: true });
  const resB = await searchPoster(colB.part1, { collectionPart: true, magnetId: colB.id, hero: true });
  assert.equal(resA.tid, "tmdb:movie:6101");
  assert.equal(resB.tid, "tmdb:movie:6102");

  // Repeat through the warm lookup cache before checking the persisted title aliases.
  for (const collection of [colA, colB]) {
    await searchPoster(collection.part1, { collectionPart: true, magnetId: collection.id, hero: true });
  }
  const { roomFileTid, watchIdentity, identifyRoomFile } = require("../src/services/watch-titles");
  const { resolveTid } = require("../src/services/titles");
  for (const [collection, expected] of [[colA, resA.tid], [colB, resB.tid]]) {
    const key = collection.id + "|" + collection.folder + "/" + collection.part1;
    const roomFile = { key, ad_id: collection.id };
    assert.equal(roomFileTid(roomFile), expected);
    assert.equal(resolveTid(identifyRoomFile(roomFile)), expected);
    assert.equal(resolveTid(watchIdentity(key).tid), expected);
  }
  assert.equal(resolveTid(rawTid("Echo (2001)", true)), rawTid("Echo (2001)", true));

  // Reverse order B -> A main card.
  const mainB = await searchPoster("Echo (2001)", { magnetId: colB.id, hero: true });
  const mainA = await searchPoster("Echo (2001)", { magnetId: colA.id, hero: true });
  assert.equal(mainB.tid, "tmdb:movie:6102");
  assert.equal(mainA.tid, "tmdb:movie:6101");

  // Scoped cache readers stay isolated too.
  assert.equal(cachedPoster("Echo (2001)", "movie", { collectionMagnetId: colA.id }).poster, "/api/poster/img/w500/echoA.jpg");
  assert.equal(cachedPoster("Echo (2001)", "movie", { collectionMagnetId: colB.id }).poster, "/api/poster/img/w500/echoB.jpg");
  const parsed = parseMediaName(colA.part1, { collectionPart: true });
  assert.equal(cachedCollectionPart(colA.part1, parsed, [], { collectionMagnetId: colA.id }).poster, "/api/poster/img/w500/echoA.jpg");
  assert.equal(cachedCollectionPart(colB.part1, parsed, [], { collectionMagnetId: colB.id }).poster, "/api/poster/img/w500/echoB.jpg");

  // Parallel overlapping requests must not coalesce across collections.
  useBarrier = true;
  const [resC, resD] = await Promise.all([
    searchPoster(colC.part1, { collectionPart: true, magnetId: colC.id, hero: true }),
    searchPoster(colD.part1, { collectionPart: true, magnetId: colD.id, hero: true })
  ]);
  assert.equal(resC.tid, "tmdb:movie:6101");
  assert.equal(resD.tid, "tmdb:movie:6102");
});

test("fresh process ignores stale doc entries seeded in lookup, collection, and hero disk caches across restart and outage", async () => {
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const execFileAsync = promisify(execFile);
  const os = require("node:os");
  const fs = require("node:fs");
  const path = require("node:path");
  const websiteDir = path.resolve(__dirname, "..");

  const staleDocBody = {
    poster: "/api/poster/img/w500/tiXtmh7lPheqk0DHwAqLHNuc5b2.jpg",
    title: "Форсаж",
    title_ru: "Форсаж",
    original: "Форсаж",
    year: "2001",
    type: "movie"
  };
  const staleDocRef = { id: 88001, media_type: "movie", original_language: "ru", animation: false };
  const now = Date.now();
  const partKey = "part\0форсаж (2001)";
  const colResultKey = JSON.stringify([partKey]);
  const mainKey = "movie\0форсаж (2001)";

  const cases = [
    { name: "posterLookupCache-legacy", cache: { lookup: [[partKey, { at: now, body: staleDocBody, ref: staleDocRef }], [mainKey, { at: now, body: staleDocBody, ref: staleDocRef }]], collection: [], hero: [] } },
    { name: "posterLookupCache-v2", cache: { lookup: [[partKey, { at: now, matcherVersion: 2, body: staleDocBody, ref: staleDocRef }], [mainKey, { at: now, matcherVersion: 2, body: staleDocBody, ref: staleDocRef }]], collection: [], hero: [] } },
    { name: "collectionResultCache-legacy", cache: { lookup: [], collection: [[colResultKey, { at: now, body: staleDocBody, ref: staleDocRef, matchedKey: partKey }]], hero: [] } },
    { name: "heroCache-v3", cache: { lookup: [], collection: [], hero: [[partKey + "\0tmdb:movie:88001", { at: now, body: { ...staleDocBody, runtime: 51, cast: "", directors: "Наталия Гугуева", country: "Россия", details_version: 3 } }]] } }
  ];

  const worker = String.raw`
    const assert = require("node:assert/strict");
    const axios = require("axios");
    const posters = require("./src/services/posters");
    const { resolveRelease, resolvePart } = require("./src/services/title-resolver");
    const library = require("./src/services/library");
    const id = 949921844;
    const folder = "Форсаж Коллекция";
    const part1 = "1 Форсаж 2001г. BDRip 1080p.mkv";
    const part2 = "2 Двойной форсаж 2003г.BDRip 1080p.mkv";
    const files = [part1, part2].map(name => ({ name, path: folder + "/" + name, type: "file", size: 2e9 }));
    library.watchMagnet = q => Number(q) === id ? { id, name: folder, statusCode: 4, files } : null;

    (async () => {
      const phase = process.env.PHASE;
      if (phase === "first") {
        // 1. /api/library metadata readers must NOT serve stale documentary.
        assert.equal(resolvePart(files[0].path, null, folder, id).source, "parser");
        assert.equal(resolveRelease({ name: folder, tid: "magnet:" + id, collection: true, kind: "movie", year: 2001, magnetId: id }).poster, undefined);
        assert.equal(posters.cachedPoster("Форсаж (2001)", "movie", { collectionMagnetId: id }), null);

        // 2. TMDB outage must NOT resurrect stale documentary.
        axios.get = async () => { throw new Error("TMDB down"); };
        await assert.rejects(posters.searchPoster(part1, { collectionPart: true, magnetId: id }));

        // 3. Recovery resolves sibling then picks 9799 for part 1 and main card.
        axios.get = async (url, { params }) => {
          if (/\/search\/(?:multi|movie)$/.test(url)) {
            if (params.query === "Форсаж") return { data: { results: [
              { id: 88001, media_type: "movie", title: "Форсаж", original_title: "Форсаж", release_date: "2001-01-01", poster_path: "/tiXtmh7lPheqk0DHwAqLHNuc5b2.jpg" },
              { id: 9799, media_type: "movie", title: "Форсаж", original_title: "The Fast and the Furious", release_date: "2001-06-22", poster_path: "/fast1.jpg" }
            ] } };
            if (params.query === "Двойной форсаж") return { data: { results: [
              { id: 584, media_type: "movie", title: "Двойной форсаж", original_title: "2 Fast 2 Furious", release_date: "2003-06-06", poster_path: "/fast2.jpg" }
            ] } };
            return { data: { results: [] } };
          }
          if (url.endsWith("/movie/88001")) return { data: { id: 88001, runtime: 51, belongs_to_collection: null } };
          if (url.endsWith("/movie/9799")) return { data: { id: 9799, runtime: 106, belongs_to_collection: { id: 9485 } } };
          if (url.endsWith("/movie/584")) return { data: { id: 584, runtime: 107, belongs_to_collection: { id: 9485 } } };
          if (url.endsWith("/translations")) return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Форсаж" } }] } };
          return { data: {} };
        };
        await posters.searchPoster(part2, { collectionPart: true, magnetId: id });
        const fixed = await posters.searchPoster(part1, { collectionPart: true, magnetId: id, hero: true });
        assert.equal(fixed.tid, "tmdb:movie:9799");
        assert.equal(fixed.runtime, 106);
        const fixedMain = await posters.searchPoster("Форсаж (2001)", { magnetId: id, hero: true });
        assert.equal(fixedMain.tid, "tmdb:movie:9799");
        assert.equal(fixedMain.runtime, 106);
        // Wait for the 5s debounced disk writer to persist the corrected cache.
        await new Promise(resolve => setTimeout(resolve, 5200));
      } else {
        // After restart: stale doc must NOT come back even during outage; confirmed 9799 + runtime 106 survive restart.
        assert.equal(posters.cachedPoster("Форсаж (2001)", "movie", { collectionMagnetId: id })?.poster, "/api/poster/img/w500/fast1.jpg");
        axios.get = async () => { throw new Error("TMDB down"); };
        const afterRestart = await posters.searchPoster(part1, { collectionPart: true, magnetId: id, hero: true });
        assert.equal(afterRestart.tid, "tmdb:movie:9799");
        assert.equal(afterRestart.poster, "/api/poster/img/w500/fast1.jpg");
        assert.equal(afterRestart.runtime, 106);
      }
      process.exit(0);
    })().catch(err => { console.error(err); process.exit(1); });
  `;

  await Promise.all(cases.map(async testCase => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-disk-" + testCase.name + "-"));
    try {
      fs.writeFileSync(path.join(dir, "poster-lookup-cache.json"), JSON.stringify(testCase.cache));
      await execFileAsync(process.execPath, ["-e", worker], {
        cwd: websiteDir,
        env: { ...process.env, DATA_DIR: dir, TMDB_API_KEY: "test-tmdb-key", PHASE: "first" }
      });
      const saved = JSON.parse(fs.readFileSync(path.join(dir, "poster-lookup-cache.json"), "utf8"));
      assert.equal(JSON.stringify(saved).includes("tiXtmh7lPheqk0DHwAqLHNuc5b2.jpg"), false, `${testCase.name}: stale doc must not remain in disk cache`);
      assert.equal(JSON.stringify(saved).includes("/fast1.jpg"), true, `${testCase.name}: corrected match must be persisted`);
      await execFileAsync(process.execPath, ["-e", worker], {
        cwd: websiteDir,
        env: { ...process.env, DATA_DIR: dir, TMDB_API_KEY: "test-tmdb-key", PHASE: "second" }
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));
});

test("negative cases: explicit documentary, missing genre/year, franchise tie, duplicate sibling, erroneous sibling, mixed collection, details outage, ambiguous neighbor, manual and AI bindings", async t => {
  const { searchPoster } = require("../src/services/posters");
  const library = require("../src/services/library");
  const aititle = require("../src/services/aititle");
  const titles = require("../src/services/titles");

  const doc = (id, title = "DocTest", lang = "ru") => ({
    id, media_type: "movie", title, original_title: title,
    original_language: lang, release_date: "2001-01-01", vote_count: 3, genre_ids: [99], poster_path: `/doc-${id}.jpg`
  });
  const featNoGenre = (id, title = "DocTest") => ({
    id, media_type: "movie", title, original_title: title,
    original_language: "en", release_date: "2001-06-01", vote_count: 9000, poster_path: `/feat-${id}.jpg`
  });
  const featWithGenre = (id, title = "DocTest") => ({
    id, media_type: "movie", title, original_title: title,
    original_language: "en", release_date: "2001-06-01", vote_count: 9000, genre_ids: [28], poster_path: `/featg-${id}.jpg`
  });

  // 1. Intentional documentary query keeps documentary.
  t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) return { data: { results: [doc(101, "Реальная документалка"), featWithGenre(102, "Реальная документалка")] } };
    return { data: {} };
  });
  assert.equal((await searchPoster("Реальная документалка документальный (2001)")).poster, "/api/poster/img/w500/doc-101.jpg");

  // 2. Candidate without genre_ids does NOT replace Russian documentary via heuristic.
  const m2 = t.mock.method(axios, "get", async url => {
    if (/\/search\/(?:multi|movie)$/.test(url)) return { data: { results: [doc(201, "БезЖанра"), featNoGenre(202, "БезЖанра")] } };
    return { data: {} };
  });
  assert.equal((await searchPoster("БезЖанра (2001)")).poster, "/api/poster/img/w500/doc-201.jpg");
  m2.mock.restore();

  // 3. Query without year does NOT replace Russian documentary via heuristic.
  const m3 = t.mock.method(axios, "get", async url => {
    if (/\/search\/(?:multi|movie)$/.test(url)) return { data: { results: [doc(301, "БезГода"), featWithGenre(302, "БезГода")] } };
    return { data: {} };
  });
  assert.equal((await searchPoster("БезГода")).poster, "/api/poster/img/w500/doc-301.jpg");
  m3.mock.restore();

  // 4-9. Collection voting edge cases.
  const makeCol = (id, files) => ({
    id, name: `Edge ${id} Collection`, statusCode: 4,
    files: files.map(name => ({ name, path: name, type: "file", size: 2_000_000_000 }))
  });
  const tieCol = makeCol(960101, ["01. EdgeFilm (2001).mkv", "02. SibA (2002).mkv", "03. SibB (2003).mkv"]);
  const dupCol = makeCol(960102, ["01. EdgeFilm (2001).mkv", "02. SibA (2002) 1080p.mkv", "03. SibA (2002) 2160p.mkv", "04. SibB (2003).mkv"]);
  const errCol = makeCol(960103, ["01. EdgeFilm (2001).mkv", "02. SibA1 (2002).mkv", "03. SibA2 (2003).mkv", "04. ErrSib (2004).mkv"]);
  const mixedCol = makeCol(960104, ["01. EdgeFilm (2001).mkv", "02. Unrelated (2002).mkv"]);
  const outageCol = makeCol(960105, ["01. EdgeFilm (2001).mkv", "02. SibOutage (2002).mkv"]);
  const ambigCol = makeCol(960106, ["01. EdgeFilm (2001).mkv", "02. AmbigSib (2002).mkv"]);
  const aiCol = makeCol(960107, ["01. EdgeFilm (2001).mkv", "02. SibA1 (2002).mkv"]);
  const magnets = new Map([tieCol, dupCol, errCol, mixedCol, outageCol, ambigCol, aiCol].map(m => [m.id, m]));
  t.mock.method(library, "watchMagnet", id => magnets.get(Number(id)) || null);
  t.mock.method(aititle, "resultFor", id => Number(id) === aiCol.id
    ? { status: "accepted", kind: "collection", films: [{ path: "01. EdgeFilm (2001).mkv", base: "EdgeFilm", original: "EdgeFilm", year: 2001 }] }
    : null);

  let detailsFail = false;
  const edgeDetails = {
    7101: { id: 7101, belongs_to_collection: { id: 8001 } },
    7102: { id: 7102, belongs_to_collection: { id: 8002 } },
    7201: { id: 7201, belongs_to_collection: { id: 8001 } },
    7202: { id: 7202, belongs_to_collection: { id: 8001 } },
    7203: { id: 7203, belongs_to_collection: { id: 8002 } },
    7204: { id: 7204, belongs_to_collection: { id: 9999 } },
    7205: { id: 7205, belongs_to_collection: { id: 8001 } }
  };
  const mCol = t.mock.method(axios, "get", async (url, { params }) => {
    if (/\/search\/(?:multi|movie)$/.test(url)) {
      const q = params.query;
      if (q === "EdgeFilm") return { data: { results: [
        { id: 7101, media_type: "movie", title: "EdgeFilm", original_title: "EdgeFilm", release_date: "2001-01-01", poster_path: "/e1.jpg" },
        { id: 7102, media_type: "movie", title: "EdgeFilm", original_title: "EdgeFilm", release_date: "2001-05-01", poster_path: "/e2.jpg" }
      ] } };
      if (q === "SibA" || q === "SibA1") return { data: { results: [{ id: 7201, media_type: "movie", title: q, original_title: q, release_date: "2002-01-01", poster_path: "/a1.jpg" }] } };
      if (q === "SibOutage") return { data: { results: [{ id: 7205, media_type: "movie", title: q, original_title: q, release_date: "2002-01-01", poster_path: "/o1.jpg" }] } };
      if (q === "SibA2") return { data: { results: [{ id: 7202, media_type: "movie", title: q, original_title: q, release_date: "2003-01-01", poster_path: "/a2.jpg" }] } };
      if (q === "SibB") return { data: { results: [{ id: 7203, media_type: "movie", title: q, original_title: q, release_date: "2003-01-01", poster_path: "/b1.jpg" }] } };
      if (q === "ErrSib" || q === "Unrelated") return { data: { results: [{ id: 7204, media_type: "movie", title: q, original_title: q, release_date: "2002-01-01", poster_path: "/u1.jpg" }] } };
      if (q === "AmbigSib") return { data: { results: [
        { id: 7201, media_type: "movie", title: "AmbigSib", original_title: "AmbigSib", release_date: "2002-01-01", poster_path: "/a1.jpg" },
        { id: 7203, media_type: "movie", title: "AmbigSib", original_title: "AmbigSib", release_date: "2002-05-01", poster_path: "/b1.jpg" }
      ] } };
      return { data: { results: [] } };
    }
    const detail = /\/3\/movie\/(\d+)$/.exec(url);
    if (detail) {
      if (detailsFail) throw new Error("TMDB details down");
      return { data: edgeDetails[detail[1]] || {} };
    }
    return { data: {} };
  });

  // 4. Tie between franchises (8001 vs 8002) -> provisional, no forced pick.
  await searchPoster("02. SibA (2002).mkv", { collectionPart: true, magnetId: tieCol.id });
  await searchPoster("03. SibB (2003).mkv", { collectionPart: true, magnetId: tieCol.id });
  const tieRes = await searchPoster("01. EdgeFilm (2001).mkv", { collectionPart: true, magnetId: tieCol.id });
  assert.equal(tieRes.provisional, true);
  assert.equal(tieRes.poster, null);

  // 5. Duplicate of the same TMDB movie counts as 1 vote -> still a tie with SibB!
  await searchPoster("02. SibA (2002) 1080p.mkv", { collectionPart: true, magnetId: dupCol.id });
  await searchPoster("03. SibA (2002) 2160p.mkv", { collectionPart: true, magnetId: dupCol.id });
  await searchPoster("04. SibB (2003).mkv", { collectionPart: true, magnetId: dupCol.id });
  const dupRes = await searchPoster("01. EdgeFilm (2001).mkv", { collectionPart: true, magnetId: dupCol.id });
  assert.equal(dupRes.provisional, true);
  assert.equal(dupRes.poster, null);

  // 6. One erroneous sibling (9999) among two confident siblings (8001) -> 8001 wins!
  await searchPoster("02. SibA1 (2002).mkv", { collectionPart: true, magnetId: errCol.id });
  await searchPoster("03. SibA2 (2003).mkv", { collectionPart: true, magnetId: errCol.id });
  await searchPoster("04. ErrSib (2004).mkv", { collectionPart: true, magnetId: errCol.id });
  const errRes = await searchPoster("01. EdgeFilm (2001).mkv", { collectionPart: true, magnetId: errCol.id });
  assert.equal(errRes.tid, "tmdb:movie:7101");
  assert.equal(errRes.provisional, undefined);

  // 7. Mixed collection (sibling in 9999 matches neither candidate) -> provisional, no wrong pick.
  await searchPoster("02. Unrelated (2002).mkv", { collectionPart: true, magnetId: mixedCol.id });
  const mixedRes = await searchPoster("01. EdgeFilm (2001).mkv", { collectionPart: true, magnetId: mixedCol.id });
  assert.equal(mixedRes.provisional, true);
  assert.equal(mixedRes.poster, null);

  // 8. TMDB details unavailable -> provisional, recovers when TMDB details return.
  detailsFail = true;
  await searchPoster("02. SibOutage (2002).mkv", { collectionPart: true, magnetId: outageCol.id });
  const downRes = await searchPoster("01. EdgeFilm (2001).mkv", { collectionPart: true, magnetId: outageCol.id });
  assert.equal(downRes.provisional, true);
  assert.equal(downRes.poster, null);
  detailsFail = false;
  const recoveredRes = await searchPoster("01. EdgeFilm (2001).mkv", { collectionPart: true, magnetId: outageCol.id });
  assert.equal(recoveredRes.tid, "tmdb:movie:7101");

  // 9. Ambiguous single neighbor casts 0 votes -> target remains provisional.
  const ambigSib = await searchPoster("02. AmbigSib (2002).mkv", { collectionPart: true, magnetId: ambigCol.id });
  assert.equal(ambigSib.provisional, true);
  const ambigTarget = await searchPoster("01. EdgeFilm (2001).mkv", { collectionPart: true, magnetId: ambigCol.id });
  assert.equal(ambigTarget.provisional, true);

  // 10. Accepted AI film binding on a collection part disables sibling override.
  await searchPoster("02. SibA1 (2002).mkv", { collectionPart: true, magnetId: aiCol.id });
  const aiRes = await searchPoster("01. EdgeFilm (2001).mkv", { collectionPart: true, magnetId: aiCol.id });
  assert.equal(aiRes.tid, "tmdb:movie:7101"); // not provisional via sibling override -> standalone match path
  assert.equal(aiRes.provisional, undefined);
  mCol.mock.restore();

  // 11. Manual/confirmed binding on a standalone release is preserved over search results.
  const manualId = 960199;
  magnets.set(manualId, {
    id: manualId, name: "ManualFilm (2001)", statusCode: 4,
    files: [{ name: "ManualFilm.2001.mkv", path: "ManualFilm.2001.mkv", type: "file", size: 2_000_000_000 }]
  });
  titles.linkAlias("magnet:" + manualId, "tmdb:movie:5555");
  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/movie/5555")) return { data: { id: 5555, title: "Manual Choice", release_date: "2001-01-01", poster_path: "/manual.jpg", runtime: 99 } };
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    if (/\/search\//.test(url)) return { data: { results: [{ id: 9999, media_type: "movie", title: "Wrong Film", release_date: "2001-01-01", poster_path: "/wrong.jpg" }] } };
    return { data: {} };
  });
  const manualRes = await searchPoster("ManualFilm (2001)", { magnetId: manualId, type: "movie", hero: true });
  assert.equal(manualRes.tid, "tmdb:movie:5555");
  assert.equal(manualRes.poster, "/api/poster/img/w500/manual.jpg");
});

test("Show episodes near bitrate keep tv kind and series metadata without leaking release year into posterQueries", () => {
  const { episodeOf, releaseKind } = require("../src/services/watch-titles");
  const { resolveRelease } = require("../src/services/title-resolver");

  const s2File = "Show.2020.2_01.10Mbps.AV1.mkv";
  assert.deepEqual(episodeOf(s2File), { season: 2, episode: 1 });
  assert.equal(releaseKind({ name: s2File, files: [{ name: s2File, path: s2File, type: "file", size: 1e9 }] }, null), "tv");

  const s1File = "Show.2020.S01E02.4K.AV1.10Mbps.mkv";
  const s1Kind = releaseKind({ name: s1File, files: [{ name: s1File, path: s1File, type: "file", size: 1e9 }] }, null);
  assert.equal(s1Kind, "tv");
  const meta = resolveRelease({ name: s1File, tid: "magnet:949988061", collection: false, kind: s1Kind });
  assert.equal(meta.year, 2020);
  assert.equal(meta.kind, "series");
  assert.deepEqual(meta.posterQueries, ["Show"]);

  // P1: Show.S01.12.128kbps.mkv сохраняет S01E12 и сопоставляется с озвучкой в matchToMovie().
  const { matchToMovie } = require("../src/services/custom-audio");
  const ep12File = "Show.S01.12.128kbps.mkv";
  const ep12Match = matchToMovie(
    [{ path: "Show.S01E12.Studio.mka", type: "file", size: 100_000_000 }],
    { name: ep12File, files: [{ name: ep12File, path: ep12File, type: "file", size: 1_000_000_000 }] }
  );
  assert.equal(ep12Match.ok, true, JSON.stringify(ep12Match.errors));
  assert.equal(ep12Match.pairs[0].videoPath, ep12File);

  // P2: Show.2020.2_10.kbps.mkv (и варианты с запятой 2_12,128kbps / 2 - 12,10Mbps) остаются tv,
  // а Movie.2020.4K_AV1_12.5Mbps.mkv (в т.ч. с двумя видео) — movie.
  const { movieTitleKeys } = require("../src/services/custom-audio");
  for (const tvName of [
    "Show.2020.2_10.kbps.mkv",
    "Show.2020.2_01.Mbps.mkv",
    "Show.2020.2_01_Mbps.mkv",
    "Show.2020.2_12,128kbps.mkv",
    "Show.2020.2 - 12,10Mbps.mkv"
  ]) {
    const files = [{ name: tvName, path: tvName, type: "file", size: 1e9 }];
    assert.equal(releaseKind({ name: tvName, files }, null), "tv", tvName);
    assert.deepEqual(movieTitleKeys({ name: tvName, files }), [], tvName);
  }
  for (const movieName of ["Movie.2020.4K_AV1_12.5Mbps.mkv", "Movie.2020.4K-AV1-12.5Mbps.mkv", "Movie.2020.4K_AV1_12,5Mbps.mkv"]) {
    const single = [{ name: movieName, path: movieName, type: "file", size: 1e9 }];
    assert.equal(releaseKind({ name: movieName, files: single }, null), "movie", `${movieName} single`);
    assert.equal(releaseKind({ name: movieName, files: [...single, { name: "Interview.mkv", path: "Interview.mkv", type: "file", size: 1e8 }] }, null), "movie", `${movieName} +Interview`);
  }
});

test("fallback videoEpisode and releaseKind behavior for codec/version tokens with underscore", () => {
  const { videoEpisode } = require("../src/services/custom-audio");
  const { releaseKind } = require("../src/services/watch-titles");

  for (const [name, expectedEp] of [
    ["Movie.2021.V2_10.mkv", { season: null, episode: 10 }],
    ["Movie.2021.AV1_10.mkv", { season: null, episode: 10 }],
    ["Movie.2021.H264_01.mkv", { season: null, episode: 1 }],
    ["Movie.2021.x265_10.mkv", { season: null, episode: 10 }]
  ]) {
    assert.deepEqual(videoEpisode(name), expectedEp, name);
    const single = [{ name, path: name, type: "file", size: 1e9 }];
    assert.equal(releaseKind({ name, files: single }, null), "movie", `${name} single`);
    assert.equal(releaseKind({ name, files: [...single, { name: "Interview.mkv", path: "Interview.mkv", type: "file", size: 1e8 }] }, null), "tv", `${name} +Interview`);
    assert.equal(releaseKind({ name, files: [...single, { name: "Bonus.mkv", path: "Bonus.mkv", type: "file", size: 1e8 }] }, null), "movie", `${name} +Bonus`);
  }
});

test("Форсаж (2001) (4K_AV1_10Mbps) stays a movie with year in posterQueries and matches TMDB 9799", async t => {
  const { searchPoster } = require("../src/services/posters");
  const { videoEpisode } = require("../src/services/custom-audio");
  const { releaseKind, episodeOf, posterIdentity } = require("../src/services/watch-titles");
  const { resolveRelease } = require("../src/services/title-resolver");
  const { resolveTid } = require("../src/services/titles");
  const library = require("../src/services/library");

  const id = 949988060;
  const filename = "Форсаж (The Fast and the Furious)(2001)(4K_AV1_10Mbps)(AI by 5demid5).mkv";
  const magnet = {
    id,
    name: filename,
    files: [{ name: filename, path: filename, type: "file", size: 12_000_000_000 }]
  };
  treeCache.set(id, magnet.files);
  t.after(() => treeCache.delete(id));
  t.mock.method(library, "watchMagnet", queryId => Number(queryId) === id ? magnet : null);

  assert.equal(videoEpisode(filename), null);
  assert.equal(episodeOf(filename), null);
  const kind = releaseKind(magnet, null);
  assert.equal(kind, "movie");

  const meta = resolveRelease({ name: magnet.name, tid: "magnet:" + id, collection: false, kind });
  assert.equal(meta.kind, "movie");
  assert.equal(meta.year, 2001);
  assert.ok(meta.posterQueries.includes("The Fast and the Furious (2001)"), JSON.stringify(meta.posterQueries));
  assert.ok(meta.posterQueries.includes("Форсаж (2001)"), JSON.stringify(meta.posterQueries));

  const identity = posterIdentity(meta.posterQueries[0], { magnetId: id });
  assert.equal(identity.expectedKind, "movie");
  assert.equal(identity.expectedYear, 2001);

  const spyRacers = {
    id: 94192, media_type: "tv", name: "Форсаж: Шпионские гонки", original_name: "Fast & Furious Spy Racers",
    original_language: "en", first_air_date: "2019-12-26", vote_count: 350, genre_ids: [16, 10759], poster_path: "/spy-racers.jpg"
  };
  const fastMovie = {
    id: 9799, media_type: "movie", title: "Форсаж", original_title: "The Fast and the Furious",
    original_language: "en", release_date: "2001-06-22", vote_count: 9500, genre_ids: [28, 80, 53], poster_path: "/fast-9799.jpg"
  };
  const calls = [];
  t.mock.method(axios, "get", async (url, { params }) => {
    calls.push({ url, params });
    if (url.endsWith("/search/tv")) {
      return { data: { results: [spyRacers] } };
    }
    if (url.endsWith("/search/movie")) {
      return { data: { results: Number(params.primary_release_year) === 2001 ? [fastMovie] : [] } };
    }
    if (url.endsWith("/search/multi")) {
      // Без контекста магнета/года /search/multi возвращает только мультсериал 94192.
      return { data: { results: [spyRacers] } };
    }
    if (url.endsWith("/movie/9799/translations")) {
      return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Форсаж" } }] } };
    }
    if (url.endsWith("/tv/94192/translations")) {
      return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { name: "Форсаж: Шпионские гонки" } }] } };
    }
    return { data: {} };
  });

  const poster = await searchPoster(meta.posterQueries[0], { magnetId: id });
  assert.equal(poster.tid, "tmdb:movie:9799");
  assert.equal(poster.poster, "/api/poster/img/w500/fast-9799.jpg");
  assert.equal(poster.animation, false);
  assert.equal(resolveTid("magnet:" + id), "tmdb:movie:9799");
  assert.ok(
    calls.some(c => c.url.endsWith("/search/movie") && Number(c.params?.primary_release_year) === 2001),
    JSON.stringify(calls)
  );
  assert.equal(calls.some(c => c.url.endsWith("/search/tv")), false);
});

test("activity model: tileTitle prefers meta.title_ru over Latin meta.title and excludes collection covers from grouping", () => {
  const model = require("../public/activity/model");
  const file = name => ({ name, path: name, type: "file", size: 2_000_000_000 });
  const items = model.prepareItems(model.parseLibrary({
    magnets: [
      {
        id: 1, name: "Dune.2021.1080p", statusCode: 4, tid: "tmdb:movie:438631",
        meta: { title: "Dune", title_ru: "Дюна", source: "tmdb", kind: "movie", year: 2021 },
        files: [file("Dune.2021.mkv")]
      },
      {
        id: 2, name: "Dune.2021.2160p", statusCode: 4, tid: "tmdb:movie:438631",
        meta: { title: "Dune", title_ru: "Дюна", source: "tmdb", kind: "movie", year: 2021 },
        files: [file("Dune.4K.mkv")]
      },
      {
        id: 3, name: "Dune.1984.1080p", statusCode: 4, tid: "tmdb:movie:841",
        meta: { title: "Dune", source: "tmdb", kind: "movie", year: 1984 },
        files: [file("Dune.1984.mkv")]
      },
      {
        id: 4, name: "Collection.A.Trilogy", statusCode: 4, tid: "tmdb:movie:999",
        meta: { title: "Collection A Trilogy", source: "ai", kind: "collection" },
        files: [file("A.1.2001.mkv"), file("A.2.2002.mkv")]
      },
      {
        id: 5, name: "Collection.B.Trilogy", statusCode: 4, tid: "tmdb:movie:999",
        meta: { title: "Collection B Trilogy", source: "ai", kind: "collection" },
        files: [file("B.1.2001.mkv"), file("B.2.2002.mkv")]
      }
    ]
  }));

  assert.equal(model.tileTitle(items[0], () => "Старый кеш"), "Дюна");
  assert.equal(model.matchesLibrarySearch(items[0], "Dune", "дюна"), true);

  const grouped = model.groupVersions(items, item =>
    item.m.id >= 4 ? "/api/poster/img/w500/shared-cover.jpg" : null
  );
  assert.equal(grouped.shown.length, 4);
  assert.equal(grouped.versions[1].length, 2);
  assert.deepEqual(grouped.versions[1].map(x => x.m.id).sort((a, b) => a - b), [1, 2]);
  assert.equal(grouped.versions[3], undefined);
  assert.equal(grouped.versions[4], undefined);
});

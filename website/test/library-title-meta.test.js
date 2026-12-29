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
process.env.PASSWORD_AUTH_ENABLED = "true";
process.env.SITE_PASSWORD = "test-password";

const key = "a".repeat(40);
const key97 = "b".repeat(40);
fs.writeFileSync(path.join(process.env.DATA_DIR, "ai-titles.json"), JSON.stringify({
  r: {
    [key]: { status: "suggested", base: "Дюна (ИИ)", original: "Dune", year: 2021, kind: "movie" },
    [key97]: { status: "suggested", base: "Правильный фильм", original: "Right Movie", year: 2024, kind: "movie", edition: "default" }
  },
  i: { 91: key, 97: key97 }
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

test("GET /api/library refreshes titles and ETags from local metadata and part lookups", async t => {
  const film = "Дюна / Dune (2021) WEB-DL 2160p";
  const part = "01. Зов джунглей Jumanji Welcome to the Jungle (2017).mkv";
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
  assert.deepEqual(initial.data.magnets[1].files[0].meta, { title: "Зов джунглей", year: 2017, source: "parser" });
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
  assert.equal(accepted.data.magnets[0].meta.title, "Дюна (ИИ)");
  assert.equal(accepted.data.magnets[0].meta.source, "ai");

  ai.decide(91, false);
  const rejected = await read(accepted.etag);
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.magnets[0].meta.title, "Дюна (TMDB)");

  const partPoster = await get("/api/poster?part=1&q=" + encodeURIComponent(part));
  assert.equal(partPoster.data.title, "Джуманджи: Зов джунглей");
  const beforeRead = tmdbRequests;
  const withPart = await read(rejected.etag);
  assert.equal(withPart.status, 200);
  assert.deepEqual(withPart.data.magnets[1].files[0].meta, { title: "Джуманджи: Зов джунглей", year: 2017, source: "tmdb" });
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
});

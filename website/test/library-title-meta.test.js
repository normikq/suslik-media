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
fs.writeFileSync(path.join(process.env.DATA_DIR, "ai-titles.json"), JSON.stringify({
  r: { [key]: { status: "suggested", base: "Дюна (ИИ)", original: "Dune", year: 2021, kind: "movie" } },
  i: { 91: key }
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
  for (const model of [require("../public/activity/model"), require("../../tizen/js/model")]) {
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

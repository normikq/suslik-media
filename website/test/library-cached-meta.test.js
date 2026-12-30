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

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-library-cached-meta-"));
process.env.TMDB_API_KEY = "test-key";
process.env.PASSWORD_AUTH_ENABLED = "true";
process.env.SITE_PASSWORD = "test-password";

const { treeCache } = require("../src/services/alldebrid");

test("GET /api/library returns cached poster, animation, lang without hitting TMDB", async t => {
  const anime = "Spirited Away (2001) BDRip 1080p";
  const movie = "Inception (2010) BDRip 1080p";
  const video = name => ({ name, path: name, type: "file", size: 800_000_000 });
  treeCache.set(201, [video("Spirited.Away.2001.mkv")]);
  treeCache.set(202, [video("Inception.2010.mkv")]);

  let tmdbRequests = 0;
  t.mock.method(axios, "post", async url => {
    assert.ok(url.endsWith("/magnet/status"));
    return { status: 200, data: { data: { magnets: [
      { id: 201, filename: anime, statusCode: 4 },
      { id: 202, filename: movie, statusCode: 4 }
    ] } } };
  });
  t.mock.method(axios, "get", async (url, { params }) => {
    tmdbRequests++;
    if (url.endsWith("/search/multi")) {
      if (params.query === "Spirited Away") return { data: { results: [{
        id: 129, media_type: "movie", title: "Spirited Away", original_title: "千と千尋の神隠し",
        release_date: "2001-07-20", poster_path: "/spirited.jpg", genre_ids: [16, 10751, 14],
        original_language: "ja", vote_count: 500
      }] } };
      if (params.query === "Inception") return { data: { results: [{
        id: 27205, media_type: "movie", title: "Inception", original_title: "Inception",
        release_date: "2010-07-16", poster_path: "/inception.jpg", genre_ids: [28, 878],
        original_language: "en", vote_count: 900
      }] } };
    }
    if (url.endsWith("/129/translations")) return { data: { translations: [{
      iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Унесённые призраками" }
    }] } };
    if (url.endsWith("/27205/translations")) return { data: { translations: [{
      iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Начало" }
    }] } };
    assert.fail(`Unexpected TMDB request ${url}`);
  });

  const app = express();
  app.use((req, res, next) => { req.session = { authenticated: true }; next(); });
  app.use(require("../src/routes/library"));
  app.use(require("../src/routes/media"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const get = (reqPath, etag) => new Promise((resolve, reject) => {
    const headers = etag ? { "If-None-Match": etag } : {};
    http.get({ host: "127.0.0.1", port: server.address().port, path: reqPath, headers }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({
        status: res.statusCode, etag: res.headers.etag, data: text ? JSON.parse(text) : null
      }));
      res.on("error", reject);
    }).on("error", reject);
  });

  // Cold library request must NOT call TMDB and omits unknown optional fields
  const cold = await get("/api/library");
  assert.equal(cold.status, 200);
  assert.equal(tmdbRequests, 0);
  assert.equal(cold.data.magnets[0].meta.poster, undefined);
  assert.equal(cold.data.magnets[0].meta.animation, undefined);
  assert.equal(cold.data.magnets[0].meta.lang, undefined);
  assert.equal((await get("/api/library", cold.etag)).status, 304);

  // Warm the poster/title cache
  await get("/api/poster?magnetId=201&q=" + encodeURIComponent("Spirited Away (2001)"));
  await get("/api/poster?magnetId=202&q=" + encodeURIComponent("Inception (2010)"));
  const requestsAfterWarm = tmdbRequests;
  assert.ok(requestsAfterWarm > 0);

  // Subsequent /api/library returns cached metadata with zero extra TMDB calls and new ETag
  const warm = await get("/api/library", cold.etag);
  assert.equal(warm.status, 200);
  assert.equal(tmdbRequests, requestsAfterWarm);
  assert.notEqual(warm.etag, cold.etag);

  const byId = new Map(warm.data.magnets.map(m => [m.id, m.meta]));
  assert.equal(byId.get(201).poster, "/api/poster/img/w500/spirited.jpg");
  assert.equal(byId.get(201).animation, true);
  assert.equal(byId.get(201).lang, "ja");
  assert.ok(byId.get(201).title === "Унесённые призраками" || byId.get(201).title_ru === "Унесённые призраками");

  assert.equal(byId.get(202).poster, "/api/poster/img/w500/inception.jpg");
  assert.equal(byId.get(202).animation, false);
  assert.equal(byId.get(202).lang, "en");
  assert.equal(byId.get(202).title, "Начало");

  assert.equal((await get("/api/library", warm.etag)).status, 304);
  assert.equal(tmdbRequests, requestsAfterWarm);
});

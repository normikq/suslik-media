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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-posters-collection-"));
process.env.DATA_DIR = dataDir;
process.env.TMDB_API_KEY = "test-key";
process.env.PASSWORD_AUTH_ENABLED = "true";
process.env.SITE_PASSWORD = "test-password";

const library = require("../src/services/library");
const { treeCache } = require("../src/services/alldebrid");
const { titles } = require("../src/services/titles");
const { resolveRelease } = require("../src/services/title-resolver");
const posters = require("../src/services/posters");
const {
  POSTER_MATCHER_VERSION,
  searchPoster,
  cachedCollectionCover,
  collectionRevision,
  collectionCoverSearchVariants
} = posters;

const video = (name, p = name) => ({ name, path: p, type: "file", size: 2_000_000_000 });

const magnetsById = new Map();
library.watchMagnet = id => magnetsById.get(Number(id)) || null;

function registerCollection(id, name, files, extra = {}) {
  const m = { id, name, statusCode: 4, files, ...extra };
  magnetsById.set(id, m);
  return m;
}

function makeApp() {
  const app = express();
  app.use((req, res, next) => { req.session = { authenticated: true }; next(); });
  app.use(require("../src/routes/media"));
  app.use(require("../src/routes/library"));
  return app;
}

function httpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: reqPath }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({
        status: res.statusCode,
        cacheControl: res.headers["cache-control"] || "",
        data: text ? JSON.parse(text) : null
      }));
      res.on("error", reject);
    }).on("error", reject);
  });
}

test("POSTER_MATCHER_VERSION bumped to 4 and variants keep subseries/phase while stripping year range and tech tags", () => {
  assert.equal(POSTER_MATCHER_VERSION, 4);
  const variants = collectionCoverSearchVariants({
    magnet: { name: "Marvel Cinematic Universe: Phase Four Collection (2021-2022) BDRip 1080p HEVC DV" }
  });
  assert.ok(variants.some(v => /Phase Four/i.test(v)));
  assert.ok(variants.every(v => !/2021|2022|1080p|BDRip|HEVC|\bDV\b/i.test(v)));

  const mcu = collectionCoverSearchVariants({
    magnet: { name: "Marvel Cinematic Universe Collection (2008-2025) 2160p WEB-DL x265" }
  });
  assert.ok(mcu.some(v => v === "Marvel Cinematic Universe"));
  assert.ok(mcu.every(v => !/2008|2025|2160p|WEB-DL|x265/i.test(v)));
});

test("unique exact collection match returns /api/poster/img and separate tmdb_collection_id without writing tid/aliases", async t => {
  const m = registerCollection(1001, "Harry Potter Collection (2001-2011) 1080p", [
    video("01. Harry Potter 1 (2001).mkv"),
    video("02. Harry Potter 2 (2002).mkv")
  ]);
  const aliasesBefore = JSON.stringify(titles.aliases);
  const calls = [];
  t.mock.method(axios, "get", async (url, { params }) => {
    calls.push({ url, params });
    if (url.endsWith("/search/collection")) {
      assert.equal(params.primary_release_year, undefined);
      assert.equal(params.year, undefined);
      return { data: { results: [{ id: 1241, name: "Harry Potter Collection", poster_path: "/hp.jpg" }] } };
    }
    if (url.endsWith("/collection/1241")) {
      return { data: { id: 1241, name: "Гарри Поттер (Коллекция)", poster_path: "/hp-ru.jpg", parts: [{ id: 671 }, { id: 672 }] } };
    }
    assert.fail(`Unexpected TMDB call ${url}`);
  });

  const body = await searchPoster(m.name, { scope: "collection", magnetId: String(m.id) });
  assert.equal(body.poster, "/api/poster/img/w500/hp-ru.jpg");
  assert.equal(body.tmdb_collection_id, 1241);
  assert.equal(body.tid, null);
  assert.equal(body.type, "collection");
  assert.equal(body.scope, "collection");
  assert.equal(body.matcher_version, 4);
  assert.equal(JSON.stringify(titles.aliases), aliasesBefore);
  assert.ok(calls.length <= 6);

  // Coalesced/cached hit makes zero new TMDB calls
  const again = await searchPoster(m.name, { scope: "collection", magnetId: String(m.id) });
  assert.equal(again.poster, body.poster);
  assert.equal(calls.length, 2);

  // title-resolver reads ONLY collection cache for collections
  const rev = collectionRevision(m, null, m.files);
  assert.equal(cachedCollectionCover({ magnetId: m.id, revision: rev }).poster, body.poster);
  const meta = resolveRelease({ name: m.name, tid: "magnet:" + m.id, collection: true, kind: "movie", magnetId: m.id, magnet: m, collectionVideos: m.files });
  assert.equal(meta.poster, "/api/poster/img/w500/hp-ru.jpg");
  const wrongRevMeta = resolveRelease({ name: m.name, tid: "magnet:" + m.id, collection: true, kind: "movie", magnetId: m.id, magnet: m, collectionVideos: [m.files[0]] });
  assert.equal(wrongRevMeta.poster, undefined);
});

test("ambiguous collection title uses parts verification against confirmed film IDs", async t => {
  const m = registerCollection(1002, "Avengers Collection (2012-2019)", [
    video("01. The Avengers (2012).mkv"),
    video("02. Avengers Age of Ultron (2015).mkv")
  ]);

  // Seed confirmed film part caches via part=1
  t.mock.method(axios, "get", async (url, { params }) => {
    if (url.endsWith("/search/multi")) {
      if (/ultron/i.test(params.query)) return { data: { results: [{ id: 99861, media_type: "movie", title: "Avengers: Age of Ultron", release_date: "2015-05-01", poster_path: "/ultron.jpg" }] } };
      return { data: { results: [{ id: 24428, media_type: "movie", title: "The Avengers", release_date: "2012-05-04", poster_path: "/av1.jpg" }] } };
    }
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    if (url.includes("/movie/")) return { data: { id: 1, runtime: 140, belongs_to_collection: null } };
    if (url.endsWith("/search/collection")) {
      return { data: { results: [
        { id: 111, name: "Avengers Collection" },
        { id: 86311, name: "Avengers Collection" }
      ] } };
    }
    if (url.endsWith("/collection/111")) return { data: { id: 111, name: "Avengers Collection", poster_path: "/wrong.jpg", parts: [{ id: 999999 }] } };
    if (url.endsWith("/collection/86311")) return { data: { id: 86311, name: "Мстители (Коллекция)", poster_path: "/avengers-col.jpg", parts: [{ id: 24428 }, { id: 99861 }] } };
    assert.fail(`Unexpected URL ${url}`);
  });

  await searchPoster(m.files[0].path, { collectionPart: true, magnetId: String(m.id) });
  await searchPoster(m.files[1].path, { collectionPart: true, magnetId: String(m.id) });

  const body = await searchPoster(m.name, { scope: "collection", magnetId: String(m.id) });
  assert.equal(body.poster, "/api/poster/img/w500/avengers-col.jpg");
  assert.equal(body.tmdb_collection_id, 86311);
  assert.equal(body.tid, null);
});

test("composition fallback requires >= 2 distinct films and rejects competing collections, duplicates, or mixed sets", async t => {
  const mkPartsAndMatch = async (id, title, files, movieMap, colMap) => {
    const m = registerCollection(id, title, files);
    const mock = t.mock.method(axios, "get", async (url, { params }) => {
      if (url.endsWith("/search/multi")) {
        const entry = Object.entries(movieMap).find(([k]) => params.query.toLowerCase().includes(k));
        return { data: { results: entry ? [entry[1]] : [] } };
      }
      if (url.endsWith("/translations")) return { data: { translations: [] } };
      if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
      if (url.endsWith("/search/collection")) return { data: { results: [] } };
      const colMatch = /\/collection\/(\d+)$/.exec(url);
      if (colMatch) return { data: colMap[Number(colMatch[1])] };
      const movMatch = /\/movie\/(\d+)$/.exec(url);
      if (movMatch) {
        const mid = Number(movMatch[1]);
        const entry = Object.values(movieMap).find(x => x.id === mid);
        return { data: { id: mid, belongs_to_collection: entry?.cid ? { id: entry.cid } : null } };
      }
      return { data: {} };
    });
    for (const f of files) {
      await searchPoster(f.path, { collectionPart: true, magnetId: String(m.id) });
    }
    const res = await searchPoster(m.name, { scope: "collection", magnetId: String(m.id) });
    mock.mock.restore();
    return res;
  };

  // Two distinct films in same collection -> confirmed match
  const ok = await mkPartsAndMatch(
    1010, "MCU Compilation",
    [video("01. Iron Man (2008).mkv"), video("02. Iron Man 2 (2010).mkv")],
    {
      "iron man 2": { id: 10138, media_type: "movie", title: "Iron Man 2", release_date: "2010-05-07", poster_path: "/im2.jpg", cid: 131292 },
      "iron man": { id: 1726, media_type: "movie", title: "Iron Man", release_date: "2008-05-02", poster_path: "/im1.jpg", cid: 131292 }
    },
    { 131292: { id: 131292, name: "Iron Man Collection", poster_path: "/im-col.jpg", parts: [{ id: 1726 }, { id: 10138 }] } }
  );
  assert.equal(ok.poster, "/api/poster/img/w500/im-col.jpg");
  assert.equal(ok.tmdb_collection_id, 131292);

  // Duplicate copies of the SAME movie ID -> NOT enough (only 1 distinct movie)
  const dup = await mkPartsAndMatch(
    1011, "Dup Only Collection",
    [video("01. Iron Man (2008) 1080p.mkv"), video("02. Iron Man (2008) 4K.mkv")],
    { "iron man": { id: 1726, media_type: "movie", title: "Iron Man", release_date: "2008-05-02", poster_path: "/im1.jpg", cid: 131292 } },
    { 131292: { id: 131292, name: "Iron Man Collection", poster_path: "/im-col.jpg", parts: [{ id: 1726 }] } }
  );
  assert.equal(dup.poster, null);
  assert.equal(dup.tmdb_collection_id, null);

  // Competing collections (conflict of subseries) -> null
  const conflict = await mkPartsAndMatch(
    1012, "Mixed Subseries Collection",
    [video("01. Iron Man (2008).mkv"), video("02. Thor (2011).mkv")],
    {
      "iron man": { id: 1726, media_type: "movie", title: "Iron Man", release_date: "2008-05-02", poster_path: "/im1.jpg", cid: 131292 },
      "thor": { id: 10195, media_type: "movie", title: "Thor", release_date: "2011-05-06", poster_path: "/thor.jpg", cid: 131296 }
    },
    {
      131292: { id: 131292, name: "Iron Man Collection", poster_path: "/im-col.jpg", parts: [{ id: 1726 }] },
      131296: { id: 131296, name: "Thor Collection", poster_path: "/thor-col.jpg", parts: [{ id: 10195 }] }
    }
  );
  assert.equal(conflict.poster, null);
  assert.equal(conflict.tmdb_collection_id, null);

  // Author compilation (one film in collection, one standalone null) -> null
  const mixed = await mkPartsAndMatch(
    1013, "Best Movies Compilation",
    [video("01. Iron Man (2008).mkv"), video("02. Inception (2010).mkv")],
    {
      "iron man": { id: 1726, media_type: "movie", title: "Iron Man", release_date: "2008-05-02", poster_path: "/im1.jpg", cid: 131292 },
      "inception": { id: 27205, media_type: "movie", title: "Inception", release_date: "2010-07-16", poster_path: "/inc.jpg", cid: null }
    },
    { 131292: { id: 131292, name: "Iron Man Collection", poster_path: "/im-col.jpg", parts: [{ id: 1726 }] } }
  );
  assert.equal(mixed.poster, null);
  assert.equal(mixed.tmdb_collection_id, null);
});

test("collection without poster_path returns confirmed null with tmdb_collection_id", async t => {
  const m = registerCollection(1020, "Posterless Trilogy", [
    video("01. Part A (2010).mkv"),
    video("02. Part B (2012).mkv")
  ]);
  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/search/collection")) return { data: { results: [{ id: 555, name: "Posterless Trilogy", poster_path: null }] } };
    if (url.endsWith("/collection/555")) return { data: { id: 555, name: "Posterless Trilogy", poster_path: null, parts: [] } };
    assert.fail(`Unexpected URL ${url}`);
  });
  const body = await searchPoster(m.name, { scope: "collection", magnetId: String(m.id) });
  assert.equal(body.poster, null);
  assert.equal(body.tmdb_collection_id, 555);
  assert.equal(body.matcher_version, 4);
  assert.equal(body.provisional, undefined);
});

test("429 Retry-After returns provisional with no-store and does not save final miss; concurrent calls coalesce", async t => {
  const m = registerCollection(1030, "Rate Limited Collection", [
    video("01. One (2010).mkv"),
    video("02. Two (2012).mkv")
  ]);
  let calls = 0;
  t.mock.method(axios, "get", async () => {
    calls++;
    await new Promise(r => setTimeout(r, 20));
    const err = new Error("Too Many Requests");
    err.response = { status: 429, headers: { "retry-after": "2" } };
    throw err;
  });

  const app = makeApp();
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const [r1, r2] = await Promise.all([
    httpGet(server.address().port, `/api/poster?scope=collection&magnetId=${m.id}&q=${encodeURIComponent(m.name)}`),
    httpGet(server.address().port, `/api/poster?scope=collection&magnetId=${m.id}&q=${encodeURIComponent(m.name)}`)
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r1.cacheControl, "private, no-store");
  assert.equal(r1.data.provisional, true);
  assert.equal(r1.data.lookupUnavailable, true);
  assert.equal(r2.data.provisional, true);
  // Coalesced into a single search run (<= 2 variants tried once)
  assert.ok(calls <= 2, `Expected coalesced calls <= 2, got ${calls}`);

  // Immediate repeat respects short Retry-After cooldown (0 extra TMDB calls)
  const callsAfter = calls;
  const r3 = await httpGet(server.address().port, `/api/poster?scope=collection&magnetId=${m.id}&q=${encodeURIComponent(m.name)}`);
  assert.equal(r3.data.provisional, true);
  assert.equal(calls, callsAfter);

  // Regular movie magnet rejected for scope=collection
  registerCollection(1031, "Solo Movie (2024)", [video("Solo.2024.mkv")]);
  const bad = await httpGet(server.address().port, `/api/poster?scope=collection&magnetId=1031&q=Solo`);
  assert.equal(bad.status, 400);
});

test("budget caps TMDB calls at 6 per cold collection search", async t => {
  const m = registerCollection(1040, "Huge Ambiguous Collection", Array.from({ length: 10 }, (_, i) => video(`0${i}. Film ${i} (${2000 + i}).mkv`)));
  let calls = 0;
  t.mock.method(axios, "get", async url => {
    calls++;
    if (url.endsWith("/search/collection")) {
      return { data: { results: Array.from({ length: 6 }, (_, i) => ({ id: 200 + i, name: "Huge Ambiguous Collection" })) } };
    }
    return { data: { id: 200, name: "Huge Ambiguous Collection", poster_path: "/x.jpg", parts: [] } };
  });
  const body = await searchPoster(m.name, { scope: "collection", magnetId: String(m.id) });
  assert.ok(calls <= 6, `Expected <= 6 TMDB calls, got ${calls}`);
  assert.equal(body.poster, null);
});

test("disk cache invalidates matcher v3 collection negative entries", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-posters-col-migrate-"));
  const m = { id: 2001, name: "Legacy Collection", statusCode: 4, files: [video("A (2001).mkv"), video("B (2002).mkv")] };
  const rev = collectionRevision(m, null, m.files);
  const oldKey = `cc:${m.id}:${rev}:ru-RU:v3`;
  const freshKey = `cc:${m.id}:${rev}:ru-RU:v4`;
  fs.writeFileSync(path.join(dir, "poster-lookup-cache.json"), JSON.stringify({
    lookup: [], hero: [], collection: [],
    collectionCovers: [
      [oldKey, { at: Date.now(), matcherVersion: 3, lang: "ru-RU", revision: rev, body: { poster: null, type: "collection", scope: "collection", tid: null } }],
      [freshKey, { at: Date.now(), matcherVersion: 4, lang: "ru-RU", revision: rev, body: { poster: "/api/poster/img/w500/fresh.jpg", type: "collection", scope: "collection", tmdb_collection_id: 77, tid: null, matcher_version: 4 } }]
    ],
    tmdbCollections: [[`77\0ru-RU`, { at: Date.now(), data: { id: 77, name: "Fresh", poster_path: "/fresh.jpg", partIds: [1, 2] } }]]
  }));
  const prevDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  // Isolate fresh module require to simulate server restart
  const configPath = require.resolve("../src/config");
  const postersPath = require.resolve("../src/services/posters");
  const savedConfig = require.cache[configPath];
  const savedPosters = require.cache[postersPath];
  delete require.cache[configPath];
  delete require.cache[postersPath];
  try {
    const freshPosters = require("../src/services/posters");
    assert.equal(freshPosters.cachedCollectionCover({ magnetId: m.id, revision: rev }).poster, "/api/poster/img/w500/fresh.jpg");
    // v3 negative entry alone must be dropped
    assert.equal(freshPosters.cachedCollectionCover({ magnetId: 9999, revision: rev }), null);
  } finally {
    process.env.DATA_DIR = prevDir;
    require.cache[configPath] = savedConfig;
    require.cache[postersPath] = savedPosters;
  }
});

test("cold /api/library does not call TMDB for collections", async t => {
  treeCache.set(3001, [video("01. A (2001).mkv"), video("02. B (2002).mkv")]);
  let tmdbCalls = 0;
  t.mock.method(axios, "post", async url => {
    assert.ok(url.endsWith("/magnet/status"));
    return { status: 200, data: { data: { magnets: [{ id: 3001, filename: "Some Trilogy (2001-2002)", statusCode: 4 }] } } };
  });
  t.mock.method(axios, "get", async () => { tmdbCalls++; assert.fail("Unexpected TMDB call"); });

  const app = makeApp();
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const res = await httpGet(server.address().port, "/api/library");
  assert.equal(res.status, 200);
  assert.equal(tmdbCalls, 0);
});

test("stripCollectionSuffix strips Russian and English collection suffixes with Unicode boundaries", async t => {
  const cases = [
    {
      id: 4001,
      name: "Гарри Поттер (2001-2011) 1080p",
      files: [video("01. Философский камень (2001).mkv"), video("02. Тайная комната (2002).mkv")],
      tmdbId: 91241,
      tmdbName: "Гарри Поттер (Коллекция)",
      posterPath: "/hp-unicode.jpg"
    },
    {
      id: 4002,
      name: "Властелин колец / The Lord of the Rings (2001-2003)",
      files: [video("01. Братство Кольца (2001).mkv"), video("02. Две крепости (2002).mkv")],
      tmdbId: 90119,
      tmdbName: "Властелин колец (Сборник)",
      posterPath: "/lotr-unicode.jpg"
    },
    {
      id: 4003,
      name: "The Matrix Collection",
      files: [video("01. The Matrix (1999).mkv"), video("02. The Matrix Reloaded (2003).mkv")],
      tmdbId: 92344,
      tmdbName: "The Matrix Collection",
      posterPath: "/matrix-unicode.jpg"
    }
  ];

  let active = null;
  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/search/collection")) {
      return { data: { results: [{ id: active.tmdbId, name: active.tmdbName, poster_path: active.posterPath }] } };
    }
    if (url.endsWith(`/collection/${active.tmdbId}`)) {
      return { data: { id: active.tmdbId, name: active.tmdbName, poster_path: active.posterPath, parts: [] } };
    }
    assert.fail(`Unexpected TMDB URL: ${url}`);
  });

  for (const c of cases) {
    active = c;
    const m = registerCollection(c.id, c.name, c.files);
    const body = await searchPoster(m.name, { scope: "collection", magnetId: String(m.id) });
    assert.equal(body.poster, `/api/poster/img/w500${c.posterPath}`, c.name);
    assert.equal(body.tmdb_collection_id, c.tmdbId, c.name);
    assert.equal(body.type, "collection", c.name);
    assert.equal(body.scope, "collection", c.name);
  }
});

test("cold GET /api/poster with part=1 resolves nested collection film from full path and keeps unmatched tid empty", async t => {
  const neighborPath = "Phase 1/01. Железный человек Iron Man (2008) 1080p.mkv";
  const targetPath = "Phase 2/02. Тор 2 Царство тьмы Thor The Dark World (2013) BDRip 1080p HEVC/02.mkv";
  const unmatchedPath = "Phase 3/03. Несуществующий фильм Ghost Entry (2019) WEB-DL 1080p/03.mkv";
  const m = registerCollection(5001, "Marvel Cinematic Universe Collection (2008-2019) 1080p", [
    video("01. Железный человек Iron Man (2008) 1080p.mkv", neighborPath),
    video("02.mkv", targetPath),
    video("03.mkv", unmatchedPath)
  ]);

  const queried = [];
  t.mock.method(axios, "get", async (url, { params }) => {
    if (url.endsWith("/search/multi") || url.endsWith("/search/movie")) {
      const q = String(params.query || "");
      queried.push(q);
      if (/thor|тор/i.test(q)) {
        return { data: { results: [
          { id: 1726, media_type: "movie", title: "Iron Man", original_title: "Iron Man", release_date: "2008-05-02", poster_path: "/im1.jpg", vote_count: 5000 },
          { id: 76338, media_type: "movie", title: "Тор 2: Царство тьмы", original_title: "Thor: The Dark World", release_date: "2013-11-08", poster_path: "/thor2.jpg", vote_count: 4000 }
        ] } };
      }
      if (/iron man|железный человек/i.test(q)) {
        return { data: { results: [
          { id: 1726, media_type: "movie", title: "Железный человек", original_title: "Iron Man", release_date: "2008-05-02", poster_path: "/im1.jpg", vote_count: 5000 }
        ] } };
      }
      // Return only the neighboring film for unmatched queries to ensure no wrong binding.
      return { data: { results: [
        { id: 1726, media_type: "movie", title: "Железный человек", original_title: "Iron Man", release_date: "2008-05-02", poster_path: "/im1.jpg", vote_count: 5000 }
      ] } };
    }
    if (url.endsWith("/translations")) return { data: { translations: [] } };
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    if (url.endsWith("/movie/76338")) return { data: { id: 76338, runtime: 112, belongs_to_collection: { id: 131296 } } };
    if (url.endsWith("/movie/1726")) return { data: { id: 1726, runtime: 126, belongs_to_collection: { id: 131292 } } };
    assert.fail(`Unexpected TMDB call ${url}`);
  });

  const app = makeApp();
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const hit = await httpGet(
    server.address().port,
    `/api/poster?q=${encodeURIComponent(targetPath)}&magnetId=${m.id}&part=1&type=movie`
  );
  assert.equal(hit.status, 200);
  assert.equal(hit.data.tid, "tmdb:movie:76338");
  assert.notEqual(hit.data.tid, "tmdb:movie:1726");
  assert.ok(queried.some(q => /thor|тор/i.test(q)), `Expected query from parent path, got: ${JSON.stringify(queried)}`);

  const miss = await httpGet(
    server.address().port,
    `/api/poster?q=${encodeURIComponent(unmatchedPath)}&magnetId=${m.id}&part=1&type=movie`
  );
  assert.equal(miss.status, 200);
  assert.ok(!miss.data.tid, `Expected empty tid for unmatched film, got: ${miss.data.tid}`);
  assert.equal(miss.data.poster, null);
});

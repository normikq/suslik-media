"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-tmdb-tools-test-"));
process.env.TMDB_API_KEY = "test-tmdb-key";

const test = require("node:test");
const assert = require("node:assert/strict");

const tmdbFresh = require("../src/services/tmdb-fresh");
const tools = require("../src/services/tmdb-tools");

const NOW = Date.parse("2026-11-01T12:00:00Z");

test.beforeEach(() => {
  tools._reset();
  tmdbFresh._reset();
});

test("resolveGenreIds maps Russian and English genres differently for movie and series", () => {
  assert.deepEqual(tools.resolveGenreIds(["боевик", "sci-fi", "ужасы"], "movie"), [28, 878, 27]);
  assert.deepEqual(tools.resolveGenreIds(["боевик", "фантастика", "военный"], "series"), [10759, 10765, 10768]);
});

test("get_fresh_catalog returns cached candidates without network calls", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    const results = p === "/trending/movie/week" && u.searchParams.get("page") === "1"
      ? [{ id: 7, title: "Трендовый фильм", original_title: "Trend Movie", release_date: "2026-09-01", genre_ids: [53], vote_average: 7.5 }]
      : [];
    return { ok: true, status: 200, json: async () => ({ results }) };
  });
  await tmdbFresh.refreshIfNeeded({ force: true, now: NOW });

  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("should not call network"); });
  const res = await tools.executeTool("get_fresh_catalog", { kind: "movie", bucket: "trending", limit: 5 }, { now: NOW });
  assert.equal(calls, 0);
  assert.equal(res.ok, true);
  assert.equal(res.candidates[0].tid, "tmdb:movie:7");
});

test("discover_tmdb validates args, queries TMDB with mapped genres and caches results", async t => {
  let calls = 0;
  let lastUrl = "";
  t.mock.method(globalThis, "fetch", async url => {
    calls++;
    lastUrl = url;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        results: Array.from({ length: 25 }, (_, i) => ({
          id: 500 + i,
          title: `Кино ${i}`,
          original_title: `Movie ${i}`,
          release_date: "2026-04-01",
          genre_ids: [53],
          vote_average: 7.8,
          original_language: "ko",
          poster_path: `/m${i}.jpg`,
          overview: "Корейский триллер."
        }))
      })
    };
  });

  const bad = await tools.executeTool("discover_tmdb", { kind: "anime" }, { now: NOW });
  assert.equal(bad.error, "invalid_args");

  const res = await tools.executeTool("discover_tmdb", {
    kind: "movie",
    year_from: 2025,
    year_to: 2026,
    genres: ["триллер"],
    language: "ko",
    min_rating: 7.0,
    sort_by: "vote_average.desc"
  }, { now: NOW });
  assert.equal(res.ok, true);
  assert.equal(res.candidates.length, 20, "обрезано до 20");
  const u = new URL(lastUrl);
  assert.equal(u.pathname, "/3/discover/movie");
  assert.equal(u.searchParams.get("with_genres"), "53");
  assert.equal(u.searchParams.get("with_original_language"), "ko");
  assert.equal(u.searchParams.get("primary_release_date.lte"), "2026-11-01");

  const cached = await tools.executeTool("discover_tmdb", {
    kind: "movie",
    year_from: 2025,
    year_to: 2026,
    genres: ["триллер"],
    language: "ko",
    min_rating: 7.0,
    sort_by: "vote_average.desc"
  }, { now: NOW + 1000 });
  assert.equal(calls, 1, "второй вызов взят из LRU-кэша");
  assert.equal(cached.candidates.length, 20);
});

test("search_person_credits filters role, skips future releases and sorts newest first", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    if (p === "/search/person") {
      return { ok: true, status: 200, json: async () => ({ results: [{ id: 7467, name: "David Fincher" }] }) };
    }
    if (p === "/person/7467/combined_credits") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          cast: [{ id: 1, media_type: "movie", title: "Cameo", release_date: "2024-01-01", vote_count: 100 }],
          crew: [
            { id: 2, media_type: "movie", title: "The Killer", original_title: "The Killer", job: "Director", release_date: "2023-11-10", vote_count: 2000 },
            { id: 3, media_type: "movie", title: "Zodiac", original_title: "Zodiac", job: "Director", release_date: "2007-03-02", vote_count: 10000 },
            { id: 4, media_type: "movie", title: "Future Project", job: "Director", release_date: "2027-06-01", vote_count: 10 }
          ]
        })
      };
    }
    throw new Error("unexpected url: " + url);
  });

  const dir = await tools.executeTool("search_person_credits", { name: "David Fincher", role: "director" }, { now: NOW });
  assert.equal(dir.ok, true);
  assert.equal(dir.person, "David Fincher");
  assert.deepEqual(dir.candidates.map(c => c.original), ["The Killer", "Zodiac"]);

  const actor = await tools.executeTool("search_person_credits", { name: "David Fincher", role: "actor" }, { now: NOW });
  assert.deepEqual(actor.candidates.map(c => c.original), ["Cameo"]);
});

test("find_similar_tmdb supplements recommendations with similar when fewer than 10", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    if (p === "/search/movie") {
      return { ok: true, status: 200, json: async () => ({ results: [{ id: 10, title: "Прибытие", original_title: "Arrival", release_date: "2016-11-11" }] }) };
    }
    if (p === "/movie/10/recommendations") {
      return { ok: true, status: 200, json: async () => ({ results: [{ id: 11, title: "Интерстеллар", original_title: "Interstellar", release_date: "2014-11-07" }] }) };
    }
    if (p === "/movie/10/similar") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { id: 11, title: "Интерстеллар", original_title: "Interstellar", release_date: "2014-11-07" },
            { id: 12, title: "Контакт", original_title: "Contact", release_date: "1997-07-11" }
          ]
        })
      };
    }
    throw new Error("unexpected url: " + url);
  });

  const res = await tools.executeTool("find_similar_tmdb", { title: "Arrival", year: 2016, kind: "movie" }, { now: NOW });
  assert.equal(res.ok, true);
  assert.equal(res.source.tid, "tmdb:movie:10");
  assert.deepEqual(res.candidates.map(c => c.tid), ["tmdb:movie:11", "tmdb:movie:12"]);
});

test("graceful fallback returns tmdb_unavailable on TMDB failure", async t => {
  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status: 500, json: async () => ({}) }));
  const res = await tools.executeTool("discover_tmdb", { kind: "movie" }, { now: NOW });
  assert.deepEqual(res, { error: "tmdb_unavailable" });
});

test("discover_tmdb caps future releases and lowers vote_count.gte for current year", async t => {
  const seenUrls = [];
  t.mock.method(globalThis, "fetch", async url => {
    seenUrls.push(new URL(url));
    return { ok: true, status: 200, json: async () => ({ results: [] }) };
  });
  await tools.executeTool("discover_tmdb", { kind: "movie", year_from: 2026 }, { now: NOW });
  assert.equal(seenUrls[0].searchParams.get("primary_release_date.lte"), "2026-11-01");
  assert.equal(seenUrls[0].searchParams.get("vote_count.gte"), "15");

  await tools.executeTool("discover_tmdb", { kind: "series", year_from: 2026, sort_by: "vote_average.desc" }, { now: NOW });
  assert.equal(seenUrls[1].searchParams.get("first_air_date.lte"), "2026-11-01");
  assert.equal(seenUrls[1].searchParams.get("vote_count.gte"), "25");

  // Нормализация sort_by при несовпадении типа.
  await tools.executeTool("discover_tmdb", { kind: "series", sort_by: "primary_release_date.desc" }, { now: NOW });
  assert.equal(seenUrls[2].searchParams.get("sort_by"), "first_air_date.desc");
});

test("search_person_credits matches original_name and keys cache by UTC date", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    calls++;
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    if (p === "/search/person") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { id: 1, name: "Другой Актёр", original_name: "Other Actor" },
            { id: 2, name: "Дэвид Финчер", original_name: "David Fincher" }
          ]
        })
      };
    }
    if (p === "/person/2/combined_credits") {
      return { ok: true, status: 200, json: async () => ({ cast: [], crew: [] }) };
    }
    throw new Error("unexpected url: " + url);
  });
  const first = await tools.executeTool("search_person_credits", { name: "David Fincher", role: "director" }, { now: NOW });
  assert.equal(first.person, "Дэвид Финчер");
  assert.equal(calls, 2);
  // Тот же день — из кэша.
  await tools.executeTool("search_person_credits", { name: "David Fincher", role: "director" }, { now: NOW + 1000 });
  assert.equal(calls, 2);
  // Следующий день — свежий запрос (фильтр <= today мог измениться).
  await tools.executeTool("search_person_credits", { name: "David Fincher", role: "director" }, { now: NOW + 24 * 3600 * 1000 });
  assert.equal(calls, 4);
});

test("search_person_credits prefers an exact localized name over an earlier original-name match", async t => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async url => {
    const pathname = new URL(url).pathname.replace(/^\/3/, "");
    paths.push(pathname);
    const data = pathname === "/search/person" ? {
      results: [
        { id: 1, name: "Другой актёр", original_name: "Имя Актёра" },
        { id: 2, name: "Имя Актёра", original_name: "Different Name" }
      ]
    } : { cast: [], crew: [] };
    return { ok: true, status: 200, json: async () => data };
  });

  const result = await tools.executeTool("search_person_credits", { name: "Имя Актёра", role: "actor" }, { now: NOW });
  assert.equal(result.person, "Имя Актёра");
  assert.deepEqual(paths, ["/search/person", "/person/2/combined_credits"]);
});

test("find_similar_tmdb falls back to /similar when /recommendations fails", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    if (p === "/search/movie") {
      return { ok: true, status: 200, json: async () => ({ results: [{ id: 10, title: "Прибытие", original_title: "Arrival", release_date: "2016-11-11" }] }) };
    }
    if (p === "/movie/10/recommendations") {
      return { ok: false, status: 502, json: async () => ({}) };
    }
    if (p === "/movie/10/similar") {
      return { ok: true, status: 200, json: async () => ({ results: [{ id: 12, title: "Контакт", original_title: "Contact", release_date: "1997-07-11" }] }) };
    }
    throw new Error("unexpected url: " + url);
  });
  const res = await tools.executeTool("find_similar_tmdb", { title: "Arrival", year: 2016, kind: "movie" }, { now: NOW });
  assert.equal(res.ok, true);
  assert.deepEqual(res.candidates.map(c => c.tid), ["tmdb:movie:12"]);
});

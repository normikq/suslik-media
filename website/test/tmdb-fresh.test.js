"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-tmdb-fresh-test-"));
process.env.DATA_DIR = tmpDir;
process.env.TMDB_API_KEY = "test-tmdb-key";

const test = require("node:test");
const assert = require("node:assert/strict");

const config = require("../src/config");
const tmdbFresh = require("../src/services/tmdb-fresh");

const NOW = Date.parse("2026-11-01T12:00:00Z");

test.beforeEach(() => {
  tmdbFresh._reset();
  config.TMDB_API_KEY = "test-tmdb-key";
});

test("refresh collects endpoints, deduplicates by tid merging buckets, persists and reloads from disk", async t => {
  const longOverview = "Очень длинное описание фильма ".repeat(15).trim();
  const seenPaths = [];
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    seenPaths.push(p);
    let results = [];
    if (p === "/trending/movie/week" && u.searchParams.get("page") === "1") {
      results = [
        {
          id: 101,
          title: "Дюна: Мессия",
          original_title: "Dune: Messiah",
          release_date: "2026-10-01",
          genre_ids: [878, 12],
          vote_average: 8.24,
          original_language: "en",
          poster_path: "/dune3.jpg",
          overview: longOverview,
          popularity: 500,
          vote_count: 1200
        }
      ];
    } else if (p === "/movie/now_playing" && u.searchParams.get("page") === "1") {
      results = [
        {
          id: 101,
          title: "Дюна: Мессия",
          original_title: "Dune: Messiah",
          release_date: "2026-10-01",
          genre_ids: [878, 12],
          vote_average: 8.24,
          original_language: "en",
          poster_path: "/dune3.jpg",
          overview: "",
          popularity: 520,
          vote_count: 1200
        }
      ];
    } else if (p === "/trending/tv/week" && u.searchParams.get("page") === "1") {
      results = [
        {
          id: 202,
          name: "Разделение",
          original_name: "Severance",
          first_air_date: "2022-02-18",
          genre_ids: [18, 9648],
          vote_average: 8.7,
          original_language: "en",
          poster_path: "/sev.jpg",
          overview: "Сотрудники разделяют рабочую и личную память.",
          popularity: 300,
          vote_count: 900
        }
      ];
    } else if (p === "/discover/movie" && u.searchParams.get("page") === "1") {
      results = Array.from({ length: 5 }, (_, i) => ({
        id: 300 + i,
        title: `Новинка ${i}`,
        original_title: `Recent ${i}`,
        release_date: "2026-05-10",
        genre_ids: [53],
        vote_average: 7.0 + i * 0.1,
        original_language: "fr",
        poster_path: `/r${i}.jpg`,
        overview: "Триллер.",
        popularity: 50 + i,
        vote_count: 80
      }));
    }
    return { ok: true, status: 200, json: async () => ({ results }) };
  });

  const ok = await tmdbFresh.refreshIfNeeded({ force: true, now: NOW });
  assert.equal(ok, true);
  assert.ok(seenPaths.includes("/trending/movie/week"));
  assert.ok(seenPaths.includes("/trending/tv/week"));
  assert.ok(seenPaths.includes("/movie/now_playing"));
  assert.ok(seenPaths.includes("/tv/on_the_air"));
  assert.ok(seenPaths.includes("/discover/movie"));
  assert.ok(seenPaths.includes("/discover/tv"));

  const snap = tmdbFresh.getSnapshot();
  assert.equal(snap.length, 7);
  const dune = snap.find(x => x.tid === "tmdb:movie:101");
  assert.ok(dune);
  assert.deepEqual(dune.buckets, ["trending", "now_playing"]);
  assert.equal(dune.poster, "/api/poster/img/w342/dune3.jpg");
  assert.equal(dune.rating, 8.2);
  assert.ok(dune.overview.length <= 180);
  assert.deepEqual(dune.genres, ["фантастика", "приключения"]);

  // Фильтрация через selectCandidates.
  assert.deepEqual(tmdbFresh.selectCandidates({ kind: "series" }).map(x => x.tid), ["tmdb:tv:202"]);
  assert.deepEqual(tmdbFresh.selectCandidates({ bucket: "now_playing" }).map(x => x.tid), ["tmdb:movie:101"]);
  assert.equal(tmdbFresh.selectCandidates({ genres: ["триллер"], limit: 3 }).length, 3);
  assert.deepEqual(tmdbFresh.selectCandidates({ yearFrom: 2020, yearTo: 2024 }).map(x => x.tid), ["tmdb:tv:202"]);

  // Сохранение на диск и загрузка после сброса памяти.
  tmdbFresh.flushCache();
  assert.ok(fs.existsSync(config.TMDB_FRESH_CACHE_FILE));
  tmdbFresh._reset({ reload: true });
  assert.equal(tmdbFresh.getSnapshot().length, 7);
  assert.equal(tmdbFresh.status(NOW).stale, false);
  assert.equal(tmdbFresh.status(NOW + 13 * 3600 * 1000).stale, true);
});

test("caps index at 500 unique items and coalesces concurrent refreshes", async t => {
  let fetchCount = 0;
  t.mock.method(globalThis, "fetch", async url => {
    fetchCount++;
    await new Promise(r => setTimeout(r, 5));
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    const results = p === "/discover/movie" && u.searchParams.get("page") === "1"
      ? Array.from({ length: 600 }, (_, i) => ({
        id: 1000 + i,
        title: `Film ${i}`,
        original_title: `Film ${i}`,
        release_date: "2026-01-01",
        genre_ids: [18],
        vote_average: 6.5,
        original_language: "en",
        popularity: 600 - i,
        vote_count: 100
      }))
      : [];
    return { ok: true, status: 200, json: async () => ({ results }) };
  });

  const [a, b] = await Promise.all([
    tmdbFresh.refreshIfNeeded({ force: true, now: NOW }),
    tmdbFresh.refreshIfNeeded({ force: true, now: NOW })
  ]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(fetchCount, 12, "две параллельные попытки выполнили один набор из 12 запросов");
  assert.equal(tmdbFresh.getSnapshot().length, 500);
});

test("without TMDB_API_KEY does nothing and returns empty list; total failure keeps old cache", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    const results = p === "/trending/movie/week" && u.searchParams.get("page") === "1"
      ? [{ id: 55, title: "Ок", original_title: "Ok", release_date: "2026-03-01", genre_ids: [18] }]
      : [];
    return { ok: true, status: 200, json: async () => ({ results }) };
  });
  await tmdbFresh.refreshIfNeeded({ force: true, now: NOW });
  assert.equal(tmdbFresh.getSnapshot().length, 1);

  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  const failed = await tmdbFresh.refreshIfNeeded({ force: true, now: NOW + 1000 });
  assert.equal(failed, false);
  assert.equal(tmdbFresh.getSnapshot().length, 1, "старый кэш сохранён при полном сбое");

  config.TMDB_API_KEY = "";
  assert.deepEqual(tmdbFresh.getSnapshot(), []);
  assert.deepEqual(tmdbFresh.selectCandidates({ kind: "movie" }), []);
  assert.equal(await tmdbFresh.refreshIfNeeded({ force: true, now: NOW + 2000 }), false);
});

test("all endpoints succeeding can replace a full cache with fewer unique results", async t => {
  let count = 20;
  let firstId = 1000;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async url => {
    requests++;
    const u = new URL(url);
    const results = u.pathname === "/3/discover/movie" && u.searchParams.get("page") === "1"
      ? Array.from({ length: count }, (_, i) => ({
        id: firstId + i,
        title: `Film ${firstId + i}`,
        release_date: "2026-04-01"
      }))
      : [];
    return { ok: true, status: 200, json: async () => ({ results }) };
  });
  assert.equal(await tmdbFresh.refreshIfNeeded({ force: true, now: NOW }), true);
  assert.equal(tmdbFresh.getSnapshot().length, 20);

  count = 9;
  firstId = 2000;
  requests = 0;
  const next = NOW + 24 * 3600 * 1000;
  assert.equal(await tmdbFresh.refreshIfNeeded({ now: next }), true);
  assert.equal(requests, 12);
  assert.equal(tmdbFresh.status(next).updatedAt, next);
  assert.deepEqual(tmdbFresh.getSnapshot().map(item => item.tid),
    Array.from({ length: count }, (_, i) => `tmdb:movie:${firstId + i}`));
});

test("partial failure of most endpoints does not overwrite a full cache", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    const results = p === "/discover/movie" && u.searchParams.get("page") === "1"
      ? Array.from({ length: 40 }, (_, i) => ({
        id: 2000 + i,
        title: `Film ${i}`,
        original_title: `Film ${i}`,
        release_date: "2026-04-01",
        genre_ids: [18]
      }))
      : [];
    return { ok: true, status: 200, json: async () => ({ results }) };
  });
  assert.equal(await tmdbFresh.refreshIfNeeded({ force: true, now: NOW }), true);
  assert.equal(tmdbFresh.getSnapshot().length, 40);

  // Ответил только 1 из 12 запросов с 2 фильмами — полный кэш из 40 должен сохраниться.
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/3/, "");
    if (p === "/tv/on_the_air" && u.searchParams.get("page") === "1") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { id: 99, name: "Show A", original_name: "Show A", first_air_date: "2026-01-01" },
            { id: 100, name: "Show B", original_name: "Show B", first_air_date: "2026-01-02" }
          ]
        })
      };
    }
    return { ok: false, status: 500, json: async () => ({}) };
  });
  assert.equal(await tmdbFresh.refreshIfNeeded({ force: true, now: NOW + 1000 }), false);
  assert.equal(tmdbFresh.getSnapshot().length, 40, "полный кэш не затёрт частичным сбоем");
});

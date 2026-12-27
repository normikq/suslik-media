"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-posters-test-"));
process.env.TMDB_API_KEY = "test-tmdb-key";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

// Ответы TMDB search/multi по тексту запроса
const TMDB = {
  "shogun": [
    { id: 1, media_type: "tv", name: "Shōgun", first_air_date: "1980-09-15", poster_path: "/old.jpg" },
    { id: 2, media_type: "tv", name: "Shōgun", first_air_date: "2024-02-27", poster_path: "/new.jpg" }
  ],
  "dune": [
    { id: 3, media_type: "movie", title: "Dune", release_date: "1984-12-14", poster_path: "/dune84.jpg" },
    { id: 4, media_type: "movie", title: "Dune", release_date: "2021-09-15", poster_path: "/dune21.jpg", vote_count: 15000 }
  ],
  "frieren beyond journey's end": [
    { id: 5, media_type: "tv", name: "Frieren", first_air_date: "2023-09-29", poster_path: "/frieren.jpg" }
  ],
  "2012": [
    { id: 6, media_type: "movie", title: "2012", release_date: "2009-11-10", poster_path: "/2012.jpg" }
  ],
  "interstellar": [
    { id: 17, media_type: "movie", title: "Interstellar", original_title: "Interstellar", release_date: "2014-11-05", poster_path: "/interstellar.jpg" }
  ],
  "интерстеллар / interstellar": [
    { id: 17, media_type: "movie", title: "Интерстеллар", original_title: "Interstellar", release_date: "2014-11-05", poster_path: "/interstellar.jpg" }
  ],
  "harry potter": [
    { id: 7, media_type: "movie", title: "Harry Potter", release_date: "2001-11-16", poster_path: "/hp2001.jpg" }
  ],
  "zavod": [
    { id: 9, media_type: "movie", original_language: "sl", release_date: "2018-01-01", poster_path: "/zavod-sl.jpg", vote_count: 3, popularity: 1 }
  ],
  "завод": [
    { id: 10, media_type: "movie", original_language: "ru", original_title: "Завод", release_date: "2018-09-07", poster_path: "/zavod-ru.jpg", vote_count: 84, popularity: 4 },
    { id: 11, media_type: "movie", original_language: "ru", release_date: "2019-01-01", poster_path: "/zavod-near.jpg", vote_count: 200, popularity: 10 }
  ],
  "брат": [
    { id: 12, media_type: "movie", original_language: "ru", original_title: "Брат", release_date: "1997-05-17", poster_path: "/brat-ru.jpg", vote_count: 400 }
  ],
  "одиночка": [
    { id: 13, media_type: "movie", original_language: "en", release_date: "2010-01-01", poster_path: "/other-language.jpg", vote_count: 150, popularity: 10 },
    { id: 14, media_type: "movie", original_language: "ru", release_date: "2010-01-01", poster_path: "/few-votes.jpg", vote_count: 8, popularity: 8 },
    { id: 15, media_type: "movie", original_language: "ru", release_date: "2010-01-01", poster_path: "/less-popular.jpg", vote_count: 40, popularity: 1 },
    { id: 16, media_type: "movie", original_language: "ru", release_date: "2010-01-01", poster_path: "/popular.jpg", vote_count: 40, popularity: 5 }
  ]
};
const HERO_DETAILS = {
  "/3/movie/2002": { id: 2002, title: "Обитель зла", release_date: "2002-03-15", overview: "Первый фильм.", poster_path: "/resident-2002.jpg", vote_average: 6.7 },
  "/3/tv/2002": { id: 2002, name: "Обитель зла", first_air_date: "2022-07-14", overview: "Сериал.", poster_path: "/resident-tv.jpg" },
  "/3/tv/2002/season/2": { air_date: "2024-07-14", overview: "Второй сезон.", vote_average: 8.2 },
  "/3/tv/2002/season/3": { air_date: "2026-07-14", overview: "Третий сезон.", vote_average: 7.4 }
};
const detailPaths = [];
const asked = [];
const multiQueries = [];
axios.get = async (url, { params }) => {
  const detailPath = new URL(url).pathname;
  if (HERO_DETAILS[detailPath]) {
    detailPaths.push(detailPath);
    return { data: HERO_DETAILS[detailPath] };
  }
  asked.push(params.query);
  if (url.endsWith("/search/multi")) multiQueries.push(params.query);
  if (url.endsWith("/search/tv") && params.query.toLowerCase() === "harry potter") {
    return { data: { results: [{ id: 8, name: "Harry Potter", first_air_date: "2026-12-25", poster_path: "/hp2026.jpg" }] } };
  }
  return { data: { results: TMDB[String(params.query).toLowerCase()] || [] } };
};

const { searchPoster } = require("../src/services/posters");
const { treeCache } = require("../src/services/alldebrid");
const titles = require("../src/services/titles");

test("poster lookup binds only a verified release and preserves existing title identities", async t => {
  treeCache.set(420, [{ path: "Dune (2021).mkv" }]);
  treeCache.set(421, [{ path: "Dune (2021).mkv" }]);
  t.after(() => {
    treeCache.delete(420);
    treeCache.delete(421);
  });
  const cid = "m:unrelated";
  titles.linkAlias("cid:" + cid, "tmdb:movie:2002");
  const verified = await searchPoster("Dune (2021)", { magnetId: 420, cid, type: "movie" });
  assert.equal(verified.tid, "tmdb:movie:4");
  assert.equal(titles.resolveTid("magnet:420"), verified.tid);
  const unrelated = await searchPoster("2012 (2009)", { magnetId: 420, cid, type: "movie" });
  assert.equal(unrelated.tid, "tmdb:movie:6");
  assert.equal(titles.resolveTid("magnet:420"), verified.tid);
  await searchPoster("Dune (1984)", { magnetId: 421, type: "movie" });
  assert.equal(titles.resolveTid("magnet:421"), "magnet:421");
  assert.equal(titles.resolveTid("cid:" + cid), "tmdb:movie:2002");
});

test("poster lookup binds unlabelled releases with a space-separated year or bilingual title", async t => {
  const releases = new Map([
    [422, { name: "Interstellar 2014 1080p", files: [{ path: "Interstellar 2014 1080p.mkv" }] }],
    [423, { name: "Интерстеллар / Interstellar", files: [{ path: "video.mkv" }] }],
    [424, { name: "Интерстеллар / Interstellar 2014 1080p", files: [{ path: "video.mkv" }] }]
  ]);
  t.mock.method(require("../src/services/library"), "watchMagnet", id => ({ id, ...releases.get(id) }));
  for (const [id, query] of [
    [422, "Interstellar (2014)"],
    [423, "Интерстеллар / Interstellar"],
    [424, "Interstellar (2014)"]
  ]) {
    const body = await searchPoster(query, { magnetId: id, type: "movie" });
    assert.equal(body.tid, "tmdb:movie:17");
    assert.equal(titles.resolveTid("magnet:" + id), body.tid);
  }
});

test("posters: «Название (год)» — результат TMDB того же года, год в запрос не уходит", async () => {
  assert.equal((await searchPoster("Shogun (2024)")).poster, "/api/poster/img/w500/new.jpg");
  assert.equal((await searchPoster("Shogun (1980)")).poster, "/api/poster/img/w500/old.jpg");
  const before = asked.length;
  assert.equal((await searchPoster("Dune (2021)")).poster, "/api/poster/img/w500/dune21.jpg");
  assert.deepEqual(asked.slice(before).filter(q => q !== undefined), ["Dune"]);
  assert.ok(!asked.some(q => /\(\d{4}\)/.test(q)));
});

test("posters: внутри года приоритет русского оригинала для кириллицы, затем голоса и популярность", async () => {
  assert.equal((await searchPoster("Одиночка (2010)")).poster, "/api/poster/img/w500/popular.jpg");
  assert.equal((await searchPoster("Одиночка (2011)")).poster, "/api/poster/img/w500/popular.jpg");
});

test("posters: обратная транслитерация при слабом совпадении или отсутствии кандидатов", async () => {
  const before = multiQueries.length;
  const zavod = await searchPoster("Zavod (2018)");
  assert.equal(zavod.title_ru, "Завод");
  assert.equal(zavod.poster, "/api/poster/img/w500/zavod-ru.jpg");
  const brat = await searchPoster("Brat (1997)");
  assert.equal(brat.title_ru, "Брат");
  assert.equal(brat.poster, "/api/poster/img/w500/brat-ru.jpg");
  assert.deepEqual(multiQueries.slice(before), ["Zavod", "Завод", "Brat", "Брат"]);
});

test("posters: кириллический фолбэк заменяет совпадение при достаточном перевесе русского оригинала", async () => {
  const cases = [
    { latin: "Raketa", cyrillic: "Ракета", language: "en", votes: 100 },
    { latin: "Kamen", cyrillic: "Камен", language: "ru", votes: 4 },
    { latin: "Nebo", cyrillic: "Небо", language: "ru", votes: 9, replace: true },
    { latin: "Burya", cyrillic: "Буря", language: "ru", votes: 100, fallbackYear: 2019 },
    { latin: "Luna", cyrillic: "Луна", language: "ru", votes: 0, latinVotes: 0 }
  ];
  for (const [i, { latin, cyrillic, language, votes, replace, fallbackYear = 2018, latinVotes = 3 }] of cases.entries()) {
    TMDB[latin.toLowerCase()] = [
      { id: 20 + i, media_type: "movie", original_language: "sl", release_date: "2018-01-01", poster_path: "/latin.jpg", vote_count: latinVotes }
    ];
    TMDB[cyrillic.toLowerCase()] = [
      { id: 30 + i, media_type: "movie", original_language: language, release_date: `${fallbackYear}-01-01`, poster_path: "/cyrillic.jpg", vote_count: votes, popularity: 10 }
    ];
    const body = await searchPoster(`${latin} (2018)`);
    assert.deepEqual(multiQueries.slice(-2), [latin, cyrillic]);
    assert.equal(body.poster, replace ? "/api/poster/img/w500/cyrillic.jpg" : "/api/poster/img/w500/latin.jpg", latin);
  }
});

test("posters: точный год русского оригинала по транслиту побеждает популярное совпадение ±1 год (Zavod 2018 vs Curfew 2019)", async () => {
  TMDB["zavod2"] = [
    { id: 40, media_type: "tv", name: "Curfew", original_language: "en", first_air_date: "2019-02-22", poster_path: "/curfew.jpg", vote_count: 160, popularity: 20 }
  ];
  TMDB["завод2"] = [
    { id: 41, media_type: "movie", original_language: "ru", original_title: "Завод", release_date: "2018-09-07", poster_path: "/zavod-ru.jpg", vote_count: 84, popularity: 4 }
  ];
  const before = multiQueries.length;
  const res = await searchPoster("Zavod2 (2018)");
  assert.deepEqual(multiQueries.slice(before), ["Zavod2", "Завод2"]);
  assert.equal(res.title_ru, "Завод");
  assert.equal(res.poster, "/api/poster/img/w500/zavod-ru.jpg");
});

test("posters: год ±1 подходит, без совпадения — без постера («Айда»: другой год не берём), без года — как раньше", async () => {
  assert.equal((await searchPoster("Frieren Beyond Journey's End (2024)")).poster, "/api/poster/img/w500/frieren.jpg");
  asked.length = 0;
  assert.equal((await searchPoster("Dune (1999)")).poster, null);
  // без совпадения в search/multi — ещё search/movie и search/tv с годом
  assert.ok(asked.length >= 3, `запросы: ${asked}`);
  assert.equal((await searchPoster("Dune")).poster, "/api/poster/img/w500/dune84.jpg");
  // название-год без скобок — не год
  assert.equal((await searchPoster("2012 (2009)")).poster, "/api/poster/img/w500/2012.jpg");
});

test("posters: запрос сериала не использует результат фильма с тем же названием", async () => {
  const film = await searchPoster("Harry Potter");
  assert.equal(film.poster, "/api/poster/img/w500/hp2001.jpg");
  for (const q of ["Harry Potter", "Harry Potter (2026)"]) {
    const show = await searchPoster(q, { type: "tv", hero: true });
    assert.equal(show.type, "tv");
    assert.equal(show.year, "2026");
    assert.equal(show.poster, "/api/poster/img/w500/hp2026.jpg");
  }
  assert.equal((await searchPoster("Harry Potter (2001)", { type: "tv" })).poster, null);
});

test("poster hero resolves a canonical movie or series directly, without title search", async () => {
  const count = multiQueries.length;
  const movie = await searchPoster("Обитель зла (2026)", { hero: true, tid: "tmdb:movie:2002" });
  assert.equal(movie.tid, "tmdb:movie:2002");
  assert.equal(movie.year, "2002");
  assert.equal(movie.poster, "/api/poster/img/w500/resident-2002.jpg");
  assert.equal(movie.overview, "Первый фильм.");
  assert.equal((await searchPoster("", { hero: true, tid: movie.tid })).rating, 6.7);

  const series = await searchPoster("", { hero: true, tid: "tmdb:tv:2002" });
  assert.equal(series.year, "2022");
  assert.equal(series.type, "tv");
  assert.equal(series.overview, "Сериал.");
  assert.equal(multiQueries.length, count);
  assert.deepEqual(detailPaths, ["/3/movie/2002", "/3/tv/2002"]);
});

test("poster hero rejects non-TMDB and malformed identity values", async () => {
  for (const tid of ["magnet:2002", "tmdb:movie:2002/anything", "tmdb:tv:9007199254740992", ["tmdb:tv:2002"]]) {
    await assert.rejects(searchPoster("Обитель зла", { hero: true, tid }), err => err.status === 400);
  }
});

test("poster hero caches seasons separately from the canonical series and from each other", async () => {
  const tid = "tmdb:tv:2002";
  await Promise.all([tid, "tmdb:movie:2002"].map(id => searchPoster("", { hero: true, tid: id })));
  const count = multiQueries.length;
  const before = detailPaths.length;
  const [second, third] = await Promise.all([2, 3].map(season => searchPoster("", { hero: true, tid, season })));
  assert.deepEqual([second.tid, second.season, second.year, second.overview, second.rating],
    [tid, 2, "2024", "Второй сезон.", 8.2]);
  assert.deepEqual([third.tid, third.season, third.year, third.overview, third.rating],
    [tid, 3, "2026", "Третий сезон.", 7.4]);
  assert.equal((await searchPoster("", { hero: true, tid, season: 2 })).year, "2024");
  assert.equal((await searchPoster("", { hero: true, tid })).year, "2022");
  assert.equal((await searchPoster("", { hero: true, tid: "tmdb:movie:2002", season: 2 })).year, "2002");
  assert.deepEqual(detailPaths.slice(before).sort(), ["/3/tv/2002/season/2", "/3/tv/2002/season/3"]);
  assert.equal(multiQueries.length, count);
});

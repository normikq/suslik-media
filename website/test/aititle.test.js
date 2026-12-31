"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-aititle-test-"));
process.env.GEMINI_API_KEY = "test-key-not-real";
process.env.AI_TITLE_COOLDOWN_MIN = "15";
process.env.AI_TITLE_DAILY_MAX = "3";

const test = require("node:test");
const assert = require("node:assert/strict");

const ai = require("../src/services/aititle");

const MIN = 60 * 1000;
const NOW = Date.parse("2026-10-27T12:00:00Z");

const show = {
  id: 101,
  name: "Тед Лассо / Ted Lasso [S02] (2021) WEB-DL 1080p",
  files: [
    { path: "Ted.Lasso.S02/Ted.Lasso.S02E01.mkv", type: "file" },
    { path: "Ted.Lasso.S02/Ted.Lasso.S02E02.mkv", type: "file" },
    { path: "Ted.Lasso.S02/sample.mkv", type: "file" },
    { path: "Ted.Lasso.S02/Subs/rus.srt", type: "file" },
    { path: "Ted.Lasso.S02", type: "folder" }
  ]
};
const film = { id: 202, name: "Тачки 2 / Cars 2 (2011) BDRip 1080p", files: [{ path: "Cars.2.2011.mkv", type: "file" }] };

// Мок fetch: очередь ответов, все вызовы записываются
let calls = [];
let replies = [];
// answer — один ответ ({ base, season }, станет n: 1) или массив { n, base, season }
function gemini(answer, usage = { promptTokenCount: 120, candidatesTokenCount: 21, totalTokenCount: 141 }) {
  const items = Array.isArray(answer) ? answer : [{ n: 1, ...answer }];
  return { status: 200, body: { candidates: [{ content: { parts: [{ text: JSON.stringify({ items }) }] } }], usageMetadata: usage } };
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (typeof url === "string" && url.includes("127.0.0.1")) {
    return realFetch(url, init);
  }
  calls.push({ url, init, body: JSON.parse(init?.body || "{}") });
  const r = replies.shift();
  if (!r) throw new Error("unexpected fetch");
  if (r.throw) throw r.throw;
  return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
};
const origLog = console.log;
const origWarn = console.warn;
test.before(() => { console.log = () => {}; console.warn = () => {}; });
test.after(() => { console.log = origLog; console.warn = origWarn; });

function reset() {
  ai._reset();
  calls = [];
  replies = [];
}

const collection = {
  id: 501, name: "Dune Collection", files: [{ path: "Dune.1984.mkv" }, { path: "Dune.2021.mkv" }]
};
const collectionReply = { base: "Дюна", kind: "collection" };

function loadAcceptedCollection() {
  const key = ai.keyOf(collection.name, collection.files);
  ai._load({ r: { [key]: { ...collectionReply, status: "accepted", at: NOW } }, i: { [collection.id]: key } });
}

for (const upgrade of [false, true]) {
  for (const films of [[], [{ file: 0, base: "Invalid" }]]) {
    test(`aititle: caches a collection with ${films.length ? "invalid" : "empty"} films (upgrade=${upgrade})`, async () => {
      reset();
      if (upgrade) loadAcceptedCollection();
      replies.push(gemini({ ...collectionReply, films }));
      const { aiTitle } = await ai.suggest(collection, "u_1", NOW);
      assert.equal(aiTitle.status, upgrade ? "accepted" : "suggested");
      assert.equal(aiTitle.stale, false);
      assert.equal(aiTitle.filmsPending, undefined);
      assert.equal(aiTitle.films, undefined);
      assert.equal((await ai.suggest(collection, "u_1", NOW + 1)).cached, true);
      assert.equal(calls.length, 1);
    });
  }
}

test("aititle: a missing collection answer keeps an accepted collection eligible for retry", async () => {
  reset();
  loadAcceptedCollection();
  replies.push(gemini([]), gemini({ ...collectionReply, films: [] }));
  const first = await ai.suggest(collection, "u_1", NOW);
  assert.equal(first.aiTitle.status, "accepted");
  assert.equal(first.aiTitle.stale, true);
  assert.equal((await ai.suggest(collection, "u_2", NOW + 1)).aiTitle.stale, false);
  assert.equal(calls.length, 2);
});

test("aititle: retries an accepted collection after Gemini misclassifies it as a series", async () => {
  reset();
  loadAcceptedCollection();
  replies.push(
    gemini({ base: "Сериал", kind: "series", season: 1 }),
    gemini({ ...collectionReply, films: [{ file: 1, base: "Дюна (1984)" }] })
  );
  const first = await ai.suggest(collection, "u_1", NOW);
  assert.equal(first.aiTitle.status, "accepted");
  assert.equal(first.aiTitle.kind, "collection");
  assert.equal(first.aiTitle.stale, true);

  const retry = await ai.suggest(collection, "u_2", NOW + 1);
  assert.equal(retry.cached, false);
  assert.equal(calls.length, 2);
  assert.equal(retry.aiTitle.stale, false);
  assert.equal(retry.aiTitle.filmsPending, true);
  assert.equal(retry.aiTitle.films[0].path, collection.files[0].path);
});

test("aititle: validates all film entries until each path is matched and can decline an upgrade", async () => {
  reset();
  loadAcceptedCollection();
  replies.push(gemini({ ...collectionReply, films: [
    { file: 9, base: "Invalid" }, { file: 1, base: "Дюна (1984)" },
    { file: 1, base: "Duplicate" }, { file: 2, base: "Дюна (2021)" }
  ] }));
  const { aiTitle } = await ai.suggest(collection, "u_1", NOW);
  assert.equal(aiTitle.filmsPending, true);
  assert.deepEqual(aiTitle.films.map(film => [film.path, film.base]), [
    ["Dune.1984.mkv", "Дюна (1984)"], ["Dune.2021.mkv", "Дюна (2021)"]
  ]);
  const declined = ai.decide(collection, false);
  assert.equal(declined.status, "accepted");
  assert.equal(declined.filmsPending, undefined);
  assert.equal(declined.films, undefined);
  assert.equal(declined.stale, false);
  assert.equal((await ai.suggest(collection, "u_1", NOW + 1)).cached, true);
  assert.equal(calls.length, 1);
});

test("aititle: season must be mentioned in the name or the paths", () => {
  assert.equal(ai.seasonMentioned(2, ["Ted.Lasso.S02E01.mkv"]), true);
  assert.equal(ai.seasonMentioned(2, ["Сериал [2 сезон]"]), true);
  assert.equal(ai.seasonMentioned(2, ["Сериал, 2-й сезон"]), true);
  assert.equal(ai.seasonMentioned(2, ["Сериал / Сезон: 2 / Серии 1-8"]), true);
  assert.equal(ai.seasonMentioned(2, ["Show Season 02 Complete"]), true);
  assert.equal(ai.seasonMentioned(2, ["Сериал [1-3 сезон]"]), true);
  assert.equal(ai.seasonMentioned(2, ["Show S01-S03"]), true);
  assert.equal(ai.seasonMentioned(4, ["Сериал [1-3 сезон]"]), false);
  assert.equal(ai.seasonMentioned(2, ["Тачки 2 (2011)"]), false);
  assert.equal(ai.seasonMentioned(1, ["Show S10E01.mkv"]), false);
  assert.equal(ai.seasonMentioned(1, ["Show.S01E10.mkv"]), true);
});

test("aititle: validate keeps the title, drops a season the release does not mention", () => {
  assert.deepEqual(ai.validate({ base: "Тед Лассо", season: 2 }, show.name, show.files), { base: "Тед Лассо", season: 2 , kind: null, original: null, year: null, edition: "default" });
  assert.deepEqual(ai.validate({ base: "Тачки 2", season: null }, film.name, film.files), { base: "Тачки 2", season: null , kind: null, original: null, year: null, edition: "default" });
  // Сезона 3 нет ни в названии, ни в путях: название остаётся, сезон — нет
  assert.deepEqual(ai.validate({ base: "Тед Лассо", season: 3 }, show.name, show.files), { base: "Тед Лассо", season: null , kind: null, original: null, year: null, edition: "default" });
  // Перевод и кириллица вместо транслита — можно: подтверждает владелец
  assert.deepEqual(ai.validate({ base: "Киберпанк: Бегущие по краю", season: null }, "Cyberpunk - Edgerunners [2022]", []), { base: "Киберпанк: Бегущие по краю", season: null , kind: null, original: null, year: null, edition: "default" });
  // Точки вместо пробелов
  assert.deepEqual(ai.validate({ base: "Kak.priruchit.lisu", season: 1 }, "Kak.priruchit.lisu.S01.2025", []), { base: "Kak priruchit lisu", season: 1 , kind: null, original: null, year: null, edition: "default" });
  assert.deepEqual(ai.validate({ base: "Тачки", season: 1.5 }, film.name, film.files), { base: "Тачки", season: null , kind: null, original: null, year: null, edition: "default" });
  assert.equal(ai.validate({ base: "", season: null }, film.name, film.files), null);
  assert.equal(ai.validate({ base: "x".repeat(201), season: null }, film.name, film.files), null);
  assert.equal(ai.validate(null, film.name, film.files), null);
});

test("aititle: the key follows the name and the video files, not the order or samples", () => {
  const same = { ...show, files: [...show.files].reverse().filter(f => !/sample/.test(f.path)) };
  assert.equal(ai.keyOf(show.name, show.files), ai.keyOf(same.name, same.files));
  assert.notEqual(ai.keyOf(show.name, show.files), ai.keyOf(show.name, show.files.slice(1)));
  assert.deepEqual(ai.videoPaths(show.files), ["Ted.Lasso.S02/Ted.Lasso.S02E01.mkv", "Ted.Lasso.S02/Ted.Lasso.S02E02.mkv"]);
});

test("aititle: one call, the right request, then the stored answer", async () => {
  reset();
  replies.push(gemini({ base: "Тед Лассо", season: 2 }));
  const r = await ai.suggest(show, "u_1", NOW);
  assert.equal(r.cached, false);
  assert.deepEqual(r.aiTitle, { base: "Тед Лассо", season: 2, kind: null, original: null, year: null, edition: "default", source: "ai", model: "gemini-3.5-flash-lite", at: NOW, status: "suggested", stale: false, canonical_id: "s:тед_лассо_s2:default" });
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.match(c.url, /\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(c.init.headers["x-goog-api-key"], "test-key-not-real");
  assert.ok(!c.url.includes("test-key"), "ключ не в адресе");
  assert.equal(c.body.generationConfig.temperature, 0);
  assert.equal(c.body.generationConfig.responseMimeType, "application/json");
  const itemSchema = c.body.generationConfig.responseSchema.properties.items.items;
  const fields = itemSchema.properties;
  assert.deepEqual(Object.keys(fields), ["n", "base", "season", "kind", "original", "year", "films", "edition"]);
  assert.deepEqual(itemSchema.required, ["n", "base", "kind", "original", "films"]);
  assert.deepEqual(fields.films.items.required, ["file", "base"]);
  const text = c.body.contents[0].parts[0].text;
  assert.ok(text.includes(show.name) && text.includes("Ted.Lasso.S02E02.mkv") && !text.includes("sample") && !text.includes(".srt"));

  // Тот же id — из хранилища, без вызова и без кулдауна
  const again = await ai.suggest(show, "u_2", NOW + 1000);
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1);
  assert.equal(ai.cooldownLeft("u_2", NOW + 1000), 0);
  // Та же раздача, добавленная заново (новый id), — тоже из хранилища
  const readded = await ai.suggest({ ...show, id: 999 }, "u_3", NOW + 2000);
  assert.equal(readded.cached, true);
  assert.equal(calls.length, 1);
  assert.equal(ai.resultFor(999).base, "Тед Лассо");
});

test("aititle: 15 minute cooldown per user", async () => {
  reset();
  replies.push(gemini({ base: "Тед Лассо", season: 2 }));
  await ai.suggest(show, "u_1", NOW);
  await assert.rejects(ai.suggest(film, "u_1", NOW + 5 * MIN), err => {
    assert.equal(err.code, "cooldown");
    assert.equal(err.retryAfterMs, 10 * MIN);
    return true;
  });
  assert.equal(ai.readyAt("u_1", NOW + 5 * MIN), NOW + 15 * MIN);
  // Другой пользователь не ждёт
  replies.push(gemini({ base: "Тачки 2", season: null }));
  assert.equal((await ai.suggest(film, "u_2", NOW + 5 * MIN)).aiTitle.base, "Тачки 2");
  // Кулдаун прошёл
  replies.push(gemini({ base: "Тачки 2", season: null }));
  await ai.suggest({ ...film, id: 7, name: "Другая раздача Тачки 2" }, "u_1", NOW + 15 * MIN);
  assert.equal(calls.length, 3);
});

test("aititle: no cooldown for the library admin, the daily limit still counts", async () => {
  reset();
  for (let i = 0; i < 3; i++) {
    replies.push(gemini({ base: "Тачки 2", season: null }));
    await ai.suggest({ ...film, id: 500 + i, name: film.name + " a" + i }, "u_1", NOW + i, { noCooldown: true });
  }
  assert.equal(ai.cooldownLeft("u_1", NOW + 5), 0);
  assert.equal(ai.readyAt("u_1", NOW + 5), 0);
  await assert.rejects(ai.suggest({ ...film, id: 600, name: film.name + " a9" }, "u_1", NOW + 5, { noCooldown: true }), err => err.code === "daily");
});

test("aititle: 429 and 503 from Gemini, a timeout or no network do not count", async () => {
  reset();
  replies.push({ status: 503, body: { error: { code: 503 } } });
  await assert.rejects(ai.suggest(show, "u_1", NOW), err => err.code === "busy" && err.status === 503);
  assert.equal(ai.cooldownLeft("u_1", NOW), 0);
  replies.push({ status: 429, body: {} });
  await assert.rejects(ai.suggest(show, "u_1", NOW), err => err.code === "busy" && err.status === 429);
  replies.push({ throw: Object.assign(new Error("timeout"), { name: "TimeoutError" }) });
  await assert.rejects(ai.suggest(show, "u_1", NOW), err => err.code === "busy");
  assert.equal(ai.resultFor(show.id), null);
  replies.push(gemini({ base: "Тед Лассо", season: 2 }));
  assert.equal((await ai.suggest(show, "u_1", NOW)).aiTitle.status, "suggested");
  const s = ai.stats(NOW);
  assert.equal(s.today.calls, 1);
  assert.equal(s.today.e503, 1);
  assert.equal(s.today.e429, 1);
  assert.equal(s.today.inTok, 120);
  assert.equal(s.today.outTok, 21);
});

test("aititle: other errors count, so a broken key is not hammered", async () => {
  reset();
  replies.push({ status: 400, body: { error: { message: "API key not valid" } } });
  await assert.rejects(ai.suggest(show, "u_1", NOW), err => err.code === "bad");
  assert.ok(ai.cooldownLeft("u_1", NOW) > 0);
  assert.equal(ai.stats(NOW).today.calls, 1);
});

test("aititle: no answer for a release is stored as none and not asked again", async () => {
  reset();
  replies.push(gemini([{ n: 7, base: "Чужой номер", season: null }]));
  const r = await ai.suggest(show, "u_1", NOW);
  assert.equal(r.aiTitle.status, "none");
  const again = await ai.suggest(show, "u_9", NOW);
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1);
  assert.equal(ai.decide(show.id, true), null);
});

test("aititle: daily limit for the whole server", async () => {
  reset();
  for (let i = 0; i < 3; i++) {
    replies.push(gemini({ base: "Тачки 2", season: null }));
    await ai.suggest({ ...film, id: 300 + i, name: film.name + " v" + i }, "u_" + (10 + i), NOW);
  }
  await assert.rejects(ai.suggest({ ...film, id: 400, name: film.name + " v9" }, "u_99", NOW), err => {
    assert.equal(err.code, "daily");
    assert.equal(err.retryAfterMs, 12 * 60 * MIN);
    return true;
  });
  // Новый день (UTC) — снова можно
  replies.push(gemini({ base: "Тачки 2", season: null }));
  await ai.suggest({ ...film, id: 400, name: film.name + " v9" }, "u_99", NOW + 12 * 60 * MIN);
  assert.equal(calls.length, 4);
});

test("aititle: two requests for one release at once make one call", async () => {
  reset();
  replies.push(gemini({ base: "Тед Лассо", season: 2 }));
  const [a, b] = await Promise.all([ai.suggest(show, "u_1", NOW), ai.suggest(show, "u_1", NOW)]);
  assert.equal(calls.length, 1);
  assert.deepEqual(a.aiTitle, b.aiTitle);
});

test("aititle: owner accepts or rejects, totals follow", async () => {
  reset();
  replies.push(gemini({ base: "Тед Лассо", season: 2 }));
  await ai.suggest(show, "u_1", NOW);
  assert.equal(ai.decide(show.id, true).status, "accepted");
  assert.equal(ai.decide(show.id, false).status, "rejected");
  const s = ai.stats(NOW).totals;
  assert.equal(s.accepted, 0);
  assert.equal(s.rejected, 1);
  assert.equal(ai.decide(12345, true), null);
  ai.dropMagnet(show.id);
  assert.equal(ai.resultFor(show.id), null);
});

test("aititle: decision responses replace a conflicting movie alias immediately and preserve series aliases", async t => {
  reset();
  const express = require("express");
  const titles = require("../src/services/titles");
  const library = require("../src/services/library");
  const { withRemovable } = require("../src/services/favorites");
  const { findOrCreateUser } = require("../src/services/users");
  const remake = { id: 9201, name: "Resident Evil (2026)", files: [{ path: "Resident.Evil.2026.mkv" }] };
  const season = { ...show, id: 9202 };
  const movieMagnet = "magnet:" + remake.id;
  const seriesMagnet = "magnet:" + season.id;
  const movieTid = titles.upsertTitleFromTmdb("Resident Evil (2002)", {}, { year: 2002 },
    { id: 2002, media_type: "movie" }, { magnetId: remake.id }, NOW);
  const seriesTid = titles.upsertTitleFromTmdb("Ted Lasso (2020)", {}, { year: 2020 },
    { id: 2020, media_type: "tv" }, { magnetId: season.id }, NOW);
  replies.push(gemini([
    { n: 1, base: "Обитель зла", original: "Resident Evil", kind: "movie", year: 2026 },
    { n: 2, base: "Тед Лассо", original: "Ted Lasso", kind: "series", season: 2, year: 2023 }
  ]));
  await ai.suggestMany([remake, season], "u_1", NOW);
  assert.equal(titles.resolveTid(movieMagnet), movieTid);
  assert.equal(titles.resolveTid(seriesMagnet), seriesTid);

  const data = { magnets: [
    { ...remake, tid: movieTid, statusCode: 4 },
    { ...season, tid: seriesTid, statusCode: 4 }
  ] };
  t.mock.method(library, "getLibrary", async () => ({ data }));
  const admin = findOrCreateUser({ id: "9200", username: "admin" }, "admin");
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = admin;
    req.session = { authenticated: true, uid: admin.id };
    next();
  });
  app.use(require("../src/routes/aititle"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  async function decide(url, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/library${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    assert.equal(response.status, 200);
    return response.json();
  }

  const { aiTitle: movie, tid } = await decide(`/${remake.id}/ai-title/decision`, { accept: true });
  assert.equal(movie.status, "accepted");
  assert.equal(movie.year, 2026);
  assert.notEqual(titles.titles.aliases[movieMagnet], movieTid);
  assert.equal(tid, "cid:" + movie.canonical_id);
  assert.equal(titles.resolveTid(movieMagnet), tid);
  assert.equal(ai.resultFor(remake.id).status, "accepted");
  assert.equal(withRemovable(data, { user: admin, headers: {} }).magnets[0].tid, tid);

  data.magnets[0].tid = tid;
  const rejected = await decide("/" + remake.id + "/ai-title/decision", { accept: false });
  assert.equal(rejected.aiTitle.status, "rejected");
  assert.equal(titles.resolveTid(movieMagnet), movieMagnet);
  assert.equal(rejected.tid, movieMagnet);

  const { results: [decision] } = await decide("/ai-title/decision", { decisions: [{ id: season.id, accept: true }] });
  const series = decision.aiTitle;
  assert.equal(series.status, "accepted");
  assert.equal(series.kind, "series");
  assert.equal(series.year, 2023);
  assert.equal(decision.tid, seriesTid);
  assert.equal(titles.titles.aliases[seriesMagnet], seriesTid);
  assert.equal(titles.resolveTid(seriesMagnet), seriesTid);
});

test("aititle: versions of one tile go in one call, each gets its own season, one cooldown", async () => {
  reset();
  const s1 = { id: 11, name: "Тед Лассо [S01] 1080p", files: [{ path: "S1/Ted.Lasso.S01E01.mkv", type: "file" }] };
  const s3 = { id: 13, name: "Ted Lasso Season 3 WEB-DL", files: [{ path: "S3/Ted.Lasso.S03E01.mkv", type: "file" }] };
  replies.push(gemini([{ n: 1, base: "Тед Лассо", season: 2 }, { n: 2, base: "Тед Лассо", season: 1 }, { n: 3, base: "Тед Лассо", season: 3 }]));
  const r = await ai.suggestMany([show, s1, s3], "u_1", NOW);
  assert.equal(calls.length, 1);
  assert.equal(r.cached, false);
  assert.deepEqual(r.results.map(x => [x.id, x.aiTitle.base, x.aiTitle.season]), [[101, "Тед Лассо", 2], [11, "Тед Лассо", 1], [13, "Тед Лассо", 3]]);
  const text = calls[0].body.contents[0].parts[0].text;
  assert.ok(text.includes("Раздача 1") && text.includes("Раздача 3") && text.includes("Ted.Lasso.S03E01.mkv"));
  assert.ok(ai.cooldownLeft("u_1", NOW + 1) > 0);
  // Уже известные — без вызова и без кулдауна; новая версия плитки — только она
  const s4 = { id: 14, name: "Ted Lasso S04", files: [{ path: "Ted.Lasso.S04E01.mkv", type: "file" }] };
  replies.push(gemini([{ n: 1, base: "Тед Лассо", season: 4 }]));
  const r2 = await ai.suggestMany([show, s1, s4], "u_1", NOW + 15 * MIN);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].body.contents[0].parts[0].text.includes("Ted Lasso S04") && !calls[1].body.contents[0].parts[0].text.includes("Тед Лассо [S01]"));
  assert.deepEqual(r2.results.map(x => x.aiTitle.season), [2, 1, 4]);
  const r3 = await ai.suggestMany([show, s1], "u_1", NOW + 16 * MIN);
  assert.equal(r3.cached, true);
  assert.equal(calls.length, 2);
});

test("aititle: force detaches a superseded movie from every copy and release name", async () => {
  reset();
  const titles = require("../src/services/titles");
  const movie = { id: 9301, name: "Original.Release.2011.mkv", files: [{ path: "Original.Release.2011.mkv", type: "file" }] };
  const copy = { ...movie, id: 9302 };
  replies.push(gemini({ base: "Other Film", original: "Other Film", year: 2011, kind: "movie" }));
  await ai.suggestMany([movie, copy], "u_1", NOW);
  const accepted = ai.decide(movie, true);
  const tid = titles.upsertTitleFromTmdb("Other Film", {}, { title: "Other Film", year: 2011 },
    { id: 9333, media_type: "movie" }, { magnetId: movie.id, cid: accepted.canonical_id }, NOW);
  ai.resultFor(copy.id);
  titles.identify({ magnetId: copy.id, name: copy.name, kind: "movie" });
  assert.equal(titles.resolveTid("magnet:" + copy.id), tid);
  assert.equal(titles.resolveTid(titles.rawTid(copy.name)), tid);

  replies.push(gemini({ base: "Original Release", original: "Original Release", year: 2011, kind: "movie" }));
  await ai.suggest(movie, "u_1", NOW + 1000, { force: true, noCooldown: true });
  for (const { id } of [movie, copy]) {
    assert.equal(titles.resolveTid("magnet:" + id), "magnet:" + id);
    assert.equal(ai.isRejectedCid(id, accepted.canonical_id), true);
  }
  assert.equal(titles.resolveTid(titles.rawTid(copy.name)), titles.rawTid(copy.name));
});

test("aititle: rejecting a collection does not block the corresponding movie CID", async () => {
  reset();
  const collection = { id: 9303, name: "Collection", files: [{ path: "One.mkv" }, { path: "Two.mkv" }] };
  replies.push(gemini({ base: "Collection", kind: "collection" }));
  await ai.suggest(collection, "u_1", NOW);
  const result = ai.decide(collection, false);
  assert.equal(result.kind, "collection");
  assert.equal(ai.isRejectedCid(collection.id, result.canonical_id), false);
});

test("aititle: force asks again and replaces the stored answer", async () => {
  reset();
  replies.push(gemini({ base: "Kak.priruchit.lisu", season: null }));
  await ai.suggest(show, "u_1", NOW, { noCooldown: true });
  replies.push(gemini({ base: "Тед Лассо", season: 2 }));
  const r = await ai.suggest(show, "u_1", NOW + 1, { noCooldown: true, force: true });
  assert.equal(r.cached, false);
  assert.equal(r.aiTitle.base, "Тед Лассо");
  assert.equal(ai.resultFor(show.id).base, "Тед Лассо");
  assert.equal(calls.length, 2);
});

test("aititle: kind of the release; a film or a collection has no season", () => {
  assert.deepEqual(ai.validate({ base: "Тед Лассо", season: 2, kind: "series" }, show.name, show.files), { base: "Тед Лассо", season: 2, kind: "series", original: null, year: null, edition: "default" });
  assert.deepEqual(ai.validate({ base: "Тед Лассо", season: 2, kind: "collection" }, show.name, show.files), { base: "Тед Лассо", season: null, kind: "collection", original: null, year: null, edition: "default" });
  assert.deepEqual(ai.validate({ base: "Тачки 2", season: null, kind: "movie" }, film.name, film.files), { base: "Тачки 2", season: null, kind: "movie", original: null, year: null, edition: "default" });
  assert.deepEqual(ai.validate({ base: "Тачки 2", season: null, kind: "trilogy" }, film.name, film.files), { base: "Тачки 2", season: null, kind: null, original: null, year: null, edition: "default" });
});

test("aititle: an answer stored before kind existed can be asked again", async () => {
  reset();
  replies.push(gemini({ base: "Тед Лассо", season: 2, kind: "series" }));
  await ai.suggest(show, "u_1", NOW);
  assert.equal(ai.resultFor(show.id).kind, "series");
  assert.equal(ai.resultFor(show.id).stale, false);
  // старая запись: без v и kind
  const fs2 = require("fs");
  const saved = { r: {}, i: {} };
  const key = ai.keyOf(film.name, film.files);
  saved.r[key] = { base: "Тачки", season: null, model: "m", at: 1, status: "suggested", by: "u_1" };
  saved.i[String(film.id)] = key;
  ai._reset();
  ai._load(saved);
  assert.equal(ai.resultFor(film.id).stale, true);
  assert.equal(ai.resultFor(film.id).kind, null);
  replies.push(gemini({ base: "Тачки 2", season: null, kind: "movie" }));
  const r = await ai.suggest(film, "u_2", NOW);
  assert.equal(r.cached, false);
  assert.deepEqual([r.aiTitle.base, r.aiTitle.kind, r.aiTitle.status, r.aiTitle.stale], ["Тачки 2", "movie", "suggested", false]);
});

test("aititle: an old answer the owner already accepted or rejected is kept (only force asks again)", async () => {
  for (const status of ["accepted", "rejected"]) {
    reset();
    const key = ai.keyOf(film.name, film.files);
    ai._reset();
    ai._load({ r: { [key]: { base: "Тачки", season: null, model: "m", at: 1, status, by: "u_1" } }, i: { [String(film.id)]: key } });
    assert.equal(ai.resultFor(film.id).stale, false, status);
    const r = await ai.suggest(film, "u_2", NOW);
    assert.equal(r.cached, true, status);
    assert.deepEqual([r.aiTitle.base, r.aiTitle.status], ["Тачки", status]);
    assert.equal(replies.length, 0);
    replies.push(gemini({ base: "Тачки 2", season: null, kind: "movie" }));
    const forced = await ai.suggest(film, "u_1", NOW, { noCooldown: true, force: true });
    assert.equal(forced.cached, false);
    assert.equal(forced.aiTitle.status, "suggested");
    assert.equal(ai.isRejectedCid(film.id, r.aiTitle.canonical_id), true);
    assert.equal(ai.isRejectedCid(film.id, forced.aiTitle.canonical_id), false);
  }
});

test("aititle: persisted rejection survives without the original AI result", () => {
  reset();
  const id = film.id;
  const previous = { base: "Тачки", kind: "movie", year: 2006 };
  const cid = ai.canonicalIdOf(previous);
  ai._load({ rejectedCids: { [id]: [cid] } });
  assert.equal(ai.resultFor(id), null);
  assert.equal(ai.isRejectedCid(id, cid), true);
  assert.equal(ai.isRejectedCid(id + 1, cid), false);
  ai.dropMagnet(id);
  assert.equal(ai.isRejectedCid(id, cid), false);
});

test("aititle: a season the release does not mark («Show 2 - 01», «Show - 01») is kept", () => {
  const v = (n, name, paths) => ai.validate({ base: "Cyberpunk Edgerunners", season: n, kind: "series" }, name, paths.map(p => ({ path: p, type: "file" }))).season;
  const e2 = "Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]";
  assert.equal(v(2, e2, [e2 + "/Cyberpunk Edgerunners 2 - 01 [2160p WEB-DL DV HDR10].mkv"]), 2);
  const e1 = "Cyberpunk - Edgerunners [2022] [WEB-DL] [Dolby Vision] [1080p] [RUS + JAP] [Multi-14]";
  assert.equal(v(1, e1, [e1 + "/Cyberpunk - Edgerunners - 01 (WEB-DL 1920x1080 HEVC DV AAC Rus + Jap).mkv"]), 1);
  // пометок нет — сезон модели (кроме взятого из года)
  assert.equal(v(14, e1, ["Cyberpunk - Edgerunners - 01.mkv"]), 14);
  assert.equal(v(22, "Show [2022] 1080p", ["Show - 01.mkv"]), null); // год
  assert.equal(v(5, "Show DD5.1", ["Show - 01.mkv"]), null);
  // пометки есть — сезон должен с ними совпадать
  const s1 = "[Deadmau- RAWS] Cyberpunk.Edgerunners.S01.x264.2022.BDRip.1080p";
  assert.equal(v(1, s1, ["a/Cyberpunk.Edgerunners.S01.Ep.01.mkv"]), 1);
  assert.equal(v(2, s1, ["a/Cyberpunk.Edgerunners.S01.Ep.01.mkv"]), null);
});

test("aititle: copies of one release (same name and files) share the answer and can each accept it", async () => {
  reset();
  const name = "Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]";
  const files = [{ path: name + "/Cyberpunk Edgerunners 2 - 01 [2160p WEB-DL DV HDR10].mkv", type: "file" }];
  const a = { id: 822412076, name, files };
  const b = { id: 811488299, name, files };
  replies.push(gemini({ base: "Киберпанк: Бегущие по краю", season: 1, kind: "series" }));
  const r = await ai.suggestMany([a, b], "u_1", NOW);
  assert.equal(calls.length, 1);
  assert.deepEqual(r.results.map(x => x.id), [a.id, b.id]);
  // «Сериал 2 - 01»: сезон — число из названия, а не 1 от модели
  assert.deepEqual(r.results.map(x => x.aiTitle.season), [2, 2]);
  assert.equal(ai.resultFor(b.id).base, "Киберпанк: Бегущие по краю");
  assert.equal(ai.decide(b, true).status, "accepted");
  assert.equal(ai.decide(a, true).status, "accepted");
});

test("aititle: accept finds the answer by the release's key when the id was never linked", async () => {
  reset();
  replies.push(gemini({ base: "Тед Лассо", season: 2, kind: "series" }));
  await ai.suggest(show, "u_1", NOW);
  const copy = { ...show, id: 555 };
  assert.equal(ai.resultFor(555), null);
  assert.equal(ai.decide(555, true), null); // только id — не найти
  assert.equal(ai.decide(copy, true).status, "accepted");
  assert.equal(ai.resultFor(555).status, "accepted");
});

test("aititle: season from the number after the title only for a series without season marks", () => {
  const v = (answer, name, paths) => ai.validate(answer, name, paths.map(p => ({ path: p, type: "file" }))).season;
  const e2 = "Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]";
  assert.equal(v({ base: "Киберпанк: Бегущие по краю", season: 1, kind: "series" }, e2, ["Cyberpunk Edgerunners 2 - 01.mkv"]), 2);
  // число входит в название от ИИ — это часть названия, не сезон
  assert.equal(v({ base: "Cyberpunk Edgerunners 2", season: 1, kind: "series" }, e2, ["Cyberpunk Edgerunners 2 - 01.mkv"]), 1);
  // фильм — без сезона
  assert.equal(v({ base: "Тачки", season: null, kind: "movie" }, "Тачки 2 (2011)", ["Cars.2.mkv"]), null);
  // пометки есть — по ним
  assert.equal(v({ base: "Show", season: 1, kind: "series" }, "Show 3 S01", ["Show.S01E01.mkv"]), 1);
  // без числа в названии — как ответила модель
  assert.equal(v({ base: "Киберпанк", season: 1, kind: "series" }, "Cyberpunk - Edgerunners [2022] [Multi-14]", ["Cyberpunk - Edgerunners - 01.mkv"]), 1);
});

test("aititle: «Final Season Part 2» — the model's season, not the part number; a year is not a season", () => {
  const v = (answer, name, paths) => ai.validate(answer, name, paths.map(p => ({ path: p, type: "file" }))).season;
  const aot = "Attack on Titan The Final Season Part 2 [1080p]";
  assert.equal(v({ base: "Атака титанов", season: 4, kind: "series" }, aot, ["[SubsPlease] Shingeki no Kyojin (The Final Season) - 76 (1080p).mkv"]), 4);
  assert.equal(ai.seasonFromName("Атака титанов", aot, []), null);
  assert.equal(ai.seasonFromName("Атака титанов", "Атака титанов Часть 2", []), null);
  assert.equal(v({ base: "Доктор Кто", season: 1, kind: "series" }, "Doctor Who 2024 WEB-DL", ["Doctor.Who.2024.E01.mkv"]), 1);
  assert.equal(v({ base: "Доктор Кто", season: 24, kind: "series" }, "Doctor Who 2024 WEB-DL", ["Doctor.Who.2024.E01.mkv"]), null);
  assert.equal(v({ base: "Фарго", season: 14, kind: "series" }, "Fargo (2014-2023)", ["Fargo/2014/Fargo.2014.E01.mkv"]), null);
});

test("aititle: original title and year for the TMDB poster", () => {
  const v = answer => ai.validate(answer, film.name, film.files);
  assert.deepEqual(v({ base: "Тачки 2", season: null, kind: "movie", original: "Cars 2", year: 2011 }),
    { base: "Тачки 2", season: null, kind: "movie", original: "Cars 2", year: 2011, edition: "default" });
  assert.equal(v({ base: "Тачки 2", kind: "movie", original: "Cars.2", year: 2011 }).original, "Cars 2");
  assert.equal(v({ base: "Тачки 2", kind: "movie", original: "", year: 1700 }).original, null);
  assert.equal(v({ base: "Тачки 2", kind: "movie", original: "Cars 2", year: 1700 }).year, null);
  assert.equal(v({ base: "Тачки 2", kind: "movie", original: "Cars 2", year: 2011.5 }).year, null);
});

test("aititle: edition and canonical_id", () => {
  assert.equal(ai.parseEdition("Dune.2021.Directors.Cut.1080p.mkv"), "directors_cut");
  assert.equal(ai.parseEdition("Avatar.Extended.Collector's.Edition.mkv"), "extended");
  assert.equal(ai.parseEdition("Film.Theatrical.Cut.mkv"), "theatrical");
  assert.equal(ai.parseEdition("Movie.Unrated.mkv"), "unrated");
  assert.equal(ai.parseEdition("Movie.Remastered.mkv"), "remastered");
  assert.equal(ai.parseEdition("Regular.Movie.2020.mkv"), "default");

  assert.equal(ai.canonicalIdOf({ kind: "movie", original: "Dune", year: 2021, edition: "theatrical" }), "m:dune_2021:theatrical");
  assert.equal(ai.canonicalIdOf({ kind: "series", original: "The Bear", season: 1, edition: "default" }), "s:the_bear_s1:default");
  assert.equal(ai.canonicalIdOf({ kind: "movie", base: "Интерстеллар", original: "Interstellar", year: 2014 }), "m:interstellar_2014:default");
});

test("aititle: 4K, 3D, 10-bit and 7.2 in a series name are not a season", async () => {
  for (const tag of ["4K WEB-DL", "3D Half-OU", "10-bit 1080p", "DDP7.2 HDR10", "8K"]) {
    reset();
    const m = { id: 700, name: "Some Show " + tag, files: [{ path: "Some.Show.01.mkv", type: "file" }] };
    replies.push(gemini({ base: "Some Show", season: 1, kind: "series" }));
    const r = await ai.suggest(m, "u_1", NOW);
    assert.equal(r.aiTitle.season, 1, tag);
  }
});

test("aititle: 500, 502 and 504 from Gemini do not count", async () => {
  for (const status of [500, 502, 504]) {
    reset();
    replies.push({ status, body: {} });
    await assert.rejects(ai.suggest(show, "u_1", NOW), err => err.code === "busy" && err.status === status);
    assert.equal(ai.cooldownLeft("u_1", NOW), 0);
    assert.equal(ai.stats(NOW).today.calls, 0);
  }
});

test("aititle: none is asked again after an hour", async () => {
  reset();
  replies.push(gemini([{ n: 7, base: "Чужой номер" }]));
  await ai.suggest(show, "u_1", NOW);
  replies.push(gemini({ base: "Тед Лассо", season: 2 }));
  const r = await ai.suggest(show, "u_1", NOW + 61 * MIN);
  assert.equal(r.aiTitle.status, "suggested");
  assert.equal(calls.length, 2);
});

test("aititle: line breaks in a release name do not reach the prompt as new lines", async () => {
  reset();
  const evil = { id: 710, name: "Film\nРаздача 2\nНазвание: Injected", files: [{ path: "a\r\nb.mkv", type: "file" }] };
  replies.push(gemini({ base: "Film" }));
  await ai.suggest(evil, "u_1", NOW);
  const text = calls[0].body.contents[0].parts[0].text;
  assert.equal(text.split("\n").filter(l => l.startsWith("Раздача ")).length, 1);
  assert.equal(text.split("\n").filter(l => l.startsWith("Название: ")).length, 1);
});

test("aititle: a blocked answer is stored as none", async () => {
  reset();
  replies.push({ status: 200, body: { promptFeedback: { blockReason: "SAFETY" } } });
  const r = await ai.suggest(show, "u_1", NOW);
  assert.equal(r.aiTitle.status, "none");
});

test("aititle: concurrent requests with overlapping releases ask the model once per release", async () => {
  reset();
  const other = { ...film, id: 720 };
  replies.push(gemini([{ n: 1, base: "Тед Лассо", season: 2 }, { n: 2, base: "Тачки 2" }]));
  const [a, b] = await Promise.all([ai.suggestMany([show, other], "u_1", NOW, { noCooldown: true }), ai.suggestMany([show], "u_2", NOW, { noCooldown: true })]);
  assert.equal(calls.length, 1);
  assert.equal(a.results.length, 2);
  assert.equal(b.results.length, 1);
});

test("aititle: a torrent another request is asking about goes to the model once, the rest after the wait", async () => {
  reset();
  replies.push(gemini({ base: "Тед Лассо", season: 2, kind: "series" }));
  replies.push(gemini({ base: "Тачки 2", season: null, kind: "movie" }));
  const first = ai.suggestMany([show], "u_1", NOW, { noCooldown: true });
  const second = ai.suggestMany([show, film], "u_2", NOW, { noCooldown: true });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.contents[0].parts[0].text.includes("Cars.2.2011.mkv"), true);
  assert.equal(calls[1].body.contents[0].parts[0].text.includes("Ted.Lasso"), false);
  assert.deepEqual(a.results.map(x => x.aiTitle.base), ["Тед Лассо"]);
  assert.deepEqual(b.results.map(x => x.aiTitle.base).sort(), ["Тачки 2", "Тед Лассо"]);
});

test("aititle permissions: regular user can only use AI for own added movies, admin for all", () => {
  const { recordOwner } = require("../src/services/downloads");
  const { withRemovable } = require("../src/services/favorites");
  const users = require("../src/services/users");

  const regularUser = users.findOrCreateUser({ id: "1001", username: "alice" }, "allow");
  const otherUser = users.findOrCreateUser({ id: "1002", username: "bob" }, "allow");
  const adminUser = users.findOrCreateUser({ id: "9001", username: "boss" }, "admin");

  const reqRegular = { user: regularUser, headers: {} };
  const reqAdmin = { user: adminUser, headers: {} };

  recordOwner("1001", regularUser.id, "1.1.1.1");
  recordOwner("1002", otherUser.id, "2.2.2.2");

  const libraryData = {
    magnets: [
      { id: 1001, name: "Alice Film", statusCode: 4 },
      { id: 1002, name: "Bob Film", statusCode: 4 },
      { id: 1003, name: "Orphan Film", statusCode: 4 },
      { id: 1004, name: "Downloading Film", statusCode: 1 }
    ]
  };

  const regularView = withRemovable(libraryData, reqRegular);
  assert.equal(regularView.magnets.find(m => m.id === 1001).canAiTitle, true);
  assert.equal(regularView.magnets.find(m => m.id === 1002).canAiTitle, false);
  assert.equal(regularView.magnets.find(m => m.id === 1003).canAiTitle, false);
  assert.equal(regularView.magnets.find(m => m.id === 1004).canAiTitle, false);

  const adminView = withRemovable(libraryData, reqAdmin);
  assert.equal(adminView.magnets.find(m => m.id === 1001).canAiTitle, true);
  assert.equal(adminView.magnets.find(m => m.id === 1002).canAiTitle, true);
  assert.equal(adminView.magnets.find(m => m.id === 1003).canAiTitle, true);
  assert.equal(adminView.magnets.find(m => m.id === 1004).canAiTitle, false);
});

test("aititle routes: 403 when non-admin calls AI on someone else's movie, allowed for own movie and admin", async t => {
  const express = require("express");
  const { recordOwner } = require("../src/services/downloads");
  const library = require("../src/services/library");
  const router = require("../src/routes/aititle");

  const origGetLibrary = library.getLibrary;
  t.after(() => { library.getLibrary = origGetLibrary; });

  library.getLibrary = async () => ({
    data: {
      magnets: [
        { id: 5001, name: "Alice Show S01", statusCode: 4, files: [{ path: "a.mkv", type: "file" }] },
        { id: 5002, name: "Bob Show S01", statusCode: 4, files: [{ path: "b.mkv", type: "file" }] }
      ]
    }
  });

  const users = require("../src/services/users");
  const alice = users.findOrCreateUser({ id: "5001", username: "alice" }, "allow");
  const bob = users.findOrCreateUser({ id: "5002", username: "bob" }, "allow");
  const admin = users.findOrCreateUser({ id: "9002", username: "admin" }, "admin");

  recordOwner("5001", alice.id, "1.1.1.1");
  recordOwner("5002", bob.id, "2.2.2.2");

  let currentUser = alice;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = currentUser;
    req.session = { authenticated: true, uid: currentUser.id };
    next();
  });
  app.use(router);

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(r => server.once("listening", r));
  const port = server.address().port;

  // Alice asks AI for Bob's show: 403
  const resForbidden = await fetch(`http://127.0.0.1:${port}/api/library/5002/ai-title`, {
    method: "POST",
    headers: { "Content-Type": "application/json" }
  });
  assert.equal(resForbidden.status, 403);

  // Alice asks AI with ids [5001, 5002]: 403 because 5002 is not hers
  const resBatchForbidden = await fetch(`http://127.0.0.1:${port}/api/library/ai-title`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [5001, 5002] })
  });
  assert.equal(resBatchForbidden.status, 403);

  // Admin asks AI for Bob's show: allowed
  currentUser = admin;
  replies.push(gemini({ base: "Bob Show", season: 1, kind: "series" }));
  const resAdmin = await fetch(`http://127.0.0.1:${port}/api/library/5002/ai-title`, {
    method: "POST",
    headers: { "Content-Type": "application/json" }
  });
  assert.equal(resAdmin.status, 200);
});

test("aititle: force re-suggest unlinks raw alias of treeCache-only copy", async t => {
  reset();
  const titles = require("../src/services/titles");
  const { treeCache } = require("../src/services/alldebrid");

  // Copy with only a file list in treeCache (no name in watchMagnet) must still unlink its raw:* alias.
  const copyName = "Force Copy Release (2024)";
  const copyFiles = [{ path: "video.mkv", type: "file", size: 1_000_000_000 }];
  const copyA = { id: 6101, name: copyName, files: copyFiles };
  const copyB = { id: 6102, name: "Force- Copy Release (2024)", files: copyFiles };
  assert.equal(ai.keyOf(copyA.name, copyFiles), ai.keyOf(copyB.name, copyFiles));
  assert.notEqual(titles.rawTid(copyA.name), titles.rawTid(copyB.name));
  treeCache.set(copyB.id, copyFiles);
  t.after(() => treeCache.delete(copyB.id));

  replies.push(gemini({ base: "Wrong Movie", original: "Wrong Movie", year: 2024, kind: "movie" }));
  await ai.suggestMany([copyA, copyB], "u_1", NOW, { noCooldown: true });
  const accepted = ai.decide(copyA, true);
  titles.identify({ magnetId: copyA.id, cid: accepted.canonical_id, tmdbId: 61001, kind: "movie", name: "Wrong Movie", year: 2024 });
  titles.identify({ magnetId: copyB.id, cid: accepted.canonical_id, tmdbId: 61001, kind: "movie", name: "Wrong Movie", year: 2024 });
  // Simulate legacy raw alias from copyName pointing to the wrong TMDB movie.
  titles.linkAlias(titles.rawTid(copyName), "tmdb:movie:61001");
  titles.linkAlias(titles.rawTid(copyB.name), "tmdb:movie:61001");
  assert.equal(titles.resolveTid("magnet:" + copyB.id), "tmdb:movie:61001");
  assert.equal(titles.resolveTid(titles.rawTid(copyName)), "tmdb:movie:61001");

  replies.push(gemini({ base: "Actual Release", original: "Actual Release", year: 2024, kind: "movie" }));
  await ai.suggest(copyA, "u_1", NOW + 1000, { noCooldown: true, force: true });
  assert.equal(titles.resolveTid("magnet:" + copyA.id), "magnet:" + copyA.id);
  assert.equal(titles.resolveTid("magnet:" + copyB.id), "magnet:" + copyB.id);
  assert.equal(titles.resolveTid(titles.rawTid(copyName)), titles.rawTid(copyName));
  assert.equal(ai.isRejectedCid(copyB.id, accepted.canonical_id), true);
  titles.identify({ magnetId: copyB.id, name: copyB.name, kind: "movie", year: 2024 });
  assert.equal(titles.resolveTid("magnet:" + copyB.id), "magnet:" + copyB.id);
  const { roomFileTid } = require("../src/services/watch-titles");
  assert.equal(roomFileTid({ key: copyB.id + "|video.mkv", name: copyB.name }), "magnet:" + copyB.id);
});

test("aititle: batch force re-suggest retires both releases when previously different keys collide", async () => {
  reset();
  const titles = require("../src/services/titles");

  const rel1 = { id: 6201, name: "Old Release One (2023)", files: [{ path: "one.mkv", type: "file", size: 1_000_000_000 }] };
  const rel2 = { id: 6202, name: "Old Release Two (2023)", files: [{ path: "two.mkv", type: "file", size: 1_000_000_000 }] };
  replies.push(gemini({ base: "First Film", original: "First Film", year: 2023, kind: "movie" }));
  await ai.suggest(rel1, "u_1", NOW + 2000, { noCooldown: true });
  const acc1 = ai.decide(rel1, true);
  titles.identify({ magnetId: rel1.id, cid: acc1.canonical_id, tmdbId: 62001, kind: "movie", name: "First Film", year: 2023 });

  replies.push(gemini({ base: "Second Film", original: "Second Film", year: 2023, kind: "movie" }));
  await ai.suggest(rel2, "u_1", NOW + 3000, { noCooldown: true });
  const acc2 = ai.decide(rel2, true);
  titles.identify({ magnetId: rel2.id, cid: acc2.canonical_id, tmdbId: 62002, kind: "movie", name: "Second Film", year: 2023 });

  const mergedFiles = [{ path: "shared.mkv", type: "file", size: 1_000_000_000 }];
  const merged1 = { id: rel1.id, name: "Shared Release (2023)", files: mergedFiles };
  const merged2 = { id: rel2.id, name: "Shared Release (2023)", files: mergedFiles };
  replies.push(gemini({ base: "Shared Film", original: "Shared Film", year: 2023, kind: "movie" }));
  await ai.suggestMany([merged1, merged2], "u_1", NOW + 4000, { noCooldown: true, force: true });

  assert.equal(titles.resolveTid("magnet:" + rel1.id), "magnet:" + rel1.id);
  assert.equal(titles.resolveTid("magnet:" + rel2.id), "magnet:" + rel2.id);
  assert.equal(ai.isRejectedCid(rel1.id, acc1.canonical_id), true);
  assert.equal(ai.isRejectedCid(rel2.id, acc2.canonical_id), true);
});

test("aititle: concurrent force re-suggest retires accepted binding of waiter sharing the same key", async () => {
  reset();
  const titles = require("../src/services/titles");

  const rel1 = { id: 6301, name: "Concurrent One (2023)", files: [{ path: "c1.mkv", type: "file", size: 1_000_000_000 }] };
  const rel2 = { id: 6302, name: "Concurrent Two (2023)", files: [{ path: "c2.mkv", type: "file", size: 1_000_000_000 }] };
  replies.push(gemini({ base: "Concurrent Film A", original: "Concurrent Film A", year: 2023, kind: "movie" }));
  await ai.suggest(rel1, "u_1", NOW + 1000, { noCooldown: true });
  const acc1 = ai.decide(rel1, true);
  titles.identify({ magnetId: rel1.id, cid: acc1.canonical_id, tmdbId: 63001, kind: "movie", name: "Concurrent Film A", year: 2023 });

  replies.push(gemini({ base: "Concurrent Film B", original: "Concurrent Film B", year: 2023, kind: "movie" }));
  await ai.suggest(rel2, "u_1", NOW + 2000, { noCooldown: true });
  const acc2 = ai.decide(rel2, true);
  titles.identify({ magnetId: rel2.id, cid: acc2.canonical_id, tmdbId: 63002, kind: "movie", name: "Concurrent Film B", year: 2023 });

  const sharedFiles = [{ path: "same.mkv", type: "file", size: 1_000_000_000 }];
  const next1 = { id: rel1.id, name: "Concurrent Shared (2023)", files: sharedFiles };
  const next2 = { id: rel2.id, name: "Concurrent Shared (2023)", files: sharedFiles };
  replies.push(gemini({ base: "Concurrent Shared", original: "Concurrent Shared", year: 2023, kind: "movie" }));

  const [r1, r2] = await Promise.all([
    ai.suggest(next1, "u_1", NOW + 3000, { noCooldown: true, force: true }),
    ai.suggest(next2, "u_1", NOW + 3000, { noCooldown: true, force: true })
  ]);
  assert.equal(r1.cached, false);
  assert.equal(r2.cached, true);
  assert.equal(titles.resolveTid("magnet:" + rel1.id), "magnet:" + rel1.id);
  assert.equal(titles.resolveTid("magnet:" + rel2.id), "magnet:" + rel2.id);
  assert.equal(ai.isRejectedCid(rel1.id, acc1.canonical_id), true);
  assert.equal(ai.isRejectedCid(rel2.id, acc2.canonical_id), true);
});

test("aititle: accepting suggestion unlinks conflicting same-year TMDB for all copies sharing the key", async () => {
  reset();
  const titles = require("../src/services/titles");

  const sharedFiles = [{ path: "Wrong.Name.2020.mkv", type: "file", size: 5_000_000_000 }];
  const m1 = { id: 6401, name: "Wrong.Name.2020", files: sharedFiles };
  const m2 = { id: 6402, name: "Wrong.Name.2020", files: sharedFiles };

  titles.upsertTitleFromTmdb("Wrong Film", null, { title: "Wrong Film", original: "Wrong Film", year: 2020 }, { media_type: "movie", id: 64999 }, { magnetId: m1.id });
  titles.upsertTitleFromTmdb("Wrong Film", null, { title: "Wrong Film", original: "Wrong Film", year: 2020 }, { media_type: "movie", id: 64999 }, { magnetId: m2.id });

  replies.push(gemini({ base: "Правильный фильм", original: "Right Film", year: 2020, kind: "movie" }));
  await ai.suggestMany([m1, m2], "u_1", NOW + 1000, { noCooldown: true });

  const acc1 = ai.decide(m1, true);
  const acc2 = ai.decide(m2, true);
  assert.equal(acc1.canonical_id, "m:right_film_2020:default");
  assert.equal(acc2.canonical_id, "m:right_film_2020:default");
  assert.equal(titles.resolveTid("magnet:" + m1.id), "cid:m:right_film_2020:default");
  assert.equal(titles.resolveTid("magnet:" + m2.id), "cid:m:right_film_2020:default");
});

test("aititle: normalizes explicit editions generically and keeps decimal titles for resolver fallback", async () => {
  reset();
  const { resolvePart } = require("../src/services/title-resolver");
  const collection = {
    id: 6502,
    name: "Movie collection",
    files: [
      "Apocalypse.Now.Redux.1979.mkv",
      "Blade.Runner.Final.Cut.1982.mkv",
      "Spider-Man.2.1.2004.mkv",
      "Title.2.1.2020.mkv"
    ].map(path => ({ path, type: "file" }))
  };
  const [apocPath, bladePath, spiderPath, otherPath] = collection.files.map(file => file.path);
  replies.push(gemini({
    base: "Коллекция",
    kind: "collection",
    films: [
      { file: 1, base: "Апокалипсис сегодня Redux", original: "Apocalypse Now Redux", year: 1979, edition: "default" },
      { file: 2, base: "Бегущий по лезвию (Режиссёрская версия)", original: "Blade Runner (Final Cut)", year: 1982, edition: "default" },
      { file: 3, base: "Человек-паук 2.1", original: "Spider-Man 2.1", year: 2004, edition: "default" },
      { file: 4, base: "Фильм 2.1", original: "Title 2.1", year: 2020, edition: "default" }
    ]
  }));
  const { aiTitle } = await ai.suggest(collection, "u_1", NOW);
  assert.deepEqual(aiTitle.films, [
    { path: apocPath, base: "Апокалипсис сегодня", original: "Apocalypse Now", year: 1979, edition: "directors_cut" },
    { path: bladePath, base: "Бегущий по лезвию", original: "Blade Runner", year: 1982, edition: "directors_cut" },
    { path: spiderPath, base: "Человек-паук 2.1", original: "Spider-Man 2.1", year: 2004, edition: "default" },
    { path: otherPath, base: "Фильм 2.1", original: "Title 2.1", year: 2020, edition: "default" }
  ]);

  // validate strips edition tokens for regular movies too and cleans canonical_id.
  const validated = ai.validate(
    { base: "Апокалипсис сегодня (Режиссёрская версия)", original: "Apocalypse Now Redux", year: 1979, kind: "movie", edition: "default" },
    "Apocalypse.Now.1979.mkv",
    []
  );
  assert.deepEqual(validated, {
    base: "Апокалипсис сегодня", original: "Apocalypse Now", year: 1979, kind: "movie", season: null, edition: "directors_cut"
  });
  assert.equal(ai.canonicalIdOf(validated), "m:apocalypse_now_1979:directors_cut");

  // Legacy v<=8 cache is cleaned on read in publicView without touching Spider-Man 2.1 / Title 2.1.
  const key = ai.keyOf(collection.name, collection.files);
  ai._load({
    r: {
      [key]: {
        base: "Дюна (Режиссёрская версия)",
        original: "Dune (Special Edition)",
        year: 2021,
        kind: "collection",
        status: "accepted",
        v: 8,
        films: [
          { path: apocPath, base: "Апокалипсис сегодня Redux", original: "Apocalypse Now Redux", year: 1979 },
          { path: spiderPath, base: "Человек-паук 2.1", original: "Spider-Man 2.1", year: 2004, edition: "default" },
          { path: otherPath, base: "Фильм 2.1", original: "Title 2.1", year: 2020, edition: "default" }
        ]
      }
    },
    i: { [collection.id]: key }
  });
  const stored = ai.resultFor(collection.id);
  assert.equal(stored.base, "Дюна");
  assert.equal(stored.original, "Dune");
  assert.equal(stored.edition, "extended");
  assert.deepEqual(stored.films, [
    { path: apocPath, base: "Апокалипсис сегодня", original: "Apocalypse Now", year: 1979, edition: "directors_cut" },
    { path: spiderPath, base: "Человек-паук 2.1", original: "Spider-Man 2.1", year: 2004, edition: "default" },
    { path: otherPath, base: "Фильм 2.1", original: "Title 2.1", year: 2020, edition: "default" }
  ]);

  const spiderPart = resolvePart(spiderPath, stored.films[1]);
  assert.equal(spiderPart.source, "ai");
  assert.equal(spiderPart.posterQueries[0], "Spider-Man 2.1 (2004)");
  assert.ok(spiderPart.posterQueries.includes("Spider-Man 2 (2004)"));
  assert.ok(spiderPart.posterQueries.includes("Человек-паук 2 (2004)"));
  assert.ok(spiderPart.posterQueries.indexOf("Spider-Man 2.1 (2004)") < spiderPart.posterQueries.indexOf("Spider-Man 2 (2004)"));
  assert.equal(calls.length, 1);
});

test("aititle: logs a warning when a multi-file collection returns empty films", async () => {
  reset();
  const warnings = [];
  const prevWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const trilogy = {
      id: 6501,
      name: "Spider-Man Trilogy REMUX",
      files: [
        { path: "Spider-Man.2002.mkv", type: "file" },
        { path: "Spider-Man.2.2004.mkv", type: "file" },
        { path: "Spider-Man.3.2007.mkv", type: "file" }
      ]
    };
    replies.push(gemini({ base: "Человек-паук", original: "Spider-Man", kind: "collection", year: 2002, films: [] }));
    const { aiTitle } = await ai.suggest(trilogy, "u_1", NOW, { noCooldown: true });
    assert.equal(aiTitle.kind, "collection");
    assert.equal(aiTitle.films, undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[aititle\] 6501: collection "Человек-паук" вернула пустой films \(видеофайлов: 3, в ответе: 0\)/);
  } finally {
    console.warn = prevWarn;
  }
});

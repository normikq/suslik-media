"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-aidiscovery-test-"));
process.env.GEMINI_API_KEY = "test-key-not-real";
process.env.AI_DISCOVERY_COOLDOWN_SEC = "5";
process.env.AI_DISCOVERY_DAILY_MAX = "3";

const test = require("node:test");
const assert = require("node:assert/strict");

const ai = require("../src/services/aidiscovery");

const NOW = Date.parse("2026-11-01T12:00:00Z");
const OWNER = "u_42";

let calls = [];
let replies = [];
function gemini(items) {
  return { status: 200, body: { candidates: [{ content: { parts: [{ text: JSON.stringify({ items }) }] } }], usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 200 } } };
}
globalThis.fetch = async (url, init) => {
  calls.push({ url, body: JSON.parse(init?.body || "{}") });
  const r = replies.shift();
  if (!r) throw new Error("unexpected fetch");
  if (r.throw) throw r.throw;
  return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
};

const looked = [];
const lookup = async q => {
  looked.push(q);
  if (q.startsWith("Nope")) throw new Error("tmdb down");
  return { poster: "/api/poster/img/w500/abc.jpg", rating: 8.1, overview: "Описание", title_ru: "Нечто" };
};

const THING = { title: "Нечто", original: "The Thing", year: 1982, kind: "movie", reason: "«Эталон паранойи на полярной станции» ✨", genres: ["Ужасы", "фантастика"] };

test.beforeEach(() => {
  ai._reset();
  calls = [];
  replies = [];
  looked.length = 0;
});

test("подборка: модель, затем TMDB по «Original (год)», постер w342", async () => {
  replies.push(gemini([THING, { title: "Экзамен", original: "Nope", year: 2009, kind: "movie", reason: "Битва кандидатов в одной комнате." }]));
  const out = await ai.discover("триллер в закрытом пространстве", OWNER, NOW, { lookup });
  assert.equal(out.cached, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /:generateContent$/);
  assert.equal(calls[0].body.generationConfig.temperature, 0.4);
  assert.deepEqual(looked.sort(), ["Nope (2009)", "The Thing (1982)"]);
  const [a, b] = out.items;
  assert.equal(a.poster, "/api/poster/img/w342/abc.jpg");
  assert.equal(a.rating, 8.1);
  assert.equal(a.tmdbTitle, "Нечто");
  assert.equal(a.reason, "Эталон паранойи на полярной станции", "кавычки и эмодзи убраны");
  assert.deepEqual(a.genres, ["ужасы", "фантастика"]);
  assert.equal(b.poster, null, "сбой TMDB — фильм без постера");
});

test("тот же запрос — из памяти, без нового вызова и кулдауна", async () => {
  replies.push(gemini([THING]));
  await ai.discover("Космос без монстров", OWNER, NOW, { lookup });
  const again = await ai.discover("космос  без монстров!", OWNER, NOW + 1000, { lookup });
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1);
});

test("кулдаун на пользователя; fresh повышает температуру", async () => {
  replies.push(gemini([THING]));
  await ai.discover("что-нибудь", OWNER, NOW, { lookup });
  await assert.rejects(ai.discover("другое", OWNER, NOW + 1000, { lookup }), e => e.code === "cooldown" && e.retryAfterMs === 4000);
  replies.push(gemini([THING]));
  await ai.discover("что-нибудь", OWNER, NOW + 6000, { lookup, fresh: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.generationConfig.temperature, 0.9);
});

test("перегрузка Gemini не списывается и не запускает кулдаун", async () => {
  replies.push({ status: 503, body: {} });
  await assert.rejects(ai.discover("драма", OWNER, NOW, { lookup }), e => e.code === "busy");
  replies.push(gemini([THING]));
  const out = await ai.discover("драма", OWNER, NOW + 100, { lookup });
  assert.equal(out.items.length, 1);
  assert.equal(ai.stats(NOW).today.calls, 1);
});

test("дневной лимит", async () => {
  for (let i = 0; i < 3; i++) {
    replies.push(gemini([THING]));
    await ai.discover("запрос " + i, "u_" + i, NOW, { lookup });
  }
  await assert.rejects(ai.discover("ещё", "u_9", NOW, { lookup }), e => e.code === "daily");
});

test("проверка ответа: без года, выдуманный год, повторы, пустой ответ", async () => {
  const items = ai.parseItems({ items: [
    THING,
    { ...THING, title: "Нечто (повтор)" },
    { title: "Без года", original: "No Year", kind: "movie", reason: "x" },
    { title: "Будущее", original: "Future", year: 2099, kind: "movie", reason: "x" },
    { title: "Сериал", original: "Show", year: 2015, kind: "tv", reason: "x" }
  ] }, NOW);
  assert.deepEqual(items.map(i => i.title), ["Нечто", "Сериал"]);
  assert.equal(items[1].kind, "movie", "неизвестный вид — фильм");
  replies.push(gemini([]));
  await assert.rejects(ai.discover("пусто", OWNER, NOW, { lookup }), e => e.code === "bad");
  await assert.rejects(ai.discover(" ", OWNER, NOW, { lookup }), e => e.code === "empty");
});

test("ошибка ключа (400/403) списывается и держит кулдаун; «:)» — пустой запрос", async () => {
  replies.push({ status: 403, body: {} });
  await assert.rejects(ai.discover("драма", OWNER, NOW, { lookup }), e => e.code === "bad");
  assert.equal(ai.stats(NOW).today.calls, 1);
  await assert.rejects(ai.discover("комедия", OWNER, NOW + 1000, { lookup }), e => e.code === "cooldown");
  await assert.rejects(ai.discover(":)", "u_7", NOW, { lookup }), e => e.code === "empty");
  await assert.rejects(ai.discover("??", "u_7", NOW, { lookup }), e => e.code === "empty");
  assert.equal(calls.length, 1);
});

test("истёкшие кулдауны вычищаются", async () => {
  replies.push(gemini([THING]));
  await ai.discover("первый", "u_1", NOW, { lookup });
  replies.push(gemini([THING]));
  await ai.discover("второй", "u_2", NOW + 60000, { lookup });
  assert.equal(ai._cooldownCount(), 1);
});

test("TMDB: не больше 4 поисков одновременно, порядок сохраняется", async () => {
  let now = 0, peak = 0;
  const out = await ai.mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4, async x => {
    peak = Math.max(peak, ++now);
    await new Promise(r => setTimeout(r, 5));
    now--;
    return x * 2;
  });
  assert.equal(peak, 4);
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
});

test("промпт: у русского фильма оригинал по-русски", () => {
  assert.match(ai.PROMPT, /"Брат", а не "Brother"/);
});

test("язык оригинала из TMDB приходит клиенту", async () => {
  replies.push(gemini([{ title: "Брат", original: "Брат", year: 1997, kind: "movie", reason: "Девяностые." }]));
  const out = await ai.discover("девяностые", OWNER, NOW, { lookup, refLookup: async () => ({ original_language: "ru" }) });
  assert.equal(out.items[0].lang, "ru");
});

test("подбор учитывает личный вкус, отбрасывает уже просмотренный tid и разделяет кэш по владельцам", async () => {
  const history = require("../src/services/history");
  const ratings = require("../src/services/ratings");
  const titles = require("../src/services/titles");
  const owner = "u_54";
  const watched = "tmdb:movie:541";
  const favorite = "tmdb:movie:542";
  const disliked = "tmdb:movie:543";
  titles.snapshot(watched, { name: "The Thing", year: 1982 });
  titles.snapshot(favorite, { name: "Понравившийся фильм" });
  titles.snapshot(disliked, { name: "Неудачный боевик" });
  history.markWatched(owner, watched, { completed: true }, NOW);
  ratings.set(owner, favorite, 9, NOW);
  ratings.set(owner, disliked, 3, NOW);
  const next = { title: "Прибытие", original: "Arrival", year: 2016, kind: "movie", reason: "Контакт." };
  const lookupWithTid = async q => ({ tid: q.startsWith("The Thing") ? watched : "tmdb:movie:544" });
  replies.push(gemini([THING, next]), gemini([THING, next]), gemini([next]));
  const first = await ai.discover("фантастика", owner, NOW, { lookup: lookupWithTid });
  assert.deepEqual(first.items.map(item => item.tid), ["tmdb:movie:544"]);
  const prompt = calls[0].body.contents[0].parts[0].text;
  assert.match(prompt, /Понравившийся фильм/);
  assert.match(prompt, /Неудачный боевик/);
  assert.match(prompt, /The Thing/);
  assert.equal((await ai.discover("фантастика", owner, NOW + 100, { lookup: lookupWithTid })).cached, true);
  const other = await ai.discover("фантастика", "u_55", NOW + 100, { lookup: lookupWithTid });
  assert.equal(other.cached, false);
  assert.equal(other.items.length, 2);
  assert.doesNotMatch(calls[1].body.contents[0].parts[0].text, /Понравившийся фильм|The Thing/);
  ratings.set(owner, favorite, 2, NOW + 300);
  assert.equal((await ai.discover("фантастика", owner, NOW + 6000, { lookup: lookupWithTid })).cached, false);
});

test("neutral accounts share the cache and a manual rating excludes its title", async () => {
  const ratings = require("../src/services/ratings");
  const rated = "tmdb:movie:561";
  const lookupWithTid = async () => ({ tid: rated });
  replies.push(gemini([THING]), gemini([THING]));
  assert.equal((await ai.discover("полярная станция", "u_56", NOW, { lookup: lookupWithTid })).cached, false);
  assert.equal((await ai.discover("полярная станция", "u_57", NOW, { lookup: lookupWithTid })).cached, true);
  ratings.set("u_58", rated, 6, NOW);
  const personal = await ai.discover("полярная станция", "u_58", NOW, { lookup: lookupWithTid });
  assert.equal(personal.cached, false);
  assert.deepEqual(personal.items, []);
  assert.equal(calls.length, 2);
});

test("unmark allows a film back into discovery even when watched time remains", async () => {
  const history = require("../src/services/history");
  const uid = "u_60";
  const tid = "tmdb:movie:600";
  const len = 1_200_000;
  const key = "600|The.Thing.mkv";
  const identity = { tid, kind: "movie" };
  history.onWatchProgress(uid, key, null, { p: 120_000, l: len, a: NOW }, identity);
  history.onWatchProgress(uid, key, null, { p: 1_150_000, l: len, a: NOW + 1_030_000 }, identity);
  assert.equal(history.get(uid, tid).completed, true);
  const next = { title: "Прибытие", original: "Arrival", year: 2016, kind: "movie", reason: "Контакт." };
  replies.push(gemini([THING, next]), gemini([THING, next]));
  const lookupPair = async q => ({ tid: q.startsWith("The Thing") ? tid : "tmdb:movie:601" });
  assert.deepEqual((await ai.discover("фантастика", uid, NOW, { lookup: lookupPair })).items.map(item => item.tid), ["tmdb:movie:601"]);
  history.markWatched(uid, tid, { completed: false }, NOW + 5_681_000);
  assert.ok(history.get(uid, tid).watchedSec >= 120);
  const result = await ai.discover("фантастика", uid, NOW + 5_682_000, { lookup: lookupPair });
  assert.deepEqual(result.items.map(item => item.tid), [tid, "tmdb:movie:601"]);
});

test("discovery matches watched raw titles and unlinked releases against TMDB results", async () => {
  const history = require("../src/services/history");
  const titles = require("../src/services/titles");
  const uid = "u_61";
  const thing = titles.rawTid("The Thing");
  const arrival = "magnet:611";
  titles.snapshot(arrival, { name: "Прибытие" });
  history.markWatched(uid, thing, { completed: true }, NOW);
  history.markWatched(uid, arrival, { completed: true }, NOW);
  replies.push(gemini([THING, { title: "Прибытие", original: "Arrival", year: 2016, kind: "movie", reason: "Контакт." },
    { title: "Контакт", original: "Contact", year: 1997, kind: "movie", reason: "Первый контакт." }]));
  const lookup = async q => ({ tid: "tmdb:movie:" + (q.startsWith("The Thing") ? 611 : q.startsWith("Arrival") ? 612 : 613) });
  const result = await ai.discover("фантастика", uid, NOW, { lookup });
  assert.deepEqual(result.items.map(item => item.tid), ["tmdb:movie:613"]);
  assert.equal(titles.resolveTid(thing), thing);
  assert.equal(titles.resolveTid(arrival), arrival);
});

test("failed TMDB enrichment still excludes a watched TMDB title by original name", async () => {
  const history = require("../src/services/history");
  const { snapshot } = require("../src/services/titles");
  const owner = "u_760";
  const tid = "tmdb:movie:760";
  snapshot(tid, { name: "Original Observers", kind: "movie" });
  history.markWatched(owner, tid, { completed: true }, NOW);
  replies.push(gemini([{ title: "Наблюдатели", original: "Original Observers", kind: "movie", year: 2005, reason: "A", },
    { title: "Другая лента", original: "Another Film", kind: "movie", year: 2004, reason: "B" }]));
  const result = await ai.discover("без повторов", owner, NOW, { lookup: async () => { throw new Error("offline"); } });
  assert.deepEqual(result.items.map(item => item.original), ["Another Film"]);
});

"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-ai-test-"));
process.env.SESSION_SECRET = "test-session-secret-do-not-use";
process.env.GEMINI_API_KEY = "test-key-not-real";
process.env.AI_PROVIDERS = "gemini,backup";
process.env.AI_TIMEOUT_MS = "200";
process.env.AI_ORDER_DAILY_MAX = "3";
process.env.AI_ORDER_COOLDOWN_SEC = "5";

const test = require("node:test");
const assert = require("node:assert/strict");
const ai = require("../src/services/ai");
const orderAi = require("../src/services/order-ai");
const rules = require("../src/services/order-parse");

let NOW = Date.parse("2026-11-01T12:00:00Z");
let gem;

// Фейковый провайдер с очередью ответов
function fake(replies) {
  const queue = replies.slice();
  const p = {
    calls: 0,
    seen: [],
    async call(req) {
      p.calls++;
      p.seen.push(req);
      const r = queue.length > 1 ? queue.shift() : queue[0];
      if (!r) return { text: "{}", usage: { in: 10, out: 5 } };
      if (r.hang) {
        return new Promise((_, rej) =>
          req.signal?.addEventListener("abort", () =>
            rej(Object.assign(new Error("aborted"), { code: "timeout" }))
          )
        );
      }
      if (r.err) throw Object.assign(new Error(r.err), { code: r.err, status: r.status });
      if ("json" in r) return { text: JSON.stringify(r.json), usage: { in: 10, out: 5 } };
      return { text: r.text, usage: { in: 10, out: 5 } };
    }
  };
  return p;
}

test.beforeEach(() => {
  NOW = Date.parse("2026-11-01T12:00:00Z");
  ai._reset();
  ai._setNow(() => NOW);
  gem = fake([]);
  ai._setProviders({ gemini: gem });
});

test("parseQuery: успешный разбор через ИИ и язык интерфейса", async () => {
  const qRu = "Бегущие по краю 2 серии 5–10 с озвучкой OnWave";
  gem = fake([{
    json: {
      kind: "series",
      titles: ["Киберпанк: Бегущие по краю", "Cyberpunk: Edgerunners"],
      year: 2022,
      season: null,
      episodes: [10, 5, 6, 7, 8, 9, 5],
      audio: ["OnWave"],
      edition: null,
      hints: null,
      confidence: 0.9
    }
  }]);
  ai._setProviders({ gemini: gem });

  const res = await orderAi.parseQuery(qRu, { lang: "ru", owner: "u_1" });
  assert.equal(res.via, "ai");
  assert.deepEqual(res.parsed.episodes, [5, 6, 7, 8, 9, 10]);
  assert.deepEqual(res.parsed.titles, ["Киберпанк: Бегущие по краю", "Cyberpunk: Edgerunners"]);
  assert.deepEqual(res.parsed.audio, ["OnWave"]);
  assert.equal(res.parsed.year, 2022);
  assert.ok(gem.seen[0].user.includes(qRu));
  assert.ok(gem.seen[0].user.includes("Язык интерфейса: ru"));
  assert.equal(gem.seen[0].schema, orderAi.PARSE_SCHEMA);

  // Проверка английского интерфейса на отдельном запросе и владельце
  const resEn = await orderAi.parseQuery("Cyberpunk Edgerunners ep 1", { lang: "en", owner: "u_2" });
  assert.equal(resEn.via, "ai");
  assert.ok(gem.seen[1].user.includes("Язык интерфейса: en"));
});

test("cleanParsed: нормализация и санитизация полей", () => {
  const out = orderAi.cleanParsed({
    kind: "film",
    titles: [],
    year: 1700,
    season: null,
    episodes: [],
    audio: ["x".repeat(41), "дубляж"],
    edition: null,
    hints: null,
    confidence: 5
  }, "запрос");

  assert.equal(out.kind, "unknown");
  assert.deepEqual(out.titles, ["запрос"]);
  assert.equal(out.year, null);
  assert.equal(out.episodes, null);
  assert.deepEqual(out.audio, ["дубляж"]);
  assert.equal(out.confidence, 1);
});

test("parseQuery: попадание в кэш по нормализованному запросу", async () => {
  gem = fake([{
    json: {
      kind: "movie",
      titles: ["Бьютифул"],
      year: 2010,
      season: null,
      episodes: null,
      audio: [],
      edition: null,
      hints: null,
      confidence: 0.9
    }
  }]);
  ai._setProviders({ gemini: gem });

  const first = await orderAi.parseQuery("Бьютифул!!", { owner: "u_3" });
  assert.equal(first.via, "ai");
  assert.equal(gem.calls, 1);

  const second = await orderAi.parseQuery("бьютифул", { owner: "u_3" });
  assert.equal(second.via, "ai");
  assert.equal(second.cached, true);
  assert.equal(gem.calls, 1);
});

for (const c of [
  { name: "http", reply: { err: "http", status: 400 }, code: "provider", query: "Матрица 1999", owner: "u_4" },
  { name: "timeout", reply: { hang: true }, code: "timeout", query: "Начало 2010", owner: "u_5" },
  { name: "bad_json", reply: { text: "not json" }, code: "bad_json", query: "Интерстеллар 2014", owner: "u_6" },
  { name: "disabled", reply: null, code: "disabled", query: "Дюна 2021", owner: "u_7" }
]) {
  test(`parseQuery: откат на правила при ${c.name}`, async () => {
    if (c.reply) {
      gem = fake([c.reply]);
      ai._setProviders({ gemini: gem });
    } else {
      ai._setProviders({});
    }
    const res = await orderAi.parseQuery(c.query, { owner: c.owner });
    assert.equal(res.via, "rules");
    assert.equal(res.error, c.code);
    assert.deepEqual(res.parsed, rules.parseQuery(c.query));
  });
}

test("parseQuery: дневной лимит на заказы", async () => {
  gem = fake([{
    json: {
      kind: "movie",
      titles: ["Фильм"],
      year: 2020,
      season: null,
      episodes: null,
      audio: [],
      edition: null,
      hints: null,
      confidence: 0.8
    }
  }]);
  ai._setProviders({ gemini: gem });

  for (const [i, owner] of ["u_11", "u_12", "u_13"].entries()) {
    const r = await orderAi.parseQuery(`Уникальный фильм ${i}`, { owner });
    assert.equal(r.via, "ai");
  }

  const fourth = await orderAi.parseQuery("Четвёртый фильм сверх лимита", { owner: "u_14" });
  assert.equal(fourth.via, "rules");
  assert.equal(fourth.error, "limit");
});

test("parseQuery: кулдаун на владельца", async () => {
  gem = fake([{
    json: {
      kind: "movie",
      titles: ["Тест"],
      year: 2021,
      season: null,
      episodes: null,
      audio: [],
      edition: null,
      hints: null,
      confidence: 0.8
    }
  }]);
  ai._setProviders({ gemini: gem });

  const first = await orderAi.parseQuery("Первый запрос кулдаун", { owner: "u_21" });
  assert.equal(first.via, "ai");

  const second = await orderAi.parseQuery("Второй запрос сразу же", { owner: "u_21" });
  assert.equal(second.via, "rules");
  assert.equal(second.error, "cooldown");
});

test("parseQuery: пустой запрос после нормализации", async () => {
  const res = await orderAi.parseQuery("  !! ");
  assert.equal(res.via, "rules");
  assert.equal(res.error, "empty");
  assert.equal(gem.calls, 0);
});

test("nameFilm: успешный подбор и граничные случаи", async () => {
  gem = fake([
    { json: { titles: ["Бьютифул", "Biutiful"], year: 2010, confidence: 0.8 } },
    { json: { titles: ["Что-то"], year: 2015, confidence: 0.2 } },
    { json: { titles: [], year: 2015, confidence: 0.9 } },
    { err: "http", status: 400 }
  ]);
  ai._setProviders({ gemini: gem });

  const ok = await orderAi.nameFilm({ hints: "режиссёр Иньярриту, Барселона" });
  assert.deepEqual(ok, { titles: ["Бьютифул", "Biutiful"], year: 2010 });

  assert.equal(await orderAi.nameFilm("низкая уверенность подсказка"), null);
  assert.equal(await orderAi.nameFilm("пустой список названий"), null);
  assert.equal(await orderAi.nameFilm("ошибка провайдера подсказка"), null);

  const callsBeforeEmpty = gem.calls;
  assert.equal(await orderAi.nameFilm(""), null);
  assert.equal(gem.calls, callsBeforeEmpty);
});

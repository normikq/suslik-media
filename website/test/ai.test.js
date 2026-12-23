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
const gemini = require("../src/services/providers/gemini");

const BASE_NOW = Date.parse("2026-11-01T12:00:00Z");
let NOW = BASE_NOW;

const SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    year: { type: ["integer", "null"] }
  },
  required: ["title", "year"]
};
const GOOD = { title: "Бьютифул", year: 2010 };

// Фейковый провайдер с очередью ответов
function fake(replies) {
  const queue = Array.isArray(replies) ? [...replies] : [replies];
  const p = {
    calls: 0,
    seen: [],
    call: async (req) => {
      p.calls++;
      p.seen.push(req);
      const r = queue.length > 1 ? queue.shift() : queue[0];
      if (r.hang) {
        return new Promise((_, rej) => {
          req.signal?.addEventListener("abort", () =>
            rej(Object.assign(new Error("aborted"), { code: "timeout" }))
          );
        });
      }
      if (r.err) throw Object.assign(new Error(r.err), { code: r.err, status: r.status });
      const text = r.json !== undefined ? JSON.stringify(r.json) : r.text;
      return { text, usage: { in: 10, out: 5 } };
    }
  };
  return p;
}

test.beforeEach(() => {
  NOW = BASE_NOW;
  ai._reset();
  ai._setNow(() => NOW);
});

test("порядок провайдеров: gemini отвечает первым, backup не вызывается", async () => {
  const g = fake([{ json: GOOD }]);
  const b = fake([{ json: GOOD }]);
  ai._setProviders({ gemini: g, backup: b });

  const r = await ai.json("misc.test", { user: "hi", schema: SCHEMA, cacheKey: "k_order" });
  assert.equal(r.provider, "gemini");
  assert.equal(r.cached, false);
  assert.deepEqual(r.data, GOOD);
  assert.equal(b.calls, 0);
});

const FALLBACK_CASES = [
  { name: "timeout", reply: { hang: true }, errCode: "timeout", timeoutMs: 50 },
  { name: "rate", reply: { err: "rate", status: 429 }, errCode: "rate" },
  { name: "server", reply: { err: "server", status: 503 }, errCode: "server" },
  { name: "refused", reply: { err: "refused" }, errCode: "refused" },
  { name: "bad_json (невалидный JSON)", reply: { text: "not json" }, errCode: "bad_json" },
  { name: "bad_json (несоответствие схеме)", reply: { json: { title: "x" } }, errCode: "bad_json" }
];

for (const c of FALLBACK_CASES) {
  test(`фолбэк на backup при ${c.name}`, async () => {
    const g = fake([c.reply]);
    const b = fake([{ json: GOOD }]);
    ai._setProviders({ gemini: g, backup: b });

    const r = await ai.json("misc.fb", {
      user: "hi",
      schema: SCHEMA,
      timeoutMs: c.timeoutMs,
      cacheKey: `k_fb_${c.name}`
    });
    assert.equal(r.provider, "backup");
    assert.deepEqual(r.data, GOOD);
    assert.equal(ai.stats().providers.gemini.errors[c.errCode], 1);
  });
}

test("нет фолбэка при http-ошибке", async () => {
  const g = fake([{ err: "http", status: 400 }]);
  const b = fake([{ json: GOOD }]);
  ai._setProviders({ gemini: g, backup: b });

  await assert.rejects(
    ai.json("misc.http", { user: "hi", schema: SCHEMA, cacheKey: "k_http" }),
    (e) => e.code === "provider" && e.attempts[0].code === "http"
  );
  assert.equal(b.calls, 0);
});

test("все провайдеры таймаут -> timeout; все невалидный JSON -> bad_json", async () => {
  ai._setProviders({ gemini: fake([{ hang: true }]), backup: fake([{ hang: true }]) });
  await assert.rejects(
    ai.json("misc.all_to", { user: "hi", schema: SCHEMA, timeoutMs: 50 }),
    (e) => e.code === "timeout"
  );

  ai._setProviders({ gemini: fake([{ text: "nope" }]), backup: fake([{ text: "nope" }]) });
  await assert.rejects(
    ai.json("misc.all_bad", { user: "hi", schema: SCHEMA }),
    (e) => e.code === "bad_json"
  );
});

test("disabled: пустой список провайдеров и пропуск отключённого", async () => {
  ai._setProviders({});
  await assert.rejects(
    ai.json("misc.dis", { user: "hi", schema: SCHEMA }),
    (e) => e.code === "disabled"
  );

  const g = Object.assign(fake([{ json: GOOD }]), { enabled: () => false });
  const b = fake([{ json: GOOD }]);
  ai._setProviders({ gemini: g, backup: b });
  const r = await ai.json("misc.skip", { user: "hi", schema: SCHEMA });
  assert.equal(r.provider, "backup");
  assert.equal(g.calls, 0);
});

test("кэш: попадание, разные задачи, TTL 7 дней, персистентность и без cacheKey", async () => {
  const g = fake([{ json: GOOD }]);
  ai._setProviders({ gemini: g });

  const r1 = await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "c1", owner: "u_10" });
  assert.equal(r1.cached, false);
  const r2 = await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "c1", owner: "u_10" });
  assert.equal(r2.cached, true);
  assert.equal(g.calls, 1);

  const rDiff = await ai.json("order.name", { user: "a", schema: SCHEMA, cacheKey: "c1", owner: "u_11" });
  assert.equal(rDiff.cached, false);
  assert.equal(g.calls, 2);

  NOW += 7 * 24 * 3600 * 1000 + 1;
  const rExp = await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "c1", owner: "u_10" });
  assert.equal(rExp.cached, false);
  assert.equal(g.calls, 3);

  ai._reloadCache();
  assert.equal(fs.existsSync(ai.CACHE_FILE), true);
  const rReload = await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "c1", owner: "u_10" });
  assert.equal(rReload.cached, true);
  assert.equal(g.calls, 3);

  const n1 = await ai.json("misc.nokey", { user: "a", schema: SCHEMA });
  const n2 = await ai.json("misc.nokey", { user: "a", schema: SCHEMA });
  assert.equal(n1.cached, false);
  assert.equal(n2.cached, false);
  assert.equal(g.calls, 5);
});

test("inflight: два параллельных запроса с одним ключом делают 1 вызов", async () => {
  let calls = 0;
  ai._setProviders({
    gemini: {
      call: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return { text: JSON.stringify(GOOD), usage: { in: 10, out: 5 } };
      }
    }
  });

  const [a, b] = await Promise.all([
    ai.json("misc.inf", { user: "a", schema: SCHEMA, cacheKey: "inf1" }),
    ai.json("misc.inf", { user: "a", schema: SCHEMA, cacheKey: "inf1" })
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a.data, GOOD);
  assert.deepEqual(b.data, GOOD);
});

test("дневной лимит: 3 вызова order.parse, 4-й limit, сброс через сутки, misc без лимита", async () => {
  ai._setProviders({ gemini: fake([{ json: GOOD }]) });

  for (let i = 1; i <= 3; i++) {
    await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: `d_${i}`, owner: `u_${i}` });
  }
  await assert.rejects(
    ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "d_4", owner: "u_4" }),
    (e) => e.code === "limit" && e.retryAfterMs > 0
  );

  NOW += 24 * 3600 * 1000;
  const ok = await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "d_5", owner: "u_5" });
  assert.deepEqual(ok.data, GOOD);

  // Исчерпываем лимит снова и проверяем, что misc не ограничен
  for (let i = 6; i <= 7; i++) {
    await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: `d_${i}`, owner: `u_${i}` });
  }
  await assert.rejects(
    ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "d_8", owner: "u_8" }),
    (e) => e.code === "limit"
  );
  for (let i = 1; i <= 5; i++) {
    await ai.json("misc.free", { user: "a", schema: SCHEMA, cacheKey: `m_${i}` });
  }
});

test("возврат квоты при перегрузке и списание при bad_json", async () => {
  ai._setProviders({
    gemini: fake([{ err: "rate", status: 429 }]),
    backup: fake([{ err: "rate", status: 429 }])
  });

  await assert.rejects(
    ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "ref_1", owner: "u_20" }),
    (e) => e.code === "provider"
  );
  assert.equal(ai.stats().tasks["order.parse"].day.used, 0);

  ai._setProviders({ gemini: fake([{ json: GOOD }]) });
  const ok = await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "ref_2", owner: "u_20" });
  assert.deepEqual(ok.data, GOOD);

  ai._setProviders({
    gemini: fake([{ text: "bad" }]),
    backup: fake([{ text: "bad" }])
  });
  await assert.rejects(
    ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "ref_3", owner: "u_21" }),
    (e) => e.code === "bad_json"
  );
  assert.equal(ai.stats().tasks["order.parse"].day.used, 2);
  await assert.rejects(
    ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "ref_4", owner: "u_21" }),
    (e) => e.code === "cooldown"
  );
});

test("кулдаун: per-owner, истечение через 5с, другой владелец и невалидный owner", async () => {
  ai._setProviders({ gemini: fake([{ json: GOOD }]) });

  await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "cd_1", owner: "u_7" });
  await assert.rejects(
    ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "cd_2", owner: "u_7" }),
    (e) => e.code === "cooldown" && e.retryAfterMs > 0 && e.retryAfterMs <= 5000
  );

  NOW += 5000;
  await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "cd_3", owner: "u_7" });

  await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "cd_4", owner: "u_8" });

  // Невалидный owner не получает кулдаун (новые сутки: дневной предел 3 уже выбран)
  NOW += 24 * 3600 * 1000;
  await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "cd_5", owner: "bob" });
  await ai.json("order.parse", { user: "a", schema: SCHEMA, cacheKey: "cd_6", owner: "bob" });
});

test("stats: счётчики провайдеров, задач, перцентили и кэш", async () => {
  ai._setProviders({ gemini: fake([{ json: GOOD }]) });

  await ai.json("misc.st", { user: "a", schema: SCHEMA, cacheKey: "st_1" });
  await ai.json("misc.st", { user: "a", schema: SCHEMA, cacheKey: "st_1" });
  await ai.json("misc.st", { user: "a", schema: SCHEMA, cacheKey: "st_2" });

  const s = ai.stats();
  assert.equal(s.providers.gemini.calls, 2);
  assert.equal(s.providers.gemini.ok, 2);
  assert.equal(s.providers.gemini.tokens.in, 20);
  assert.equal(s.tasks["misc.st"].calls, 2);
  assert.equal(typeof s.providers.gemini.p50, "number");
  assert.ok(s.providers.gemini.p95 >= s.providers.gemini.p50);
  assert.equal(s.cache.hits, 1);
  assert.equal(s.cache.misses, 2);
});

test("validate: типы, null, required, enum и вложенные пути", () => {
  assert.equal(ai.validate(SCHEMA, GOOD), null);
  assert.equal(ai.validate(SCHEMA, { title: "x", year: null }), null);
  assert.equal(typeof ai.validate(SCHEMA, { title: "x", year: "2010" }), "string");
  assert.match(ai.validate(SCHEMA, { year: 2010 }), /title/);
  assert.equal(typeof ai.validate({ type: "string", enum: ["a", "b"] }, "c"), "string");

  const nested = {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: { type: "object", properties: { year: { type: "integer" } } }
      }
    }
  };
  assert.match(ai.validate(nested, { items: [{ year: 1.5 }] }), /items\[0\]\.year/);
});

test("gemini provider: запрос, схема и маппинг ошибок", async () => {
  let lastReq = null;
  let nextResp = null;

  gemini._setHttp(async (url, init) => {
    lastReq = { url, init, body: JSON.parse(init.body) };
    if (nextResp.throw) throw nextResp.throw;
    return {
      status: nextResp.status,
      ok: nextResp.status < 300,
      json: async () => nextResp.body
    };
  });

  try {
    nextResp = {
      status: 200,
      body: {
        candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 }
      }
    };
    const res = await gemini.call({
      system: "S",
      user: "U",
      schema: SCHEMA,
      temperature: 0.1,
      maxTokens: 100
    });
    assert.equal(res.text, '{"a":1}');
    assert.deepEqual(res.usage, { in: 7, out: 3 });
    assert.ok(lastReq.url.includes(":generateContent"));
    assert.equal(lastReq.init.headers["x-goog-api-key"], "test-key-not-real");
    assert.equal(lastReq.body.generationConfig.responseSchema.type, "OBJECT");
    assert.equal(lastReq.body.generationConfig.responseSchema.properties.year.nullable, true);
    assert.equal(lastReq.body.generationConfig.responseSchema.properties.year.type, "INTEGER");
    assert.equal(lastReq.body.generationConfig.temperature, 0.1);
    assert.equal(lastReq.body.generationConfig.maxOutputTokens, 100);
    assert.equal(lastReq.body.systemInstruction.parts[0].text, "S");

    nextResp = { status: 429, body: {} };
    await assert.rejects(gemini.call({ user: "U" }), (e) => e.code === "rate");

    nextResp = { status: 503, body: {} };
    await assert.rejects(gemini.call({ user: "U" }), (e) => e.code === "server");

    nextResp = { status: 400, body: {} };
    await assert.rejects(gemini.call({ user: "U" }), (e) => e.code === "http");

    nextResp = { throw: Object.assign(new Error("t"), { name: "TimeoutError" }) };
    await assert.rejects(gemini.call({ user: "U" }), (e) => e.code === "timeout");

    nextResp = { throw: new Error("x") };
    await assert.rejects(gemini.call({ user: "U" }), (e) => e.code === "network");

    nextResp = { status: 200, body: { promptFeedback: { blockReason: "SAFETY" } } };
    await assert.rejects(gemini.call({ user: "U" }), (e) => e.code === "refused");

    nextResp = { status: 200, body: { candidates: [{ content: { parts: [] }, finishReason: "STOP" }] } };
    await assert.rejects(gemini.call({ user: "U" }), (e) => e.code === "refused");
  } finally {
    gemini._setHttp(null);
  }
});

test("route /api/ai/stats: 401 без токена, 403 для allow, 200 для admin", async () => {
  const express = require("express");
  const users = require("../src/services/users");

  function deviceToken(discordId, role) {
    const user = users.findOrCreateUser({ id: discordId, username: "u" + discordId }, role);
    const pairing = users.createDevicePairing("AI Tester");
    users.authorizeDevicePairing(pairing.user_code, user.id);
    return users.pollDevicePairing(pairing.code).device_token;
  }

  const app = express();
  app.use(require("../src/routes/ai"));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/api/ai/stats`;

  try {
    const r401 = await fetch(url);
    assert.equal(r401.status, 401);

    const userTok = deviceToken("ai_user_1", "allow");
    const r403 = await fetch(url, { headers: { "X-Device-Token": userTok } });
    assert.equal(r403.status, 403);

    const adminTok = deviceToken("ai_admin_1", "admin");
    const r200 = await fetch(url, { headers: { "X-Device-Token": adminTok } });
    assert.equal(r200.status, 200);
    const body = await r200.json();
    assert.equal(typeof body.providers, "object");
    assert.equal(typeof body.cache, "object");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

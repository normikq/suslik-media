"use strict";

const fs = require("fs");
const path = require("path");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");

// ---- Общий слой ИИ (docs/AI-ORDER.md §5) -------------------------------------------------------------------------
// ai.json(task, opts) — один вызов «вопрос -> JSON по схеме» для любой задачи (сейчас — разбор заказа, order-ai.js).
// Поставщики — по порядку AI_PROVIDERS (по умолчанию gemini): первый основной, следующие — запасные при таймауте,
// 429, 5xx, сетевой ошибке, отказе модели и ответе, который не разобрался как JSON по схеме. Прочие 4xx (ключ,
// запрос) — запасного не зовут: та же ошибка повторится.
// Кэш — по task + cacheKey на 7 дней в DATA_DIR/ai-cache.json, до 5000 записей. Попадание в кэш не тратит лимитов.
// Лимиты — как у aidiscovery: кулдаун на владельца (owner) и суточный предел на сервер, отдельно для каждой задачи;
// перегрузка (429/5xx), таймаут и сеть не списываются и кулдаун не держат.
// Счётчики (stats) — вызовы, ошибки по кодам, задержка p50/p95, токены — по поставщикам и задачам, в памяти.

const env = (name, def) => {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(v) ? Math.max(0, v) : def;
};

const PROVIDER_ORDER = String(process.env.AI_PROVIDERS || "gemini").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const TIMEOUT_MS = env("AI_TIMEOUT_MS", 8000);
const ORDER_DAILY_MAX = env("AI_ORDER_DAILY_MAX", 1000);
const ORDER_COOLDOWN_SEC = env("AI_ORDER_COOLDOWN_SEC", 2);
const CACHE_FILE = path.join(config.DATA_DIR, "ai-cache.json");
const CACHE_MS = 7 * 24 * 3600 * 1000;
const CACHE_MAX = 5000;
const SAMPLES = 200; // последних задержек на счётчик для p50/p95
const OWNER_RE = /^(?:[a-f0-9]{32}|u_\d{1,25})$/;
const FALLBACK = new Set(["timeout", "network", "rate", "server", "refused", "bad_json", "disabled"]);
const OVERLOAD = new Set(["timeout", "network", "rate", "server"]);

class AiError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "AiError";
    this.code = code;
    Object.assign(this, extra);
  }
}

// Известные поставщики. Неизвестное имя в AI_PROVIDERS пропускается (claude появится на этапе 6).
const KNOWN = { gemini: () => require("./providers/gemini") };
let providers = null; // имя -> модуль поставщика; null — взять из AI_PROVIDERS
function providerList() {
  if (!providers) {
    providers = {};
    for (const name of PROVIDER_ORDER) {
      if (!KNOWN[name]) continue;
      try { providers[name] = KNOWN[name](); } catch (err) { console.error(`ИИ: поставщик ${name} не загрузился:`, err.message); }
    }
  }
  return Object.entries(providers).map(([name, p]) => ({ name, p }));
}

/** Лимиты задачи: заказ (order.*) — AI_ORDER_*; остальные — без кулдауна и предела (пока у них свои, в aititle/aidiscovery). */
function limitsFor(task) {
  if (String(task).startsWith("order")) return { group: "order", dailyMax: ORDER_DAILY_MAX, cooldownMs: ORDER_COOLDOWN_SEC * 1000 };
  return { group: String(task), dailyMax: 0, cooldownMs: 0 };
}

let now = () => Date.now();
let cooldowns = new Map(); // group|owner -> когда звал модель
let day = { d: "", used: {} }; // used: group -> вызовов за сутки
let cache = null; // key -> { at, data, provider }
const inflight = new Map();
let cacheStats = { hits: 0, misses: 0 };
let counters = { providers: {}, tasks: {} };

const newCounter = () => ({ calls: 0, ok: 0, cached: 0, errors: {}, tokens: { in: 0, out: 0 }, ms: [] });
function counter(kind, name) {
  return counters[kind][name] || (counters[kind][name] = newCounter());
}
function sample(c, ms) {
  c.ms.push(ms);
  if (c.ms.length > SAMPLES) c.ms.shift();
}
function pct(list, p) {
  if (!list.length) return null;
  const s = list.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

function rollDay(t) {
  const d = new Date(t).toISOString().slice(0, 10);
  if (day.d !== d) day = { d, used: {} };
}

// ---- Кэш на диске ------------------------------------------------------------------------------------------------
const saveCache = makeJsonWriter(CACHE_FILE, () => ({ v: 1, entries: [...(cache || new Map())] }));

function loadCache() {
  if (cache) return cache;
  cache = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    const t = now();
    for (const [k, v] of Array.isArray(raw?.entries) ? raw.entries : []) {
      if (typeof k === "string" && v && Number.isFinite(v.at) && t - v.at < CACHE_MS) cache.set(k, v);
    }
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  } catch (err) {
    if (err.code !== "ENOENT") console.error("ИИ: кэш ai-cache.json не прочитался:", err.message);
  }
  return cache;
}

function cacheGet(key) {
  const c = loadCache();
  const hit = c.get(key);
  if (!hit) return null;
  if (now() - hit.at >= CACHE_MS) {
    c.delete(key);
    saveCache();
    return null;
  }
  // свежее использование — в конец очереди вытеснения
  c.delete(key);
  c.set(key, hit);
  return hit;
}

function cachePut(key, data, provider) {
  const c = loadCache();
  c.delete(key);
  c.set(key, { at: now(), data, provider });
  while (c.size > CACHE_MAX) c.delete(c.keys().next().value);
  saveCache();
}

// ---- Проверка ответа по схеме (поднабор JSON Schema: type, properties, required, items, enum) ------------------
function typeOk(t, v) {
  switch (t) {
    case "null": return v === null;
    case "string": return typeof v === "string";
    case "integer": return Number.isInteger(v);
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "boolean": return typeof v === "boolean";
    case "array": return Array.isArray(v);
    case "object": return v !== null && typeof v === "object" && !Array.isArray(v);
    default: return true;
  }
}

/** null — подходит; иначе строка с первым несовпадением («items[0].year: ожидался integer»). */
function validate(schema, v, at = "$") {
  if (!schema || typeof schema !== "object") return null;
  if (schema.type !== undefined) {
    const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).map(t => String(t).toLowerCase());
    if (!types.some(t => typeOk(t, v))) return `${at}: ожидался ${types.join("|")}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(v)) return `${at}: значение не из списка`;
  if (Array.isArray(v) && schema.items) {
    for (let i = 0; i < v.length; i++) {
      const e = validate(schema.items, v[i], `${at}[${i}]`);
      if (e) return e;
    }
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const k of Array.isArray(schema.required) ? schema.required : []) {
      if (!(k in v)) return `${at}.${k}: нет поля`;
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (k in v) {
        const e = validate(sub, v[k], `${at}.${k}`);
        if (e) return e;
      }
    }
  }
  return null;
}

function parseJson(text) {
  let s = String(text ?? "").trim();
  // на случай ответа в ```json … ``` (у Gemini с responseMimeType не бывает, у других поставщиков — может)
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1];
  return JSON.parse(s);
}

// ---- Вызов -------------------------------------------------------------------------------------------------------
function withTimeout(promise, ms, ctrl) {
  let timer;
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(Object.assign(new Error("timeout"), { code: "timeout" }));
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

async function callOne(name, p, task, opts, timeoutMs) {
  const pc = counter("providers", name);
  pc.calls++;
  const started = now();
  const ctrl = new AbortController();
  let out;
  try {
    out = await withTimeout(
      Promise.resolve().then(() => p.call({
        system: opts.system, user: opts.user, schema: opts.schema, maxTokens: opts.maxTokens,
        temperature: opts.temperature, signal: ctrl.signal, task
      })),
      timeoutMs, ctrl
    );
  } catch (err) {
    const code = FALLBACK.has(err?.code) || err?.code === "http" ? err.code : "network";
    pc.errors[code] = (pc.errors[code] || 0) + 1;
    if (err?.usage) addTokens(pc, err.usage);
    sample(pc, now() - started);
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { code, provider: name });
  }
  const ms = now() - started;
  sample(pc, ms);
  addTokens(pc, out?.usage);
  let data;
  try {
    data = parseJson(out?.text);
  } catch {
    pc.errors.bad_json = (pc.errors.bad_json || 0) + 1;
    throw Object.assign(new Error("ответ не JSON"), { code: "bad_json", provider: name, usage: out?.usage });
  }
  const bad = validate(opts.schema, data);
  if (bad) {
    pc.errors.bad_json = (pc.errors.bad_json || 0) + 1;
    throw Object.assign(new Error("ответ не по схеме: " + bad), { code: "bad_json", provider: name, usage: out?.usage });
  }
  pc.ok++;
  return { data, ms, usage: out?.usage };
}

function addTokens(c, usage) {
  if (!usage) return;
  c.tokens.in += Number(usage.in) || 0;
  c.tokens.out += Number(usage.out) || 0;
}

const ERROR_TEXT = {
  disabled: "ИИ на сервере не настроен.",
  limit: "Дневной лимит запросов к ИИ исчерпан.",
  cooldown: "Подождите пару секунд перед новым запросом.",
  timeout: "ИИ не ответил вовремя.",
  provider: "Сервис ИИ сейчас недоступен.",
  bad_json: "ИИ ответил непонятно."
};

/**
 * ИИ-задача task с ответом JSON по schema. opts = { system, user, schema, maxTokens, cacheKey, timeoutMs, owner,
 * temperature }. Возвращает { data, provider, ms, cached }. Бросает AiError с кодом disabled | limit | cooldown |
 * timeout | provider | bad_json (retryAfterMs у limit и cooldown).
 */
async function json(task, opts = {}) {
  task = String(task || "default");
  const tc = counter("tasks", task);
  const key = opts.cacheKey != null && opts.cacheKey !== "" ? `${task}\u0000${opts.cacheKey}` : null;
  if (key) {
    const hit = cacheGet(key);
    if (hit) {
      cacheStats.hits++;
      tc.cached++;
      return { data: hit.data, provider: hit.provider, ms: 0, cached: true };
    }
    if (inflight.has(key)) {
      const r = await inflight.get(key);
      return { ...r, cached: true };
    }
    cacheStats.misses++;
  }
  const list = providerList().filter(({ p }) => !p.enabled || p.enabled());
  if (!list.length) throw new AiError("disabled", ERROR_TEXT.disabled);

  const t = now();
  const lim = limitsFor(task);
  const owner = OWNER_RE.test(String(opts.owner || "")) ? String(opts.owner) : null;
  const cdKey = owner ? `${lim.group}|${owner}` : null;
  if (cdKey && lim.cooldownMs > 0) {
    for (const [k, at] of cooldowns) if (at + lim.cooldownMs <= t && k.startsWith(lim.group + "|")) cooldowns.delete(k);
    const at = cooldowns.get(cdKey);
    if (at && at + lim.cooldownMs > t) throw new AiError("cooldown", ERROR_TEXT.cooldown, { retryAfterMs: at + lim.cooldownMs - t });
  }
  rollDay(t);
  if (lim.dailyMax > 0 && (day.used[lim.group] || 0) >= lim.dailyMax) {
    const tomorrow = Date.parse(day.d + "T00:00:00Z") + 24 * 3600 * 1000;
    throw new AiError("limit", ERROR_TEXT.limit, { retryAfterMs: Math.max(1000, tomorrow - t) });
  }
  if (cdKey && lim.cooldownMs > 0) cooldowns.set(cdKey, t);
  day.used[lim.group] = (day.used[lim.group] || 0) + 1;
  const dayKey = day.d;
  tc.calls++;

  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : TIMEOUT_MS;
  const job = (async () => {
    const errors = [];
    for (const { name, p } of list) {
      try {
        const r = await callOne(name, p, task, opts, timeoutMs);
        addTokens(tc, r.usage);
        sample(tc, now() - t);
        tc.ok++;
        if (key) cachePut(key, r.data, name);
        return { data: r.data, provider: name, ms: now() - t };
      } catch (err) {
        if (err.usage) addTokens(tc, err.usage);
        errors.push(err);
        if (!FALLBACK.has(err.code)) break;
      }
    }
    sample(tc, now() - t);
    // все попытки — перегрузка, таймаут или сеть: не списываем и кулдаун не держим
    if (errors.every(e => OVERLOAD.has(e.code))) {
      if (day.d === dayKey) day.used[lim.group] = Math.max(0, (day.used[lim.group] || 0) - 1);
      if (cdKey) cooldowns.delete(cdKey);
    }
    const last = errors[errors.length - 1];
    const code = last?.code === "timeout" && errors.every(e => e.code === "timeout") ? "timeout"
      : last?.code === "bad_json" ? "bad_json"
      : last?.code === "disabled" ? "disabled"
      : "provider";
    tc.errors[code] = (tc.errors[code] || 0) + 1;
    throw new AiError(code, ERROR_TEXT[code], { attempts: errors.map(e => ({ provider: e.provider, code: e.code, status: e.status })) });
  })();
  if (key) inflight.set(key, job);
  try {
    const r = await job;
    return { ...r, cached: false };
  } finally {
    if (key && inflight.get(key) === job) inflight.delete(key);
  }
}

function enabled() {
  return providerList().some(({ p }) => !p.enabled || p.enabled());
}

function stats() {
  rollDay(now());
  const view = c => ({
    calls: c.calls, ok: c.ok, cached: c.cached, errors: { ...c.errors },
    p50: pct(c.ms, 50), p95: pct(c.ms, 95), tokens: { ...c.tokens }
  });
  const out = { enabled: enabled(), order: providerList().map(x => x.name), providers: {}, tasks: {} };
  for (const { name } of providerList()) out.providers[name] = view(counter("providers", name));
  for (const [name, c] of Object.entries(counters.providers)) if (!out.providers[name]) out.providers[name] = view(c);
  for (const [name, c] of Object.entries(counters.tasks)) {
    const lim = limitsFor(name);
    out.tasks[name] = { ...view(c), day: { used: day.used[lim.group] || 0, max: lim.dailyMax } };
  }
  out.cache = { size: loadCache().size, hits: cacheStats.hits, misses: cacheStats.misses };
  out.day = { d: day.d, used: Object.values(day.used).reduce((a, b) => a + b, 0), max: ORDER_DAILY_MAX };
  return out;
}

/** Для тестов: подменить поставщиков ({ name: { call, enabled? } } в нужном порядке) и часы. */
function _setProviders(map) {
  providers = map ? { ...map } : null;
}
function _setNow(fn) {
  now = fn || (() => Date.now());
}
function _reset({ dropCache = true } = {}) {
  cooldowns = new Map();
  day = { d: "", used: {} };
  if (dropCache) cache = new Map();
  inflight.clear();
  cacheStats = { hits: 0, misses: 0 };
  counters = { providers: {}, tasks: {} };
}
/** Для тестов: забыть кэш в памяти, чтобы следующий вызов прочитал файл заново. */
function _reloadCache() {
  saveCache.flush();
  cache = null;
}

module.exports = {
  AiError,
  json,
  stats,
  enabled,
  validate,
  limitsFor,
  CACHE_FILE,
  _setProviders,
  _setNow,
  _reset,
  _reloadCache,
  _flush: () => saveCache.flush()
};

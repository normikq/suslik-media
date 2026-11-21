"use strict";

const config = require("../../config");

// ---- Поставщик ИИ: Google Gemini (generateContent) ------------------------------------------------------------
// Вызов как в aidiscovery.js: ключ в заголовке x-goog-api-key, ответ — JSON по responseSchema, низкая температура.
// Схема задачи приходит в виде JSON Schema (type: "object", ["integer", "null"] …) и переводится в формат Gemini
// (type: "OBJECT", nullable). Ошибки — ProviderError с кодом, по которому ai.js решает, звать ли запасного:
//   timeout, network, rate (429), server (5xx), refused (модель отказалась, пустой ответ), http (прочие 4xx), disabled.
// http подменяется в тестах (_setHttp): (url, init) => Promise<{ status, ok, json() }>.
const API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const MODEL = process.env.AI_GEMINI_MODEL || config.AI_TITLE_MODEL;
const REFUSE_REASONS = new Set(["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "LANGUAGE", "OTHER"]);

class ProviderError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

let http = (url, init) => globalThis.fetch(url, init);

function enabled() {
  return Boolean(config.GEMINI_API_KEY);
}

/** JSON Schema (наш простой поднабор) -> responseSchema Gemini. */
function toGeminiSchema(s) {
  if (!s || typeof s !== "object") return s;
  const out = {};
  let type = s.type;
  if (Array.isArray(type)) {
    const real = type.filter(t => t !== "null");
    if (real.length !== type.length) out.nullable = true;
    type = real[0];
  }
  if (typeof type === "string") out.type = type.toUpperCase();
  if (Array.isArray(s.enum)) out.enum = s.enum.filter(v => v !== null).map(String);
  if (s.description) out.description = String(s.description);
  if (s.items) out.items = toGeminiSchema(s.items);
  if (s.properties) {
    out.properties = {};
    for (const [k, v] of Object.entries(s.properties)) out.properties[k] = toGeminiSchema(v);
  }
  if (Array.isArray(s.required)) out.required = s.required.slice();
  return out;
}

/**
 * Один вызов модели: { system, user, schema, maxTokens, temperature, signal } ->
 * { text, usage: { in, out }, model }. text — сырой ответ (JSON разбирает ai.js).
 */
async function call({ system, user, schema, maxTokens, temperature = 0.2, signal }) {
  if (!enabled()) throw new ProviderError("disabled", "GEMINI_API_KEY не задан");
  const url = `${API_BASE}/models/${encodeURIComponent(MODEL)}:generateContent`;
  const generationConfig = { temperature, responseMimeType: "application/json" };
  if (schema) generationConfig.responseSchema = toGeminiSchema(schema);
  if (maxTokens) generationConfig.maxOutputTokens = maxTokens;
  const body = { contents: [{ role: "user", parts: [{ text: String(user ?? "") }] }], generationConfig };
  if (system) body.systemInstruction = { parts: [{ text: String(system) }] };
  let res;
  try {
    res = await http(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal
    });
  } catch (err) {
    const timeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new ProviderError(timeout ? "timeout" : "network", timeout ? "Gemini не ответил вовремя" : "Сеть до Gemini недоступна", { cause: err?.name || "network" });
  }
  if (res.status === 429) throw new ProviderError("rate", "Gemini: слишком много запросов", { status: 429 });
  if (res.status >= 500) throw new ProviderError("server", "Gemini: ошибка сервера", { status: res.status });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new ProviderError("http", "Gemini вернул ошибку", { status: res.status });
  const u = data?.usageMetadata || {};
  const usage = { in: Number(u.promptTokenCount) || 0, out: Number(u.candidatesTokenCount) || 0 };
  if (data?.promptFeedback?.blockReason) throw new ProviderError("refused", "Gemini отказался отвечать", { reason: data.promptFeedback.blockReason, usage });
  const cand = data?.candidates?.[0];
  const text = cand?.content?.parts?.map(p => p.text || "").join("") || "";
  if (!text) {
    const reason = cand?.finishReason || "EMPTY";
    throw new ProviderError("refused", "Gemini вернул пустой ответ", { reason, usage });
  }
  if (REFUSE_REASONS.has(cand?.finishReason)) throw new ProviderError("refused", "Gemini отказался отвечать", { reason: cand.finishReason, usage });
  return { text, usage, model: MODEL };
}

module.exports = {
  name: "gemini",
  model: MODEL,
  enabled,
  call,
  toGeminiSchema,
  ProviderError,
  _setHttp(fn) { http = fn || ((url, init) => globalThis.fetch(url, init)); }
};

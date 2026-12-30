"use strict";

const { createHash } = require("node:crypto");
const config = require("../config");
const { counters } = require("./stats");
const { readCandidate } = require("./gemini-response");

const schema = {
  type: "OBJECT",
  properties: { title: { type: "STRING" }, caption: { type: "STRING" } },
  required: ["title", "caption"]
};
const cache = new Map();
let quotaDay = "";
let calls = 0;

const moods = {
  "Ночной зритель": "Ночной",
  "Утренний": "Утренний",
  "Дневной": "Дневной",
  "Вечерний": "Вечерний"
};
const genreNouns = {
  фантастика: "путешественник", приключения: "исследователь", детектив: "сыщик",
  комедия: "комедиант", драма: "рассказчик", триллер: "следопыт", ужасы: "охотник"
};

function fallback(profile) {
  counters.gemini_fallback_count++;
  const mood = moods[profile.badge] || "Кино";
  const noun = genreNouns[profile.genres[0]] || "зритель";
  const group = profile.together >= 3;
  return {
    title: `${mood} ${noun}`,
    caption: group ? "Любимые истории особенно хороши, когда есть с кем их обсудить."
      : "У тебя свой ритм просмотра и свой маршрут по любимым историям."
  };
}

async function generate(profile, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (day !== quotaDay) {
    quotaDay = day;
    calls = 0;
  }
  if (!config.GEMINI_API_KEY || calls >= config.AI_RECAP_DAILY_MAX) return { value: fallback(profile), validFor: 3600_000 };
  calls++;
  try {
    const model = encodeURIComponent(config.AI_DISCOVERY_MODEL);
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.GEMINI_API_KEY },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: "Ты составляешь киноархетип зрителя по статистике. Ответь по-русски. Название — до 28 символов, подпись — до 140. Без разметки, ссылок и упоминаний людей." }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(profile) }] }],
        generationConfig: { responseMimeType: "application/json", responseSchema: schema }
      })
    });
    if (!response.ok) throw new Error("Gemini status " + response.status);
    const body = await response.json();
    const { text: raw, reason } = readCandidate(body);
    if (reason) {
      console.warn("[recap-archetype] Gemini не завершил ответ:", reason);
      return { value: fallback(profile), validFor: 3600_000 };
    }
    const value = JSON.parse(raw);
    const valid = (text, max) => typeof text === "string" && text.trim() && [...text.trim()].length <= max && !/[\r\n]/.test(text);
    if (!valid(value.title, 28) || !valid(value.caption, 140)) throw new Error("Gemini schema");
    return { value: { title: value.title.trim(), caption: value.caption.trim() }, validFor: 30 * 86_400_000 };
  } catch {
    return { value: fallback(profile), validFor: 3600_000 };
  }
}

async function archetype(recap, now = Date.now()) {
  const profile = {
    hours: Math.round(recap.totalHours),
    genres: recap.genres.slice(0, 3).map(g => g.key),
    badge: recap.dayBadge,
    top: recap.topTitles.map(t => t.tid),
    together: recap.totalHours ? Math.round(10 * recap.displayTogetherHours / recap.totalHours) : 0
  };
  const key = createHash("sha256").update(JSON.stringify(profile)).digest("hex");
  let hit = cache.get(key);
  if (!hit || hit.expires <= now) {
    hit = { expires: Infinity, result: null };
    hit.result = generate(profile, now).then(({ value, validFor }) => {
      hit.expires = now + validFor;
      return value;
    });
    cache.set(key, hit);
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
  }
  return hit.result;
}

module.exports = { archetype };

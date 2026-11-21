"use strict";

// ВРЕМЕННАЯ ЗАГЛУШКА (сессия W-ai): настоящий order-parse.js пишет W-osearch. При слиянии этот файл выбросить
// и взять их версию — интерфейс тот же (parseQuery, normTitle).

function normTitle(s) {
  return String(s ?? "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
}

function parseQuery(text) {
  const t = String(text ?? "").trim();
  const m = /\b(19|20)\d{2}\b/.exec(t);
  return {
    kind: "unknown",
    titles: [t],
    year: m ? Number(m[0]) : null,
    season: null,
    episodes: null,
    audio: [],
    edition: null,
    hints: null,
    confidence: 0.3
  };
}

module.exports = { parseQuery, normTitle };

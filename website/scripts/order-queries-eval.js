#!/usr/bin/env node
"use strict";

// Ручной прогон набора test/fixtures/order-queries.json через order-ai на настоящем Gemini (docs/AI-ORDER.md §11).
// Запуск: cd website && GEMINI_API_KEY=… node scripts/order-queries-eval.js [--only=номер] [--verbose]
// Кэш ИИ — во временной папке (DATA_DIR), чтобы мерить модель, а не прошлые ответы. Кулдаун выключен.
const os = require("os");
const fs = require("fs");
const path = require("path");

if (!process.env.GEMINI_API_KEY) {
  try { require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true }); } catch {}
}
if (!process.env.GEMINI_API_KEY) {
  console.error("Нужен GEMINI_API_KEY (в окружении или website/.env).");
  process.exit(2);
}
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-order-eval-"));
process.env.AI_ORDER_COOLDOWN_SEC = "0";
process.env.AI_ORDER_DAILY_MAX = "0";

const orderAi = require("../src/services/order-ai");
const ai = require("../src/services/ai");

const args = process.argv.slice(2);
const verbose = args.includes("--verbose");
const only = (args.find(a => a.startsWith("--only=")) || "").slice(7);

const norm = s => String(s ?? "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Каждое поле expect проверяется отдельно; поле, которого нет в expect, не считается
const CHECKS = {
  kind: (got, exp) => got.kind === exp,
  // хотя бы одно из ожидаемых названий совпало с одним из выданных (после нормализации)
  titles: (got, exp) => exp.some(t => (got.titles || []).some(g => norm(g) === norm(t))),
  year: (got, exp) => got.year === exp,
  season: (got, exp) => got.season === exp,
  episodes: (got, exp) => same(got.episodes, exp),
  // каждое ожидаемое пожелание по озвучке нашлось (подстрокой, без регистра)
  audio: (got, exp) => exp.every(a => (got.audio || []).some(g => norm(g).includes(norm(a)))) && (exp.length > 0 || !(got.audio || []).length),
  edition: (got, exp) => (exp === null ? got.edition === null : norm(got.edition || "").includes(norm(exp)))
};

async function main() {
  const set = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "test", "fixtures", "order-queries.json"), "utf8"));
  const field = {};
  let full = 0;
  let viaRules = 0;
  const times = [];
  for (let i = 0; i < set.length; i++) {
    if (only && String(i + 1) !== only) continue;
    const { query, lang = "ru", expect } = set[i];
    const t0 = Date.now();
    const r = await orderAi.parseQuery(query, { lang });
    times.push(Date.now() - t0);
    if (r.via !== "ai") viaRules++;
    const fails = [];
    for (const [k, exp] of Object.entries(expect)) {
      if (!CHECKS[k]) continue;
      const ok = CHECKS[k](r.parsed, exp);
      field[k] = field[k] || { ok: 0, all: 0 };
      field[k].all++;
      if (ok) field[k].ok++;
      else fails.push(`${k}: ждали ${JSON.stringify(exp)}, получили ${JSON.stringify(r.parsed[k])}`);
    }
    if (!fails.length) full++;
    const mark = fails.length ? "✗" : "✓";
    console.log(`${mark} ${String(i + 1).padStart(2)} [${r.via}${r.error ? ":" + r.error : ""}, ${times[times.length - 1]} мс] ${query}`);
    for (const f of fails) console.log("     " + f);
    if (verbose) console.log("     " + JSON.stringify(r.parsed));
  }
  const n = times.length;
  times.sort((a, b) => a - b);
  console.log("\nТочность по полям:");
  for (const [k, v] of Object.entries(field)) console.log(`  ${k.padEnd(9)} ${v.ok}/${v.all} (${Math.round((100 * v.ok) / v.all)}%)`);
  console.log(`Запросов целиком верно: ${full}/${n} (${n ? Math.round((100 * full) / n) : 0}%)`);
  console.log(`Без ИИ (via: rules): ${viaRules}`);
  if (n) console.log(`Задержка: p50 ${times[Math.floor(n * 0.5)]} мс, p95 ${times[Math.min(n - 1, Math.ceil(n * 0.95) - 1)]} мс`);
  const st = ai.stats();
  console.log("Токены:", JSON.stringify(st.providers));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

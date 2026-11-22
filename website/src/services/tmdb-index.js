"use strict";

// Индекс «фильм TMDB → раздачи медиатеки» (docs/AI-ORDER.md §2.4): DATA_DIR/tmdb-index.json
// { "movie:45958": ["12345", …], "tv:95396": [...] }. Нужен заказу, чтобы найти уже готовое по фильму: aititle держит
// canonical_id без номера TMDB, а posters помнит найденное только в памяти.
// Пополняется: при выполнении заказа (раздача заказа знает свой фильм), при открытии страницы фильма
// (tmdb-details.detailsFor находит тот же фильм, что постер) и фоновым проходом по медиатеке раз в сутки
// (не больше BACKGROUND_MAX раздач за проход: каждая — 1–3 запроса TMDB, итого ≤ 50). Раздача удалена — запись удаляется.

const fs = require("fs");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");

const FILE = config.TMDB_INDEX_FILE;
const TYPES = new Set(["movie", "tv"]);
const AD_ID = /^\d{1,20}$/;
const BACKGROUND_MAX = 16;
const DAY_MS = 24 * 3600 * 1000;

const MISS_MS = 7 * DAY_MS;
// раздачи, которые фоновый проход не сопоставил: неделю не пробуются, иначе каждый день занимают все места прохода
const missed = new Map(); // adId → ms
const index = new Map(); // "movie:45958" → Set<adId>
const byAd = new Map(); // adId → Set<key>

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
    for (const [key, ids] of Object.entries(raw || {})) {
      const k = parseKey(key);
      if (!k || !Array.isArray(ids)) continue;
      for (const id of ids) put(k.type, k.id, id, false);
    }
  } catch {
    /* файла ещё нет */
  }
}
const persist = makeJsonWriter(FILE, () => Object.fromEntries([...index].map(([k, s]) => [k, [...s]])), 2000);

function keyOf(type, id) {
  const n = Number(id);
  if (!TYPES.has(type) || !Number.isSafeInteger(n) || n <= 0) return null;
  return `${type}:${n}`;
}

function parseKey(key) {
  const m = /^(movie|tv):(\d{1,12})$/.exec(String(key || ""));
  return m ? { type: m[1], id: Number(m[2]) } : null;
}

function put(type, tmdbId, adId, save = true) {
  const key = keyOf(type, tmdbId);
  const ad = String(adId ?? "");
  if (!key || !AD_ID.test(ad)) return false;
  const prev = byAd.get(ad);
  if (prev && prev.size === 1 && prev.has(key)) return false;
  // одна раздача — один фильм: прежняя запись раздачи (ИИ поправил название) убирается
  for (const old of prev || []) {
    if (old === key) continue;
    const set = index.get(old);
    if (set) {
      set.delete(ad);
      if (!set.size) index.delete(old);
    }
  }
  let set = index.get(key);
  if (!set) index.set(key, (set = new Set()));
  set.add(ad);
  byAd.set(ad, new Set([key]));
  if (save) persist();
  return true;
}

/** Раздача ad_id — фильм TMDB {type, id}. → true, если запись новая. */
function add(type, tmdbId, adId) {
  return put(type, tmdbId, adId, true);
}

/** Раздача удалена из AllDebrid. */
function remove(adId) {
  const ad = String(adId ?? "");
  const keys = byAd.get(ad);
  if (!keys) return false;
  for (const key of keys) {
    const set = index.get(key);
    if (!set) continue;
    set.delete(ad);
    if (!set.size) index.delete(key);
  }
  byAd.delete(ad);
  persist();
  return true;
}

/** Раздачи фильма: [adId] (строки). */
function lookup(type, tmdbId) {
  const key = keyOf(type, tmdbId);
  return key && index.has(key) ? [...index.get(key)] : [];
}

/** Фильм раздачи: { type, id } или null. */
function filmOf(adId) {
  const keys = byAd.get(String(adId ?? ""));
  const key = keys && keys.values().next().value;
  return key ? parseKey(key) : null;
}

const has = adId => byAd.has(String(adId ?? ""));

/** Оставить раздачи из списка медиатеки и те, что держит запись каталога (docs/HLS.md §21). → сколько убрано. */
function prune(presentIds) {
  const present = new Set([...presentIds].map(String));
  const cards = config.HLS_ENABLED ? require("./cards") : null;
  let n = 0;
  for (const ad of [...byAd.keys()]) {
    if (!present.has(ad) && !cards?.retains(ad)) {
      remove(ad);
      n++;
    }
  }
  return n;
}

// ---- Фоновый проход ----
let timer = null;
let running = false;

/**
 * Один проход: раздачи медиатеки без записи — tmdb-details.detailsFor (он сам пополняет индекс), не больше max;
 * удалённые из AllDebrid — из индекса. deps: { library: () => Promise<[magnet]>, details: m => Promise } (тесты).
 */
async function backgroundPass(deps = {}, max = BACKGROUND_MAX) {
  if (running) return { skipped: true };
  running = true;
  try {
    const library = deps.library || (async () => {
      const r = await require("./library").getLibrary();
      return r.stale ? null : r.data.magnets;
    });
    const details = deps.details || (m => require("./tmdb-details").detailsFor(m));
    const magnets = await library();
    if (!Array.isArray(magnets)) return { skipped: true };
    const pruned = prune(magnets.map(m => m.id));
    let looked = 0;
    let added = 0;
    for (const m of magnets) {
      if (looked >= max) break;
      if (m.statusCode !== 4 || has(m.id) || !Array.isArray(m.files) || !m.files.length) continue;
      const at = missed.get(String(m.id));
      if (at && Date.now() - at < MISS_MS) continue;
      looked++;
      try {
        const body = await details(m);
        if (body && body.found && add(body.type, body.tmdb_id, m.id)) added++;
        else if (!(body && body.found)) missed.set(String(m.id), Date.now());
      } catch {
        /* сеть: в следующий раз */
      }
    }
    return { pruned, looked, added };
  } finally {
    running = false;
  }
}

/** Раз в сутки (первый проход через 10 мин после запуска). Выключено ORDER_TICKER=false. */
function startBackground(deps) {
  if (timer || !config.ORDER_TICKER) return;
  const run = () => backgroundPass(deps).catch(err => console.warn("[tmdb-index]", err.message));
  const first = setTimeout(() => {
    run();
    timer = setInterval(run, DAY_MS);
    timer.unref?.();
  }, 10 * 60 * 1000);
  first.unref?.();
  timer = first;
}

function stopBackground() {
  if (timer) {
    clearTimeout(timer);
    clearInterval(timer);
  }
  timer = null;
}

load();

module.exports = {
  keyOf,
  add,
  remove,
  lookup,
  filmOf,
  has,
  prune,
  backgroundPass,
  startBackground,
  stopBackground,
  BACKGROUND_MAX,
  _reset() {
    index.clear();
    missed.clear();
    byAd.clear();
  },
  _file: FILE
};

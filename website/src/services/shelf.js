"use strict";

const fs = require("fs");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");
const { deviceId } = require("../middleware/auth");
const { readCookie } = require("../utils/helpers");
const { ownedBy } = require("./downloads");

// ---- «Мои фильмы» — личная библиотека ------------------------------------------------------------
// Раздачи в AllDebrid общие (один аккаунт), у каждого владельца — свой список: что он добавил сам и что взял из общей
// библиотеки. Убрать из списка — только у себя: в AllDebrid и в общей библиотеке раздача остаётся.
// Владелец — как у избранного: пользователь Discord (u_<id>) или устройство (cookie "sdev") при входе по общему паролю.
// shelf.json хранит ключи фильмов и id отдельных раздач. Пустой список значит «уже заведён» (см. ensure).
const OWNER_RE = /^(?:[a-f0-9]{32}|u_\d{1,25})$/;
const MAGNET_RE = /^\d{1,20}$/;
const MOVIE_RE = /^(?:movie:(?:\d{4})?:[\p{L}\p{N} ]{1,250}|tmdb:movie:\d+)$/u;
const MAX_ITEMS = 5000;
const shelves = new Map(); // owner -> Set(movie key or magnet id)
try {
  for (const [owner, ids] of Object.entries(JSON.parse(fs.readFileSync(config.SHELF_FILE, "utf8")))) {
    if (OWNER_RE.test(owner) && Array.isArray(ids)) {
      shelves.set(owner, new Set(ids.map(String).filter(id => MAGNET_RE.test(id) || MOVIE_RE.test(id)).slice(0, MAX_ITEMS)));
    }
  }
} catch {}

const persist = makeJsonWriter(
  config.SHELF_FILE,
  () => Object.fromEntries([...shelves].map(([o, set]) => [o, [...set]])),
  1000
);

// Первое обращение: в список попадает то, что владелец уже добавил (owners.json) и отметил избранным —
// до «Моих фильмов» избранное и было личным списком. Дальше список ведётся сам.
function ensure(owner) {
  let set = shelves.get(owner);
  if (set) return set;
  set = new Set();
  for (const id of ownedBy(owner)) set.add(id);
  for (const id of require("./favorites").favoriteIds(owner)) set.add(id);
  shelves.set(owner, set);
  persist();
  return set;
}

function ownerOf(req) {
  const id = deviceId(req, null);
  // Без cookie устройства deviceId выдумывает новый id на каждый запрос: такому списка нет (и пустой не заводится)
  if (!id.startsWith("u_") && readCookie(req, "sdev") !== id) return null;
  return OWNER_RE.test(id) ? id : null;
}

function movieGroups(magnets) {
  const aiTitle = require("./aititle");
  const { movieTitleKeys } = require("./custom-audio");
  const stats = require("./stats");
  const byKey = new Map();
  const byId = new Map();
  for (const m of magnets) {
    if (Number(m.statusCode) !== 4) continue;
    const suggested = m.aiTitle || aiTitle.resultFor(m.id);
    const keys = movieTitleKeys(m, suggested?.status === "accepted" ? suggested : null).filter(key => MOVIE_RE.test(key));
    if (!keys.length) continue;
    const tid = stats.resolveTid("magnet:" + m.id);
    if (tid.startsWith("tmdb:movie:")) keys.push(tid);
    const group = { keys: new Set(keys), ids: new Set([String(m.id)]) };
    for (const key of keys) {
      const previous = byKey.get(key);
      if (!previous || previous === group) continue;
      for (const id of previous.ids) group.ids.add(id);
      for (const alias of previous.keys) group.keys.add(alias);
    }
    for (const id of group.ids) byId.set(id, group);
    for (const key of group.keys) byKey.set(key, group);
  }
  return byId;
}

/** Видимые id раздач, включая остальные версии сохранённых фильмов. */
function shelfOf(req, magnets = []) {
  const owner = ownerOf(req);
  if (!owner) return null;
  const set = ensure(owner);
  const ids = new Set([...set].filter(id => MAGNET_RE.test(id)));
  if (!set.size) return ids;
  const promoted = new Set();
  for (const group of new Set(movieGroups(magnets).values())) {
    const savedMovie = [...group.keys].some(key => set.has(key));
    const savedRelease = [...group.ids].some(id => set.has(id));
    if (savedMovie || savedRelease) {
      for (const id of group.ids) ids.add(id);
    }
    if (savedRelease && !savedMovie) {
      for (const key of group.keys) promoted.add(key);
    }
  }
  if (promoted.size) setEntries(owner, promoted, true);
  return ids;
}

function setEntries(owner, keys, on) {
  if (!OWNER_RE.test(String(owner || ""))) return false;
  const set = ensure(owner);
  for (const key of keys) {
    if (on) set.add(key);
    else set.delete(key);
  }
  while (set.size > MAX_ITEMS) set.delete(set.values().next().value);
  if (shelves.size > 5000) shelves.delete(shelves.keys().next().value);
  persist();
  return on;
}

function setOnShelf(owner, id, on) {
  return setEntries(owner, [String(id)], on);
}

function findOtherShelfOwner(id, owner) {
  const key = String(id);
  for (const [dev, entries] of shelves) {
    if (dev !== owner && entries.has(key)) return dev;
  }
  return null;
}

function setFilmsOnShelf(owner, ids, on, magnets) {
  const groups = movieGroups(magnets);
  const affected = new Set(ids);
  const entries = new Set(ids);
  for (const group of new Set(ids.map(id => groups.get(id)).filter(Boolean))) {
    for (const id of group.ids) affected.add(id);
    for (const key of group.keys) entries.add(key);
    if (!on) for (const id of group.ids) entries.add(id);
  }
  setEntries(owner, entries, on);
  return [...affected];
}

/** Раздача удалена из AllDebrid: её больше нет ни в чьём списке. */
function dropEverywhere(id) {
  const key = String(id);
  let changed = false;
  for (const set of shelves.values()) if (set.delete(key)) changed = true;
  if (changed) persist();
}

// Первый вход через Discord: список этого устройства переходит пользователю
function adoptShelf(fromDev, toUser) {
  if (!OWNER_RE.test(String(fromDev || "")) || !OWNER_RE.test(String(toUser || "")) || fromDev === toUser) return 0;
  const from = shelves.get(fromDev);
  if (!from) return 0;
  const to = ensure(toUser);
  for (const id of from) to.add(id);
  shelves.delete(fromDev);
  persist();
  return from.size;
}

module.exports = {
  shelfOf,
  ownerOf,
  setOnShelf,
  findOtherShelfOwner,
  setFilmsOnShelf,
  dropEverywhere,
  adoptShelf
};

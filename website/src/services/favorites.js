"use strict";

const fs = require("fs");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");
const { deviceId } = require("../middleware/auth");
const { removeChecker, ownerChecker, isLibraryAdmin } = require("./downloads");
const aiTitle = require("./aititle");
const { shelfOf } = require("./shelf");

// ---- Избранное -------------------------------------------------------------------------------
// У каждого владельца своё избранное: отмеченные раздачи показываются в библиотеке первыми.
// Владелец — пользователь Discord (u_<id>) или устройство (cookie "sdev") при входе по общему паролю, см. deviceId.
const OWNER_RE = /^(?:[a-f0-9]{32}|u_\d{1,25})$/;
const favorites = new Map(); // owner -> Set(magnet id)
try {
  for (const [dev, ids] of Object.entries(JSON.parse(fs.readFileSync(config.FAVORITES_FILE, "utf8")))) {
    if (OWNER_RE.test(dev) && Array.isArray(ids)) {
      favorites.set(dev, new Set(ids.map(String).slice(0, 2000)));
    }
  }
} catch {}

const persistFavorites = makeJsonWriter(
  config.FAVORITES_FILE,
  () => Object.fromEntries([...favorites].map(([d, set]) => [d, [...set]])),
  1000
);

function favoritesOf(req) {
  const id = deviceId(req, null); // без нового cookie: у кого его нет, у того и избранного нет
  return OWNER_RE.test(id) ? (favorites.get(id) || null) : null;
}

/** Избранное владельца списком id (для первого заполнения «Моих фильмов»). */
function favoriteIds(owner) {
  return [...(favorites.get(owner) || [])];
}

// Для каждого устройства свои права: кнопка «Отменить/Удалить» показывается только владельцу раздачи.
function withRemovable(data, req) {
  const fav = favoritesOf(req);
  const mine = shelfOf(req);
  const canRemove = removeChecker(req);
  const ai = aiTitle.enabled();
  const added = ai ? ownerChecker(req) : () => false;
  const dev = deviceId(req, null);
  // Запись каталога известна и под id своих раздач (docs/HLS.md §21): отметка на любом из них — её отметка
  const cards = config.HLS_ENABLED ? require("./cards") : null;
  return {
    ...data,
    // Когда этот пользователь снова может спросить ИИ (мс эпохи, 0 — уже можно); постоянное значение не ломает ETag
    aiTitleReadyAt: ai && !isLibraryAdmin(req) ? aiTitle.readyAt(dev) : 0, // админу кулдауна нет
    magnets: (data.magnets || []).map(m => {
      const ids = cards ? cards.idsFor(m.id) : [String(m.id)];
      const suggested = ids.map(id => aiTitle.resultFor(id)).find(Boolean);
      return {
        ...m,
        canRemove: canRemove(m.id, m.statusCode),
        favorite: Boolean(fav && ids.some(id => fav.has(id))),
        mine: Boolean(mine && ids.some(id => mine.has(id))), // в «Моих фильмах» (services/shelf.js)
        // «Определить через ИИ» (services/aititle.js): предложение и его статус. canAiTitle — этот пользователь добавил
        // готовую раздачу (или админ): ему кнопка, пока aiTitle нет, и «Принять/Отклонить», когда он есть
        ...(suggested ? { aiTitle: suggested } : {}),
        canAiTitle: Boolean(ai && Number(m.statusCode) === 4 && ids.some(added))
      };
    })
  };
}

function setFavorite(dev, id, on) {
  let set = favorites.get(dev);
  if (!set) {
    set = new Set();
    favorites.set(dev, set);
  }
  if (on) {
    set.add(id);
    if (set.size > 2000) set.delete(set.values().next().value);
  } else {
    set.delete(id);
  }
  if (!set.size) favorites.delete(dev);
  if (favorites.size > 5000) favorites.delete(favorites.keys().next().value);
  persistFavorites();
  return on;
}

// Первый вход через Discord: избранное этого устройства переходит пользователю
function adoptFavorites(fromDev, toUser) {
  const from = favorites.get(fromDev);
  if (!from || fromDev === toUser) return 0;
  const to = favorites.get(toUser) || new Set();
  for (const id of from) to.add(id);
  favorites.set(toUser, to);
  favorites.delete(fromDev);
  persistFavorites();
  return from.size;
}

module.exports = {
  favoritesOf,
  favoriteIds,
  withRemovable,
  setFavorite,
  adoptFavorites
};

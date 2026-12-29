"use strict";

const fs = require("fs");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");
const { clientIp } = require("../utils/helpers");
const { deviceId } = require("../middleware/auth");
const stats = require("./stats");

// Limit each client IP (or Discord user) to two unfinished magnet/torrent submissions.
// This is process-local; use a shared store if running multiple Node workers/instances.
const MAX_ACTIVE_DOWNLOADS_PER_IP = 2;
const activeDownloadsByIp = new Map(); // ip -> { ids: Set<string>, pending: number }
const slotKeysByDownloadId = new Map(); // magnet id -> Set of IPs or Discord user IDs

// ---- Владелец раздачи ------------------------------------------------------------------------
// Кто добавил magnet/torrent в библиотеку, тот один и может его удалить/отменить. Устройство определяется
// долгоживущим cookie "sdev" (случайный токен; IP меняется при переходе Wi-Fi <-> мобильная сеть, поэтому
// на него нельзя опираться). Записи без владельца (добавлены раньше или напрямую в AllDebrid) удалять может любой.
// Отключить проверку: OWNER_LOCK=false.
const magnetOwners = new Map(); // magnet id -> { dev, ip, at, submittedName? }
try {
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(config.OWNERS_FILE, "utf8")))) {
    if (v && typeof v.dev === "string") magnetOwners.set(k, v);
  }
} catch {}

const persistOwners = makeJsonWriter(config.OWNERS_FILE, () => Object.fromEntries(magnetOwners), 1000);

let libraryChangedHook = () => {};

function setLibraryChangedHook(fn) {
  if (typeof fn === "function") libraryChangedHook = fn;
}

function recordOwner(id, dev, ip, submittedName) {
  if (id === undefined || id === null) return;
  const key = String(id);
  const name = typeof submittedName === "string" ? submittedName.trim().slice(0, 400) : "";
  // Уже известная раздача (AllDebrid вернул тот же id на повторное добавление): владелец остаётся прежним
  const owner = magnetOwners.get(key);
  if (owner) {
    if (owner.dev === dev && !owner.submittedName && name) {
      owner.submittedName = name;
      persistOwners();
    }
    return;
  }
  magnetOwners.set(key, { dev, ip, at: Date.now(), ...(name && { submittedName: name }) });
  stats.onAction(dev, "add_magnet", "magnet:" + id);
  if (magnetOwners.size > 5000) {
    for (const k of [...magnetOwners.keys()].slice(0, magnetOwners.size - 5000)) {
      magnetOwners.delete(k);
    }
  }
  persistOwners();
}

function isLibraryAdmin(req) {
  // Админ Discord. Не «shared» (общий пароль — это все сразу; роль у него и так "user", проверка id — страховка)
  return Boolean(req.user && req.user.role === "admin" && req.user.id !== "shared");
}

// Кто может убрать раздачу из AllDebrid (у всех): готовую — только админ (остальное чистит автоочистка,
// services/cleanup.js); незаконченную или сломанную загрузку (statusCode не 4) — ещё и тот, кто её добавил
// (без записи о владельце — любой). Неизвестное состояние считается готовой раздачей.
// Проверка для всех раздач одного запроса: cookie устройства читается один раз, а не для каждой раздачи медиатеки.
function removeChecker(req) {
  if (!config.OWNER_LOCK || isLibraryAdmin(req)) return () => true;
  const dev = deviceId(req, null); // только cookie устройства, IP не учитывается
  return (id, statusCode) => {
    const code = Number(statusCode);
    if (statusCode === undefined || statusCode === null || !Number.isFinite(code) || code === 4) return false;
    const o = magnetOwners.get(String(id));
    return !o || o.dev === dev;
  };
}

function canRemove(id, req, statusCode) {
  return removeChecker(req)(id, statusCode);
}

// Раздачу добавил именно это устройство/пользователь (запись об авторе есть и совпадает). Без записи — нет.
function isOwner(id, req) {
  const o = magnetOwners.get(String(id));
  return Boolean(o && o.dev === deviceId(req, null));
}

function hasOwner(id) {
  return magnetOwners.has(String(id));
}

// То же для всех раздач одного запроса (cookie читается один раз): добавил сам или админ библиотеки
function ownerChecker(req) {
  if (isLibraryAdmin(req)) return () => true;
  const dev = deviceId(req, null);
  return id => {
    const o = magnetOwners.get(String(id));
    return Boolean(o && o.dev === dev);
  };
}

function deleteOwner(id) {
  if (magnetOwners.delete(String(id))) {
    persistOwners();
    return true;
  }
  return false;
}

/** Раздачи, добавленные этим владельцем (для первого заполнения «Моих фильмов»). */
function ownedBy(owner) {
  const out = [];
  for (const [id, o] of magnetOwners) if (o.dev === owner) out.push(id);
  return out;
}

function handOffDownload(id, req) {
  const owner = magnetOwners.get(String(id));
  if (!owner || owner.dev !== deviceId(req, null)) return false;
  const { findOtherShelfOwner, setOnShelf } = require("./shelf");
  const successor = findOtherShelfOwner(id, owner.dev);
  if (!successor) return false;

  setOnShelf(owner.dev, id, false);
  owner.dev = successor;
  persistOwners();
  // The new owner inherits an existing job without submitting a new one.
  releaseTrackedDownload(id);
  return true;
}

function submittedDownloadName(id) {
  const name = magnetOwners.get(String(id))?.submittedName;
  return typeof name === "string" ? name : undefined;
}

// Первый вход через Discord: раздачи, добавленные с этого устройства, переходят пользователю
function adoptOwners(fromDev, toUser) {
  if (!fromDev || fromDev === toUser) return 0;
  let n = 0;
  for (const o of magnetOwners.values()) {
    if (o.dev === fromDev) { o.dev = toUser; n++; }
  }
  if (n) persistOwners();
  return n;
}

function ipDownloadState(ip) {
  if (!activeDownloadsByIp.has(ip)) activeDownloadsByIp.set(ip, { ids: new Set(), pending: 0 });
  return activeDownloadsByIp.get(ip);
}

function cleanupIpState(ip, state) {
  if (state && state.ids.size === 0 && state.pending === 0) activeDownloadsByIp.delete(ip);
}

function releaseTrackedDownload(id) {
  const key = String(id);
  const slotKeys = slotKeysByDownloadId.get(key);
  if (!slotKeys) return;
  slotKeysByDownloadId.delete(key);
  for (const slotKey of slotKeys) {
    const state = activeDownloadsByIp.get(slotKey);
    if (!state) continue;
    state.ids.delete(key);
    cleanupIpState(slotKey, state);
  }
}

function reserveDownloadSlot(req, res) {
  const ip = clientIp(req);
  const dev = deviceId(req, res);
  // Вошедший через Discord считается сам по себе (семья за одним роутером, мобильный NAT); общий пароль — по IP
  const slotKey = /^u_\d+$/.test(dev) ? dev : ip;
  const state = ipDownloadState(slotKey);
  if (state.ids.size + state.pending >= MAX_ACTIVE_DOWNLOADS_PER_IP) {
    res.status(429).json({ error: "У вас уже выполняются две загрузки. Дождитесь завершения одной из них или отмените её." });
    return null;
  }
  state.pending += 1;
  let completed = false;
  return {
    dev,
    attach(id, ready, { restarting = false, submittedName } = {}) {
      if (completed) return;
      completed = true;
      state.pending = Math.max(0, state.pending - 1);
      const key = id !== undefined && id !== null ? String(id) : null;
      const existingOwner = key !== null ? magnetOwners.get(key) : null;
      const existingSlots = key !== null ? slotKeysByDownloadId.get(key) : null;
      const ownedByOther = Boolean(
        !restarting && (
          (existingOwner && existingOwner.dev !== dev) ||
          (existingSlots && [...existingSlots].some(k => k !== slotKey))
        )
      );
      if (!restarting) {
        recordOwner(id, dev, ip, submittedName);
        // require внутри: shelf сам зависит от этого модуля.
        if (key !== null) require("./shelf").setOnShelf(dev, id, true);
      }
      libraryChangedHook(); // a library answer already on its way does not know this torrent: it must not free the slot
      if (!ready && key !== null && !ownedByOther) {
        state.ids.add(key);
        if (!slotKeysByDownloadId.has(key)) slotKeysByDownloadId.set(key, new Set());
        slotKeysByDownloadId.get(key).add(slotKey);
      }
      cleanupIpState(slotKey, state);
    },
    release() {
      if (completed) return;
      completed = true;
      state.pending = Math.max(0, state.pending - 1);
      cleanupIpState(slotKey, state);
    }
  };
}

function cleanupFinishedDownloads(states) {
  for (const id of [...slotKeysByDownloadId.keys()]) {
    if (!states.has(id) || states.get(id) >= 4) releaseTrackedDownload(id);
  }
}

module.exports = {
  MAX_ACTIVE_DOWNLOADS_PER_IP,
  canRemove,
  isOwner,
  hasOwner,
  ownerChecker,
  removeChecker,
  isLibraryAdmin,
  recordOwner,
  deleteOwner,
  handOffDownload,
  adoptOwners,
  ownedBy,
  submittedDownloadName,
  releaseTrackedDownload,
  reserveDownloadSlot,
  cleanupFinishedDownloads,
  setLibraryChangedHook
};

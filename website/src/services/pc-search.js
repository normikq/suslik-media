"use strict";

// RuTracker и Kinozal из Discord Activity через ПК в комнате (docs/DISCORD-ACTIVITY.md, «Поиск раздач»).
// У сервера своего аккаунта трекера может не быть, а у ПК он есть (свои cookie, фоновый браузер). Activity просит
// сервер, сервер шлёт в поток комнаты отдельное событие (rutracker_request или kinozal_request — чтобы старые ПК,
// не знающие поля tracker, не искали на RuTracker вместо Kinozal), ПК ищет у себя и отвечает POST …/rutracker/reply.
// «add» — раздача без magnet: тот же ПК (target — отпечаток его client_id) сам добавляет её в AllDebrid.

const crypto = require("crypto");
const rooms = require("./rooms");

const SEARCH_MS = 35000; // прежние синхронные запросы RuTracker
const ADD_MS = 45000;
const QUEUED_SEARCH_MS = 120000;
const KINOZAL_PREPARE_MS = 180000;
const UPLOAD_REPLY_MS = 120000;
const RESULT_TTL_MS = 120000;
const MAX_PENDING_PER_TRACKER = 4;
const MAX_HITS = 100;
const TRACKER_EVENTS = {
  rutracker: "rutracker_request",
  kinozal: "kinozal_request"
};

const pending = new Map();
const results = new Map();
const kinozalStreams = new WeakMap();

function registerKinozal(member) {
  kinozalStreams.set(member, (kinozalStreams.get(member) || 0) + 1);
  return () => {
    const remaining = kinozalStreams.get(member) - 1;
    if (remaining > 0) kinozalStreams.set(member, remaining);
    else kinozalStreams.delete(member);
  };
}

/** ПК в комнате (client_id приложения Qt и прежнего ПК начинается с «pc»). */
function pcMembers(room) {
  return [...room.members.values()].filter(m => /^pc/i.test(String(m.client_id || "")));
}

function str(v, max) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}
function int(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Ответ ПК — чужие данные: только известные поля, с ограничениями. */
function cleanHit(h) {
  if (!h || typeof h !== "object") return null;
  const title = str(h.title, 400);
  const topicId = /^\d{1,12}$/.test(String(h.topic_id ?? "")) ? String(h.topic_id) : "";
  const magnet = str(h.magnet, 3000);
  const okMagnet = /^magnet:\?xt=urn:btih:[0-9a-z]{32,40}(&|$)/i.test(magnet) ? magnet : "";
  if (!title || (!topicId && !okMagnet)) return null;
  return {
    title,
    size: int(h.size),
    seeders: int(h.seeders),
    leechers: int(h.leechers),
    date: str(h.date, 40),
    kind: ["movie", "series", "anime", "cartoon", "other"].includes(h.kind) ? h.kind : "movie",
    topic_id: topicId || null,
    magnet: okMagnet || null,
    badges: Array.isArray(h.badges) ? h.badges.map(b => str(b, 24)).filter(Boolean).slice(0, 8) : []
  };
}

function finish(id, value) {
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  clearTimeout(p.timer);
  if (p.deferred) {
    const { roomId, userId, tracker } = p;
    const timer = setTimeout(() => results.delete(id), RESULT_TTL_MS);
    timer.unref?.();
    results.set(id, { roomId, userId, tracker, value, timer });
  }
  p.done(value);
  return true;
}

function deadline(id, p, ms, reason = "timeout") {
  clearTimeout(p.timer);
  p.timer = setTimeout(() => finish(id, { ok: false, reason }), ms);
  p.timer.unref?.();
}

function status(room, user, id) {
  const active = pending.get(id);
  const operation = active?.deferred ? active : results.get(id);
  if (!operation || operation.roomId !== room.id || operation.userId !== user.id) return null;
  return { tracker: operation.tracker, value: operation.value || { ok: true, pending: id } };
}

/**
 * Запрос к ПК комнаты. Promise всегда выполняется: { ok, ... } от ПК или { ok:false, reason } —
 * "no_pc" (в комнате нет ПК), "busy" (слишком много запросов), "timeout" (ни один ПК не ответил).
 */
function ask(room, user, kind, data, tracker, deferred) {
  const event = TRACKER_EVENTS[tracker];
  if (!event) return Promise.resolve({ ok: false, reason: "failed" });
  const pcs = pcMembers(room).filter(m =>
    (!data.target || rooms.clientKey(m.client_id) === data.target) &&
    (tracker !== "kinozal" || kinozalStreams.has(m)));
  if (!pcs.length) return Promise.resolve({ ok: false, reason: "no_pc" });
  let inRoom = 0;
  for (const p of pending.values()) if (p.roomId === room.id && p.tracker === tracker) inRoom++;
  if (inRoom >= MAX_PENDING_PER_TRACKER) return Promise.resolve({ ok: false, reason: "busy" });
  const requestId = "rq_" + crypto.randomBytes(8).toString("hex");
  const confirmUpload = tracker === "kinozal" && kind === "add";
  const wait = confirmUpload ? KINOZAL_PREPARE_MS : kind === "add" ? ADD_MS : deferred ? QUEUED_SEARCH_MS : SEARCH_MS;
  return new Promise(resolve => {
    const p = {
      roomId: room.id, kind, tracker, target: data.target || null, userId: user.id,
      deferred, confirmUpload, done: resolve, clients: new Set(pcs.map(m => m.client_id)), errors: new Map()
    };
    pending.set(requestId, p);
    deadline(requestId, p, wait);
    rooms.broadcast(room.id, event, { request_id: requestId, kind, by: user.name, ...data, ...(confirmUpload ? { confirm_upload: true } : {}) });
    if (deferred) resolve({ ok: true, pending: requestId });
  });
}

function search(room, user, query, tracker = "rutracker", deferred = false) {
  return ask(room, user, "search", { query }, tracker, deferred);
}

function add(room, user, { target, topicId, title }, tracker = "rutracker", deferred = false) {
  return ask(room, user, "add", { target, topic_id: topicId, title }, tracker, deferred);
}

/**
 * Ответ ПК: body { client_id, request_id, error?, hits? (search), id?, ready? (add) }.
 * Принимается только от ПК этой комнаты под тем же аккаунтом, что и его client_id; для add — только от нужного ПК.
 */
function reply(roomId, user, body) {
  const p = pending.get(String(body?.request_id || ""));
  if (!p || p.roomId !== roomId) return { ok: false, status: 404, error: "Запрос устарел." };
  const room = rooms.getRoom(roomId);
  const member = room && room.members.get(String(body.client_id || ""));
  if (!member || member.id !== user.id || !p.clients.has(member.client_id)) return { ok: false, status: 403, error: "Вы не в этой комнате." };
  const key = rooms.clientKey(member.client_id);
  if (p.target && p.target !== key) return { ok: false, status: 403, error: "Запрос другому компьютеру." };
  if (body.phase === "upload") {
    if (!p.confirmUpload) return { ok: false, status: 400, error: "Запрос не предусматривает загрузку." };
    p.uploading = true;
    deadline(body.request_id, p, UPLOAD_REPLY_MS, "unknown");
    return { ok: true };
  }
  if (body.phase === "upload_unknown" && p.uploading) {
    finish(body.request_id, { ok: false, reason: "unknown" });
    return { ok: true };
  }
  const error = str(body.error, 300);
  if (p.kind === "search") {
    if (error) {
      // Ошибка одного ПК — ещё не ответ: другой ПК в комнате может найти. Ошиблись все — это и ответ
      p.errors.set(member.client_id, error);
      if (p.errors.size >= p.clients.size) finish(body.request_id, { ok: false, reason: "failed", error: p.errors.values().next().value });
      return { ok: true };
    }
    const hits = (Array.isArray(body.hits) ? body.hits : []).slice(0, MAX_HITS).map(cleanHit).filter(Boolean);
    finish(body.request_id, { ok: true, hits, pc: { key, name: member.name } });
    return { ok: true };
  }
  const id = Number(body.id);
  if (!error && p.confirmUpload && !p.uploading) {
    return { ok: false, status: 409, error: "Загрузка не была подтверждена." };
  }
  if (error || !Number.isSafeInteger(id) || id <= 0) finish(body.request_id, { ok: false, reason: "failed", error: error || "ПК не смог добавить раздачу." });
  else finish(body.request_id, { ok: true, id, ready: body.ready === true });
  return { ok: true };
}

function _reset() {
  for (const id of [...pending.keys()]) finish(id, { ok: false, reason: "timeout" });
  for (const entry of results.values()) clearTimeout(entry.timer);
  results.clear();
}

module.exports = { search, add, status, reply, registerKinozal, cleanHit, pcMembers, _reset };

"use strict";

// Комментарии на странице фильма (watch.html). Ключ — запись каталога (docs/HLS.md §21): комментарии не теряются,
// когда меняется раздача или записи сливаются; без каталога — id раздачи. Писать может только вошедший лично
// (Discord), общий пароль — читать. Удалить — автор или админ.

const fs = require("fs");
const crypto = require("crypto");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");

const MAX_TEXT = 1000;
const MAX_PER_PAGE = 500; // старые сверх этого уходят
const GAP_MS = 10 * 1000; // не чаще раза в 10 с
const HOUR_LIMIT = 30; // и не больше 30 в час
const KEY_RE = /^\d{1,20}$/;

const byKey = new Map(); // ключ записи → [{ id, uid, name, avatar, text, spoiler, at }]
try {
  const raw = JSON.parse(fs.readFileSync(config.COMMENTS_FILE, "utf8"));
  for (const [k, list] of Object.entries(raw || {})) if (Array.isArray(list)) byKey.set(k, list.filter(c => c && c.id && c.text));
} catch {}
const persist = makeJsonWriter(config.COMMENTS_FILE, () => Object.fromEntries(byKey), 1000);
const recent = new Map(); // uid → [время, …] за последний час

class CommentError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Запись каталога для id страницы (свой, прежний или id раздачи); каталога нет — сам id. */
function keyOf(id) {
  const s = String(id ?? "");
  if (!KEY_RE.test(s)) return null;
  if (!config.HLS_ENABLED) return s;
  try {
    return require("./cards").cardKey(s) || s;
  } catch {
    return s;
  }
}

/** Все комментарии записи: и сохранённые под её прежними id (записи слились). */
function listFor(id) {
  const key = keyOf(id);
  if (!key) return [];
  const out = [];
  for (const [k, list] of byKey) if (k === key || keyOf(k) === key) out.push(...list);
  return out.sort((a, b) => b.at - a.at);
}

const canPost = user => Boolean(user && user.id && user.id !== "shared");
const isAdmin = user => Boolean(user && user.role === "admin" && user.id !== "shared");

function publicView(c, user) {
  return {
    id: c.id, name: c.name, avatar: c.avatar || null, text: c.text, spoiler: Boolean(c.spoiler), at: c.at,
    mine: Boolean(user && c.uid === user.id), can_delete: Boolean(user && (c.uid === user.id || isAdmin(user)))
  };
}

function list(id, user) {
  return { comments: listFor(id).map(c => publicView(c, user)), can_post: canPost(user), max: MAX_TEXT };
}

function add(id, { text, spoiler } = {}, user, now = Date.now()) {
  if (!canPost(user)) throw new CommentError(403, "Писать комментарии можно, войдя через Discord.");
  const key = keyOf(id);
  if (!key) throw new CommentError(400, "Некорректная страница.");
  const body = String(text ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!body) throw new CommentError(400, "Пустой комментарий.");
  if (body.length > MAX_TEXT) throw new CommentError(400, `Не больше ${MAX_TEXT} знаков.`);
  const times = (recent.get(user.id) || []).filter(t => now - t < 3600e3);
  if (times.length && now - times[times.length - 1] < GAP_MS) throw new CommentError(429, "Подождите несколько секунд.");
  if (times.length >= HOUR_LIMIT) throw new CommentError(429, "Слишком много комментариев за час.");
  times.push(now);
  recent.set(user.id, times);
  const c = {
    id: crypto.randomBytes(8).toString("hex"), uid: user.id, name: String(user.name || user.username || "Без имени").slice(0, 64),
    // только Discord: его картинки разрешены политикой страницы (precompressed.pageCsp)
    avatar: typeof user.avatar === "string" && /^https:\/\/cdn\.discordapp\.com\//.test(user.avatar) ? user.avatar : null,
    text: body, spoiler: spoiler === true, at: now
  };
  const arr = byKey.get(key) || [];
  arr.push(c);
  if (arr.length > MAX_PER_PAGE) arr.splice(0, arr.length - MAX_PER_PAGE);
  byKey.set(key, arr);
  persist();
  return publicView(c, user);
}

function remove(id, commentId, user) {
  const key = keyOf(id);
  for (const [k, arr] of byKey) {
    if (k !== key && keyOf(k) !== key) continue;
    const i = arr.findIndex(c => c.id === String(commentId));
    if (i < 0) continue;
    if (!(user && (arr[i].uid === user.id || isAdmin(user)))) throw new CommentError(403, "Удалить можно только свой комментарий.");
    arr.splice(i, 1);
    if (!arr.length) byKey.delete(k);
    persist();
    return { ok: true };
  }
  throw new CommentError(404, "Комментария уже нет.");
}

module.exports = { list, add, remove, CommentError, MAX_TEXT, _reset() { byKey.clear(); recent.clear(); } };

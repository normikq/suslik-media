"use strict";

// Комментарии на странице фильма (watch.html). Ключ — запись каталога (docs/HLS.md §21): комментарии не теряются,
// когда меняется раздача или записи сливаются; без каталога — id раздачи. Писать может только вошедший лично
// (Discord), общий пароль — читать. Удалить — автор или админ. Ответы — одна ступень: ветка под комментарием,
// ответ на ответ идёт в ту же ветку с «кому».

const fs = require("fs");
const crypto = require("crypto");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");

const MAX_TEXT = 1000;
const MAX_PER_PAGE = 500; // старые сверх этого уходят
const GAP_MS = 10 * 1000; // не чаще раза в 10 с
const HOUR_LIMIT = 30; // и не больше 30 в час
const KEY_RE = /^\d{1,20}$/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g; // кроме перевода строки и табуляции

// ключ записи → [{ id, uid, name, avatar, text, spoiler, at, parent?, to? }] или { id, at, deleted: true } —
// удалённый комментарий, у которого остались ответы
const byKey = new Map();
try {
  const raw = JSON.parse(fs.readFileSync(config.COMMENTS_FILE, "utf8"));
  for (const [k, list] of Object.entries(raw || {})) {
    if (Array.isArray(list)) byKey.set(k, list.filter(c => c && c.id && (c.text || c.deleted)));
  }
} catch {}
const persist = makeJsonWriter(config.COMMENTS_FILE, () => Object.fromEntries(byKey), 1000);
const recent = new Map(); // uid → [время, …] за последний час (только в памяти)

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
  if (c.deleted) return { id: c.id, deleted: true, at: c.at, name: null, avatar: null, text: "", spoiler: false, to: null, mine: false, can_delete: false };
  return {
    id: c.id, name: c.name, avatar: c.avatar || null, text: c.text, spoiler: Boolean(c.spoiler), at: c.at,
    to: c.to || null, // ответ на ответ: кому («→ Аня»)
    mine: Boolean(user && c.uid === user.id), can_delete: Boolean(user && (c.uid === user.id || isAdmin(user)))
  };
}

/** Ветки: комментарии (новые сверху), под каждым ответы по порядку. */
function list(id, user) {
  const all = listFor(id);
  const replies = new Map();
  for (const c of all) {
    if (!c.parent) continue;
    if (!replies.has(c.parent)) replies.set(c.parent, []);
    replies.get(c.parent).push(c);
  }
  const top = all.filter(c => !c.parent && (!c.deleted || (replies.get(c.id) || []).length));
  return {
    comments: top.map(c => ({
      ...publicView(c, user),
      replies: (replies.get(c.id) || []).sort((x, y) => x.at - y.at).map(r => publicView(r, user))
    })),
    total: all.filter(c => !c.deleted).length,
    can_post: canPost(user),
    max: MAX_TEXT
  };
}

/** Комментарий записи по id → [ключ, массив, индекс] или null. */
function find(id, commentId) {
  const key = keyOf(id);
  if (!key) return null;
  for (const [k, arr] of byKey) {
    if (k !== key && keyOf(k) !== key) continue;
    const i = arr.findIndex(c => c.id === String(commentId));
    if (i >= 0) return [k, arr, i];
  }
  return null;
}

const hasReplies = id => [...byKey.values()].some(list => list.some(x => x.parent === id));

function add(id, { text, spoiler, parent } = {}, user, now = Date.now()) {
  if (!canPost(user)) throw new CommentError(403, "Писать комментарии можно, войдя через Discord.");
  const key = keyOf(id);
  if (!key) throw new CommentError(400, "Некорректная страница.");
  const body = String(text ?? "").replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!body) throw new CommentError(400, "Пустой комментарий.");
  if (body.length > MAX_TEXT) throw new CommentError(400, `Не больше ${MAX_TEXT} знаков.`);
  // ответ: ветка — комментарий верхнего уровня (его можно и удалить — ветка остаётся); ответ на ответ — туда же с «кому»
  let root = null;
  let to = null;
  if (parent) {
    const hit = find(id, parent);
    const p = hit && hit[1][hit[2]];
    if (!p || (p.deleted && p.parent)) throw new CommentError(404, "Комментария, на который вы отвечаете, уже нет.");
    root = p.parent || p.id;
    if (p.parent && p.uid !== user.id) to = p.name;
  }
  const times = (recent.get(user.id) || []).filter(t => now - t < 3600e3);
  if (times.length && now - times[times.length - 1] < GAP_MS) throw new CommentError(429, "Подождите несколько секунд.");
  if (times.length >= HOUR_LIMIT) throw new CommentError(429, "Слишком много комментариев за час.");
  times.push(now);
  recent.set(user.id, times);
  const c = {
    id: crypto.randomBytes(8).toString("hex"),
    uid: user.id,
    name: String(user.name || user.username || "Без имени").slice(0, 64),
    // только Discord: его картинки разрешены политикой страницы (precompressed.pageCsp)
    avatar: typeof user.avatar === "string" && /^https:\/\/cdn\.discordapp\.com\//.test(user.avatar) ? user.avatar : null,
    text: body,
    spoiler: spoiler === true,
    at: now,
    ...(root ? { parent: root } : {}),
    ...(to ? { to } : {})
  };
  const arr = byKey.get(key) || [];
  arr.push(c);
  if (arr.length > MAX_PER_PAGE) arr.splice(0, arr.length - MAX_PER_PAGE);
  byKey.set(key, arr);
  persist();
  return publicView(c, user);
}

/**
 * Удалить: автор или админ. Комментарий с ответами остаётся пустым местом «Комментарий удалён» (ветка не рассыпается),
 * без ответов — уходит; с последним ответом уходит и такое пустое место.
 */
function remove(id, commentId, user) {
  const hit = find(id, commentId);
  if (!hit || hit[1][hit[2]].deleted) throw new CommentError(404, "Комментария уже нет.");
  const [, arr, i] = hit;
  const c = arr[i];
  if (!(user && (c.uid === user.id || isAdmin(user)))) throw new CommentError(403, "Удалить можно только свой комментарий.");
  if (!c.parent && hasReplies(c.id)) {
    arr[i] = { id: c.id, at: c.at, deleted: true };
  } else {
    arr.splice(i, 1);
    if (c.parent && !hasReplies(c.parent)) {
      for (const list of byKey.values()) {
        const j = list.findIndex(x => x.id === c.parent && x.deleted);
        if (j >= 0) list.splice(j, 1);
      }
    }
  }
  for (const [k, list] of [...byKey]) if (!list.length) byKey.delete(k);
  persist();
  return { ok: true };
}

module.exports = {
  list,
  add,
  remove,
  CommentError,
  MAX_TEXT,
  _reset() {
    byKey.clear();
    recent.clear();
  }
};

"use strict";

const config = require("../config");
const { makeJsonWriter, readVersionedJsonFile } = require("../utils/json-writer");
const { TID_RE, resolveTid, onAliasLinked, kindOf, snapshot } = require("./titles");

const OWNER_RE = /^u_\d{1,25}$/;
const DAY = 86_400_000;
const { REWATCH_GAP_DAYS } = config;
const SESSION_MS = 30 * 60_000;
const MIN_WATCH_SEC = 120;
const MAX_USERS = 2000;
const MAX_ITEMS = 5000;
const MAX_EPISODES = 2000;
const MAX_TOMBSTONES = 20_000;
const MAX_PROMPTS = 10_000;
const VERSION = 1;
const loaded = readVersionedJsonFile(config.HISTORY_FILE, VERSION);
const users = Object.assign(Object.create(null), loaded?.v === VERSION ? loaded.users : null);
const promptRecords = Object.assign(Object.create(null), loaded?.v === VERSION ? loaded.prompts : null);
const sessions = new Map();
const pendingCollectionHistories = new Set(Object.keys(users));
const listeners = new Set();
const save = makeJsonWriter(config.HISTORY_FILE, () => ({ v: VERSION, users, prompts: promptRecords }));

function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function changed(uid, tid) {
  for (const fn of listeners) fn(uid, tid);
}

function trimOldest(records, limit, time) {
  const keys = Object.keys(records);
  if (keys.length <= limit) return [];
  keys.sort((a, b) => time(records[a]) - time(records[b]) || a.localeCompare(b));
  const removed = keys.slice(0, keys.length - limit);
  for (const key of removed) delete records[key];
  return removed;
}

function pruneTombstones(data, now) {
  const oldest = now - config.SYNC_IDLE_DAYS * DAY;
  let changed = false;
  for (const [tid, at] of Object.entries(data.deletedAt)) {
    if (at < oldest) { delete data.deletedAt[tid]; changed = true; }
  }
  if (data.droppedTombstonesBefore && data.droppedTombstonesBefore < oldest) {
    delete data.droppedTombstonesBefore;
    changed = true;
  }
  return changed;
}

function boundTombstones(data) {
  const keys = Object.keys(data.deletedAt);
  if (keys.length <= MAX_TOMBSTONES) return false;
  keys.sort((a, b) => data.deletedAt[a] - data.deletedAt[b] || a.localeCompare(b));
  for (const tid of keys.slice(0, keys.length - MAX_TOMBSTONES)) {
    data.droppedTombstonesBefore = Math.max(data.droppedTombstonesBefore || 0, data.deletedAt[tid]);
    delete data.deletedAt[tid];
  }
  return true;
}

function boundUsers() {
  const evicted = trimOldest(users, MAX_USERS, data => data.activeAt || 0);
  for (const uid of evicted) {
    delete promptRecords[uid];
    pendingCollectionHistories.delete(uid);
  }
  if (evicted.length) {
    const ids = new Set(evicted);
    for (const [key, session] of sessions) if (ids.has(session.uid)) sessions.delete(key);
  }
  return evicted.length > 0;
}

function bucket(uid, at = Date.now()) {
  const created = !users[uid];
  const data = users[uid] ||= { activeAt: 0, clearedAllAt: 0, deletedAt: {}, items: {} };
  data.activeAt = Math.max(data.activeAt || 0, at);
  if (created) boundUsers();
  return data;
}

function boundItems(data, item) {
  trimOldest(data.items, MAX_ITEMS, value => value.lastWatchedAt);
  trimOldest(item.episodes, MAX_EPISODES, value => value.lastWatchedAt);
}

function get(uid, tid) {
  return users[uid]?.items[reconcileCollectionHistory(uid, resolveTid(tid))] || null;
}

function all(uid) {
  reconcileCollectionHistory(uid);
  return Object.values(users[uid]?.items || {});
}

function isCompletedPos(posMs, lenMs, kind) {
  if (!(lenMs > 0) || !(posMs > 0)) return false;
  const [minimum, remainder] = kind === "tv" ? [20, 2] : [30, 5];
  return posMs / lenMs >= 0.9 || (lenMs >= minimum * 60_000 && lenMs - posMs <= remainder * 60_000);
}

function empty(at) {
  return {
    firstWatchedAt: at, lastWatchedAt: at, posMs: 0, lenMs: 0, progress: 0,
    watchedSec: 0, completed: false, completedAt: null, manual: false,
    watchCount: 0, rewatching: false
  };
}

function newItem(tid, kind, at) {
  return {
    ...empty(at), tid, kind, promptedCount: 0, promptDismissed: false,
    lastFileKey: null, lastCid: null, s: null, e: null, episodes: {}
  };
}

const unitKey = (uid, tid, s, e) => JSON.stringify([uid, tid, s, e]);
const episodeKey = (s, e) => e == null ? null : `S${s ?? 1}E${e}`;
const cutoffFor = (data, tid) => Math.max(data?.clearedAllAt || 0, data?.deletedAt[tid] || 0);

function unitProgress(unit, next, watched, restart, kind) {
  const posMs = next.l > 0 ? Math.min(next.p, next.l) : next.p;
  const progress = next.l > 0 ? posMs / next.l : 0;
  Object.assign(unit, {
    posMs, lenMs: next.l, progress, lastWatchedAt: next.a, manual: false,
    watchedSec: unit.watchedSec + watched
  });
  if (restart && unit.completed) unit.rewatching = true;
  const finished = isCompletedPos(posMs, next.l, kind);
  if (finished && (!unit.completed || (unit.rewatching && progress >= 0.9))) {
    unit.completed = true;
    unit.completedAt = next.a;
    unit.watchCount++;
    unit.rewatching = false;
  }
}

function clockConflict(uid, fileKey, anchorAt, identity) {
  if (!OWNER_RE.test(uid)) return false;
  identity ||= require("./watch-titles").watchIdentity(fileKey, null);
  if (!identity.tid) return false;
  const tid = reconcileCollectionHistory(uid, resolveTid(identity.tid));
  const cutoff = Math.max(cutoffFor(users[uid], tid), users[uid]?.droppedTombstonesBefore || 0);
  if (anchorAt <= cutoff) return true;
  const { s = null, e = null } = identity;
  const kind = kindOf(tid) || identity.kind || (e == null ? "movie" : "tv");
  const ep = kind === "tv" ? episodeKey(s, e) : null;
  const key = unitKey(uid, tid, ep ? s ?? 1 : null, ep ? e : null);
  const item = users[uid]?.items[tid];
  const unit = ep ? item?.episodes[ep] : item;
  const session = sessions.get(key);
  if (session && session.at >= anchorAt) return true;
  if (unit && unit.lastWatchedAt >= anchorAt) return true;
  return false;
}

function onWatchProgress(uid, fileKey, old, next, identity, options = {}) {
  if (!OWNER_RE.test(uid)) return;
  identity ||= require("./watch-titles").watchIdentity(fileKey, next.cid);
  if (!identity.tid) return;
  const tid = reconcileCollectionHistory(uid, resolveTid(identity.tid));
  const cutoff = Math.max(cutoffFor(users[uid], tid), users[uid]?.droppedTombstonesBefore || 0);
  if (next.a <= cutoff) return;
  const { s = null, e = null } = identity;
  const kind = kindOf(tid) || identity.kind || (e == null ? "movie" : "tv");
  const ep = kind === "tv" ? episodeKey(s, e) : null;
  const key = unitKey(uid, tid, ep ? s ?? 1 : null, ep ? e : null);
  const item = users[uid]?.items[tid];
  let unit = ep ? item?.episodes[ep] : item;
  let session = sessions.get(key);
  if (options.noCredit) {
    if (session && next.a >= session.at) sessions.delete(key);
    return;
  }
  if (session && next.a <= session.at) return;
  if (session && session.fileKey !== fileKey && next.a - session.at <= 1000
      && next.p === session.pos && next.l === session.len) return;
  if (!session && unit) {
    if (next.a <= unit.lastWatchedAt) return;
    if (next.a - unit.lastWatchedAt <= 1000 && unit.lastFileKey !== fileKey
      && unit.posMs === next.p && unit.lenMs === next.l) return;
  }

  if (!session || next.a - session.at > SESSION_MS) {
    const sameTitle = !old?.tid || resolveTid(old.tid) === tid
      || (identity.collection && require("./watch-titles").legacyCollectionHistory(fileKey, old.tid)?.tid === tid);
    const canAnchor = !session && old && sameTitle && old.a > cutoff && old.a < next.a && next.a - old.a <= SESSION_MS;
    const anchor = canAnchor && !next.anchor ? old : next;
    const gap = unit?.completed && next.a - unit.lastWatchedAt >= REWATCH_GAP_DAYS * DAY;
    const low = anchor.l > 0 && anchor.p / anchor.l < 0.15;
    session = {
      uid, tid, s: ep ? s ?? 1 : null, e: ep ? e : null,
      start: anchor.a, at: anchor.a, pos: anchor.p, pending: 0,
      restart: Boolean(unit?.completed && (gap || unit.manual && unit.progress === 0 || low && unit.progress >= 0.15)),
      valid: Boolean(unit && !gap && Math.abs(unit.posMs - anchor.p) <= 20_000) && !low
    };
    const posSec = Math.floor(next.p / 1000);
    if (!next.anchor && !old && posSec >= 120 && posSec <= 260) {
      session.pending = next.p / 1000;
      if (unit?.completed && next.l > 0 && next.p / next.l < 0.15) session.restart = true;
    }
  }

  const delta = (next.p - session.pos) / 1000;
  const wall = (next.a - session.at) / 1000;
  if (delta < 0 && next.l > 0 && next.p / next.l < 0.15) {
    session.restart = Boolean(unit?.completed);
    session.valid = false;
    session.pending = 0;
    session.start = next.a;
  } else if (delta > (next.anchor ? 20 : wall * 5 + 20) || delta < -20) {
    session.valid = false;
    session.pending = 0;
    session.start = next.a;
  } else if (!next.anchor && wall > 0 && delta > 0) {
    session.pending += delta;
  }
  Object.assign(session, { at: next.a, pos: next.p, len: next.l, fileKey, receivedAt: next.c ?? Date.now() });
  sessions.set(key, session);
  if (next.anchor || (!session.valid && session.pending < MIN_WATCH_SEC)) return;

  const data = bucket(uid, next.c ?? next.a);
  const entry = data.items[tid] ||= newItem(tid, kind, session.start);
  entry.firstWatchedAt = Math.min(entry.firstWatchedAt, session.start);
  unit = ep ? entry.episodes[ep] ||= empty(session.start) : entry;
  const wasCompleted = unit.completed;
  if (ep && entry.manual && entry.completed && entry.e == null && !entry.manualTitleAt)
    entry.manualTitleAt = entry.completedAt;
  unitProgress(unit, next, session.pending, session.restart, kind);
  unit.lastFileKey = fileKey;
  if (ep) unit.lastCid = next.cid || null;
  if (ep) {
    entry.watchedSec += session.pending;
    entry.manual = false;
    Object.assign(entry, episodeTotals(entry));
    if (next.a >= entry.lastWatchedAt) {
      for (const field of ["lastWatchedAt", "posMs", "lenMs", "progress", "rewatching"]) entry[field] = unit[field];
    }
  }
  if (next.a >= entry.lastWatchedAt) {
    Object.assign(entry, { kind, s, e, lastFileKey: fileKey, lastCid: next.cid || null });
  }
  boundItems(data, entry);
  if (!identity.collection && tid.startsWith("raw:")) pendingCollectionHistories.add(uid);
  session.pending = 0;
  session.restart = false;
  session.valid = true;
  save();
  if (unit.completed !== wasCompleted) changed(uid, tid);
}

function episodeTotals(item) {
  const episodes = Object.values(item.episodes);
  return {
    completed: Boolean(item.manualTitleAt) || episodes.some(unit => unit.completed),
    completedAt: Math.max(item.manualTitleAt || 0, ...episodes.map(unit => unit.completedAt || 0)) || null,
    watchCount: episodes.reduce((sum, unit) => sum + unit.watchCount, 0) + (item.manualTitleAt ? 1 : 0)
  };
}

function resetUnit(unit, at) {
  Object.assign(unit, { completed: false, completedAt: null, posMs: 0, progress: 0, rewatching: false, manual: true, lastWatchedAt: at });
}

function unmarkWatched(uid, tid, s, e, at, meta) {
  const data = users[uid];
  const item = data?.items[tid];
  const key = episodeKey(s, e);
  const unit = key ? item?.episodes[key] : item;
  if (!unit) return item || null;
  if (!key && item.kind === "tv" && Object.keys(item.episodes).length) {
    delete item.manualTitleAt;
    item.manualTitleClearedAt = at;
    Object.assign(item, episodeTotals(item));
    save();
    changed(uid, tid);
    return item;
  }
  if (!key && item.manualTitleAt && !unit.watchedSec && !unit.posMs) {
    remove(uid, tid, at);
    return null;
  }
  const lastFileKey = unit.lastFileKey || ((item.s ?? 1) === (s ?? 1) && item.e === e ? item.lastFileKey : null);
  require("./sync").resetWatch(uid, tid, lastFileKey, s, e, at, unit.lastCid || null, unit.lenMs);
  if (meta) meta.progressReset = true;
  for (const [sessionKey, session] of sessions) {
    if (session.uid === uid && session.tid === tid
      && (!key || episodeKey(session.s, session.e) === key)) sessions.delete(sessionKey);
  }

  const manualOnly = unit.watchedSec === 0 && unit.posMs === 0;
  if (manualOnly && (!key || (Object.keys(item.episodes).length === 1 && !item.manualTitleAt))) {
    remove(uid, tid, at);
    return null;
  }
  resetUnit(unit, at);
  if (!key && item.kind === "tv") {
    delete item.manualTitleAt;
    Object.assign(item, episodeTotals(item));
  }
  if (key) {
    if (manualOnly) delete item.episodes[key];
    Object.assign(item, episodeTotals(item));
    if (key === episodeKey(item.s, item.e)) {
      const current = Object.entries(item.episodes).sort((a, b) => b[1].lastWatchedAt - a[1].lastWatchedAt)[0];
      const episode = current ? /^S(\d+)E(\d+)$/.exec(current[0]) : null;
      const latest = current?.[1] || unit;
      Object.assign(item, {
        s: episode ? Number(episode[1]) : null, e: episode ? Number(episode[2]) : null,
        posMs: latest.posMs, lenMs: latest.lenMs, progress: latest.progress,
        rewatching: latest.rewatching, lastFileKey: latest.lastFileKey || null, lastCid: latest.lastCid || null
      });
    }
  }
  data.activeAt = at;
  item.lastWatchedAt = at;
  save();
  changed(uid, tid);
  return item;
}

function markWatchedInternal(uid, tid, { completed, s = null, e = null, magnetId, cid } = {}, at = Date.now(), meta) {
  if (!OWNER_RE.test(uid) || !TID_RE.test(tid) || typeof completed !== "boolean") return null;
  tid = reconcileCollectionHistory(uid, resolveTid(tid));
  const previous = users[uid]?.items[tid];
  const kind = kindOf(tid) || previous?.kind || (e == null ? "movie" : "tv");
  if (kind === "tv" && e == null && previous?.e != null &&
      !previous.manualTitleAt && !(completed && previous.manualTitleClearedAt)) {
    ({ s, e } = previous);
  }
  if (!completed) return unmarkWatched(uid, tid, s, e, at, meta);
  const data = bucket(uid, at);
  const item = data.items[tid] ||= newItem(tid, kind, at);
  const key = episodeKey(s, e);
  if (!key && kind === "tv" && Object.keys(item.episodes).length) {
    item.manualTitleAt ||= at;
    Object.assign(item, episodeTotals(item));
    save();
    changed(uid, tid);
    return item;
  }
  const unit = key ? item.episodes[key] ||= empty(at) : item;
  if (completed && !unit.completed) unit.watchCount++;
  Object.assign(unit, { completed, completedAt: completed ? unit.completedAt || at : null, lastWatchedAt: at, manual: true, rewatching: false });
  if (kind === "tv" && !key) item.manualTitleAt = unit.completedAt;
  if (key) {
    Object.assign(item, { s, e, posMs: unit.posMs, lenMs: unit.lenMs, progress: unit.progress,
      lastFileKey: unit.lastFileKey || null, lastCid: unit.lastCid || null, ...episodeTotals(item) });
  }
  Object.assign(item, { manual: true, lastWatchedAt: at });
  if (cid) item.lastCid = cid;
  if (magnetId && !item.lastFileKey) item.lastFileKey = magnetId + "|";
  boundItems(data, item);
  save();
  changed(uid, tid);
  return item;
}

function markWatched(uid, tid, options = {}, at = Date.now()) {
  return markWatchedInternal(uid, tid, options, at);
}

function markWatchedWithMeta(uid, tid, options = {}, at = Date.now()) {
  const meta = { progressReset: false };
  const watched = markWatchedInternal(uid, tid, options, at, meta);
  return { watched, progressReset: meta.progressReset };
}

function remove(uid, tid, at = Date.now()) {
  if (!OWNER_RE.test(uid) || (tid && !TID_RE.test(tid))) return;
  const data = bucket(uid, at);
  if (tid) {
    tid = reconcileCollectionHistory(uid, resolveTid(tid));
    pruneTombstones(data, at);
    data.deletedAt[tid] = Math.max(data.deletedAt[tid] || 0, at);
    boundTombstones(data);
    delete data.items[tid];
  } else {
    data.clearedAllAt = Math.max(data.clearedAllAt || 0, at);
    data.deletedAt = {};
    delete data.droppedTombstonesBefore;
    data.items = {};
    pendingCollectionHistories.delete(uid);
  }
  for (const [key, session] of sessions) if (session.uid === uid && (!tid || session.tid === tid)) sessions.delete(key);
  save();
  changed(uid, tid);
}

function promptBlockReason(uid, tid) {
  tid = reconcileCollectionHistory(uid, resolveTid(tid));
  const item = users[uid]?.items[tid];
  const record = promptRecords[uid]?.[tid];
  if (record?.dismissed || item?.promptDismissed
    || (item?.kind === "tv" && (record?.count || item.promptedCount > 0))
    || (item?.completed && item.promptedCount >= item.watchCount)) return "already_prompted";
  return item?.completed ? null : "not_completed";
}

function markPrompt(uid, tid, dismissed) {
  if (!OWNER_RE.test(uid)) return false;
  tid = reconcileCollectionHistory(uid, resolveTid(tid));
  const item = users[uid]?.items[tid];
  const record = promptRecords[uid]?.[tid];
  if (!item && !record) return false;
  if (!dismissed && promptBlockReason(uid, tid)) return false;
  if (item) {
    if (dismissed) item.promptDismissed = true;
    else item.promptedCount++;
  }
  if (dismissed || item?.kind === "tv") {
    const prompts = promptRecords[uid] ||= {};
    prompts[tid] = { count: Math.max(item?.promptedCount || 0, record?.count || 0), dismissed, at: Date.now() };
    trimOldest(prompts, MAX_PROMPTS, value => value.at || 0);
  }
  save();
  return true;
}

function prompted(uid) {
  const items = all(uid);
  const out = Object.fromEntries(Object.entries(promptRecords[uid] || {}).map(([tid, { count, dismissed }]) => [tid, { count, dismissed }]));
  for (const item of items) {
    if (item.promptedCount || item.promptDismissed) out[item.tid] = {
      count: Math.max(item.promptedCount, out[item.tid]?.count || 0),
      dismissed: item.promptDismissed || Boolean(out[item.tid]?.dismissed)
    };
  }
  return out;
}

function mergeUnit(left, right) {
  const latest = left.lastWatchedAt > right.lastWatchedAt ? left : right;
  return {
    ...latest,
    firstWatchedAt: Math.min(left.firstWatchedAt, right.firstWatchedAt),
    completed: latest.manual ? latest.completed : left.completed || right.completed,
    completedAt: latest.manual ? latest.completedAt : Math.max(left.completedAt || 0, right.completedAt || 0) || null,
    watchedSec: left.watchedSec + right.watchedSec,
    watchCount: Math.max(left.watchCount, right.watchCount)
  };
}

function mergeEntry(data, alias, target) {
  const old = data.items[alias];
  const deleted = data.deletedAt[alias];
  if (!old && !deleted) return false;
  if (deleted) data.deletedAt[target] = Math.max(deleted, data.deletedAt[target] || 0);
  const cutoff = cutoffFor(data, target);
  let current = data.items[target];
  if (current?.lastWatchedAt <= cutoff) {
    delete data.items[target];
    current = null;
  }
  if (old?.lastWatchedAt > cutoff) {
    const episodes = { ...old.episodes, ...current?.episodes };
    for (const [key, episode] of Object.entries(old.episodes)) {
      if (current?.episodes[key]) episodes[key] = mergeUnit(episode, current.episodes[key]);
    }
    const merged = current ? mergeUnit(old, current) : old;
    const manualTitleAt = Math.max(old.manualTitleAt || 0, current?.manualTitleAt || 0);
    const manualTitleClearedAt = Math.max(old.manualTitleClearedAt || 0, current?.manualTitleClearedAt || 0);
    const entry = data.items[target] = {
      ...merged, tid: target, episodes,
      manualTitleAt: manualTitleAt > manualTitleClearedAt ? manualTitleAt : undefined,
      manualTitleClearedAt: manualTitleClearedAt || undefined,
      kind: kindOf(target) || current?.kind || old.kind,
      promptedCount: Math.max(old.promptedCount, current?.promptedCount || 0),
      promptDismissed: old.promptDismissed || Boolean(current?.promptDismissed)
    };
    if (entry.kind === "tv" && (Object.keys(episodes).length || manualTitleAt || manualTitleClearedAt))
      Object.assign(entry, episodeTotals(entry));
  }
  delete data.items[alias];
  if (data.items[target]) boundItems(data, data.items[target]);
  delete data.deletedAt[alias];
  return true;
}

function mergePrompt(prompts, alias, target) {
  if (!prompts?.[alias]) return false;
  const source = prompts[alias];
  const current = prompts[target];
  prompts[target] = {
    count: Math.max(source.count, current?.count || 0),
    dismissed: source.dismissed || Boolean(current?.dismissed),
    at: Math.max(source.at || 0, current?.at || 0)
  };
  delete prompts[alias];
  return true;
}

function moveSession(key, session, target) {
  sessions.delete(key);
  if (session.at <= cutoffFor(users[session.uid], target)) return;
  session.tid = target;
  const dest = unitKey(session.uid, target, session.s, session.e);
  if (!(sessions.get(dest)?.at >= session.at)) sessions.set(dest, session);
}

function reconcileCollectionHistory(uid, requestedTid) {
  if (!pendingCollectionHistories.delete(uid)) return requestedTid;
  const data = users[uid];
  if (!data) return requestedTid;
  const { legacyCollectionHistory } = require("./watch-titles");
  let resolved = requestedTid;
  const moved = [];
  for (const [tid, item] of Object.entries(data.items)) {
    if (item.kind !== "movie" || !item.lastFileKey) continue;
    const part = legacyCollectionHistory(item.lastFileKey, tid);
    const target = part?.tid;
    if (!target || target === tid) continue;
    if (tid === requestedTid) resolved = target;
    mergeEntry(data, tid, target);
    if (data.items[target] && target.startsWith("raw:")) {
      snapshot(target, { name: part.title, year: part.year, kind: "movie" });
    }
    mergePrompt(promptRecords[uid], tid, target);
    const key = unitKey(uid, tid, null, null);
    const session = sessions.get(key);
    if (session) moveSession(key, session, target);
    moved.push([tid, target]);
  }
  if (moved.length) {
    save();
    const { moveCollectionRating } = require("./ratings");
    for (const [old, target] of moved) moveCollectionRating(uid, old, target);
  }
  return resolved;
}

function reconcileCollectionHistories() {
  for (const uid of pendingCollectionHistories) reconcileCollectionHistory(uid);
}

function mergeAlias(alias, target) {
  let dirty = false;
  for (const data of Object.values(users)) {
    if (mergeEntry(data, alias, target)) dirty = true;
  }
  for (const prompts of Object.values(promptRecords)) {
    if (mergePrompt(prompts, alias, target)) dirty = true;
  }
  for (const [key, session] of sessions) {
    if (session.tid === alias) moveSession(key, session, target);
  }
  if (dirty) save();
}

const storedIds = new Set([
  ...Object.values(users).flatMap(data => [...Object.keys(data.items), ...Object.keys(data.deletedAt)]),
  ...Object.values(promptRecords).flatMap(Object.keys)
]);
for (const tid of storedIds) {
  if (TID_RE.test(tid) && resolveTid(tid) !== tid) mergeAlias(tid, resolveTid(tid));
}
onAliasLinked(mergeAlias);
function sweep(now = Date.now()) {
  let dirty = false;
  const cutoff = now - SESSION_MS;
  for (const [key, session] of sessions) if (session.receivedAt < cutoff) sessions.delete(key);
  for (const data of Object.values(users)) if (pruneTombstones(data, now)) dirty = true;
  if (dirty) save();
}

let trimmed = false;
for (const data of Object.values(users)) {
  data.activeAt ||= Object.values(data.items).reduce((latest, item) => Math.max(latest, item.lastWatchedAt), data.clearedAllAt || 0);
  for (const item of Object.values(data.items)) if (trimOldest(item.episodes, MAX_EPISODES, unit => unit.lastWatchedAt).length) trimmed = true;
  if (trimOldest(data.items, MAX_ITEMS, item => item.lastWatchedAt).length) trimmed = true;
  if (boundTombstones(data)) trimmed = true;
}
for (const prompts of Object.values(promptRecords)) {
  if (trimOldest(prompts, MAX_PROMPTS, value => value.at || 0).length) trimmed = true;
}
if (boundUsers() || trimmed) save();
sweep();
setInterval(sweep, 60_000).unref();

module.exports = {
  OWNER_RE, REWATCH_GAP_DAYS, isCompletedPos, get, all, clockConflict, onWatchProgress,
  markWatched, markWatchedWithMeta, remove, markPrompt, promptBlockReason, prompted, reconcileCollectionHistory, reconcileCollectionHistories, onChange, episodeKey, sweep
};

"use strict";

const config = require("../config");
const { makeJsonWriter, readJsonFile } = require("../utils/json-writer");
const { TID_RE, resolveTid, onAliasLinked, kindOf } = require("./titles");

const OWNER_RE = /^u_\d{1,25}$/;
const DAY = 86_400_000;
const { REWATCH_GAP_DAYS } = config;
const SESSION_MS = 30 * 60_000;
const MIN_WATCH_SEC = 120;
const loaded = readJsonFile(config.HISTORY_FILE);
const users = Object.assign(Object.create(null), loaded?.v === 1 ? loaded.users : null);
const promptRecords = Object.assign(Object.create(null), loaded?.v === 1 ? loaded.prompts : null);
const sessions = new Map();
const listeners = new Set();
const save = makeJsonWriter(config.HISTORY_FILE, () => ({ v: 1, users, prompts: promptRecords }));

function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function changed(uid, tid) {
  for (const fn of listeners) fn(uid, tid);
}

function bucket(uid) {
  return users[uid] ||= { clearedAllAt: 0, deletedAt: {}, items: {} };
}

function get(uid, tid) {
  return users[uid]?.items[resolveTid(tid)] || null;
}

function all(uid) {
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
    posMs, lenMs: next.l, progress, lastWatchedAt: next.a,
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

function onWatchProgress(uid, fileKey, old, next, identity) {
  if (!OWNER_RE.test(uid)) return;
  identity ||= require("./watch-titles").watchIdentity(fileKey, next.cid);
  if (!identity.tid) return;
  const tid = resolveTid(identity.tid);
  const cutoff = cutoffFor(users[uid], tid);
  if (next.a <= cutoff) return;
  const { s = null, e = null } = identity;
  const kind = kindOf(tid) || identity.kind || (e == null ? "movie" : "tv");
  const ep = kind === "tv" ? episodeKey(s, e) : null;
  const key = unitKey(uid, tid, ep ? s ?? 1 : null, ep ? e : null);
  const item = get(uid, tid);
  let unit = ep ? item?.episodes[ep] : item;
  let session = sessions.get(key);
  if (session && next.a <= session.at) return;
  if (session && session.fileKey !== fileKey && next.a - session.at <= 1000
      && next.p === session.pos && next.l === session.len) return;
  if (!session && unit) {
    if (next.a <= unit.lastWatchedAt) return;
    if (next.a - unit.lastWatchedAt <= 1000 && unit.lastFileKey !== fileKey
      && unit.posMs === next.p && unit.lenMs === next.l) return;
  }

  if (!session || next.a - session.at > SESSION_MS) {
    const canAnchor = !session && old && old.a > cutoff && old.a < next.a && next.a - old.a <= SESSION_MS;
    const anchor = canAnchor ? old : next;
    const gap = unit?.completed && next.a - unit.lastWatchedAt >= REWATCH_GAP_DAYS * DAY;
    const low = anchor.l > 0 && anchor.p / anchor.l < 0.15;
    session = {
      uid, tid, s: ep ? s ?? 1 : null, e: ep ? e : null,
      start: anchor.a, at: anchor.a, pos: anchor.p, pending: 0,
      restart: Boolean(unit?.completed && (gap || low && unit.progress >= 0.15)),
      valid: Boolean(unit && !gap && Math.abs(unit.posMs - anchor.p) <= 20_000) && !low
    };
    const posSec = Math.floor(next.p / 1000);
    if (!old && posSec >= 120 && posSec <= 260) {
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
  } else if (delta > wall * 2.2 + 20 || delta < -20) {
    session.valid = false;
    session.pending = 0;
    session.start = next.a;
  } else if (wall > 0 && delta > 0) {
    session.pending += delta;
  }
  Object.assign(session, { at: next.a, pos: next.p, len: next.l, fileKey, receivedAt: next.c ?? Date.now() });
  sessions.set(key, session);
  if (!session.valid && session.pending < MIN_WATCH_SEC) return;

  const data = bucket(uid);
  const entry = data.items[tid] ||= newItem(tid, kind, session.start);
  entry.firstWatchedAt = Math.min(entry.firstWatchedAt, session.start);
  unit = ep ? entry.episodes[ep] ||= empty(session.start) : entry;
  const wasCompleted = entry.completed;
  unitProgress(unit, next, session.pending, session.restart, kind);
  unit.lastFileKey = fileKey;
  if (ep) {
    entry.watchedSec += session.pending;
    entry.completed = Object.values(entry.episodes).some(episode => episode.completed);
    entry.completedAt = Math.max(0, ...Object.values(entry.episodes).map(episode => episode.completedAt || 0)) || null;
    entry.watchCount = Object.values(entry.episodes).reduce((sum, episode) => sum + episode.watchCount, 0);
    if (next.a >= entry.lastWatchedAt) {
      for (const field of ["lastWatchedAt", "posMs", "lenMs", "progress", "rewatching"]) entry[field] = unit[field];
    }
  }
  if (next.a >= entry.lastWatchedAt) {
    Object.assign(entry, { kind, s, e, lastFileKey: fileKey, lastCid: next.cid || null });
  }
  session.pending = 0;
  session.restart = false;
  session.valid = true;
  save();
  if (entry.completed !== wasCompleted) changed(uid, tid);
}

function markWatched(uid, tid, { completed, s = null, e = null, magnetId, cid } = {}, at = Date.now()) {
  if (!OWNER_RE.test(uid) || !TID_RE.test(tid) || typeof completed !== "boolean") return null;
  tid = resolveTid(tid);
  const kind = kindOf(tid) || (e == null ? "movie" : "tv");
  const item = bucket(uid).items[tid] ||= newItem(tid, kind, at);
  const key = episodeKey(s, e);
  const unit = key ? item.episodes[key] ||= empty(at) : item;
  if (completed && !unit.completed) unit.watchCount++;
  Object.assign(unit, { completed, completedAt: completed ? unit.completedAt || at : null, lastWatchedAt: at, manual: true, rewatching: false });
  if (key) {
    Object.assign(item, { s, e, completed: Object.values(item.episodes).some(episode => episode.completed),
      completedAt: Math.max(0, ...Object.values(item.episodes).map(episode => episode.completedAt || 0)) || null,
      watchCount: Object.values(item.episodes).reduce((sum, episode) => sum + episode.watchCount, 0) });
  }
  Object.assign(item, { manual: true, lastWatchedAt: at });
  if (cid) item.lastCid = cid;
  if (magnetId && !item.lastFileKey) item.lastFileKey = magnetId + "|";
  save();
  changed(uid, tid);
  return item;
}

function remove(uid, tid, at = Date.now()) {
  if (!OWNER_RE.test(uid) || (tid && !TID_RE.test(tid))) return;
  const data = bucket(uid);
  if (tid) {
    tid = resolveTid(tid);
    data.deletedAt[tid] = Math.max(data.deletedAt[tid] || 0, at);
    delete data.items[tid];
  } else {
    data.clearedAllAt = Math.max(data.clearedAllAt || 0, at);
    data.deletedAt = {};
    data.items = {};
  }
  for (const [key, session] of sessions) if (session.uid === uid && (!tid || session.tid === tid)) sessions.delete(key);
  save();
  changed(uid, tid);
}

function markPrompt(uid, tid, dismissed) {
  if (!OWNER_RE.test(uid)) return false;
  tid = resolveTid(tid);
  const item = get(uid, tid);
  const record = promptRecords[uid]?.[tid];
  if (!item && !record) return false;
  if (!dismissed && (!item?.completed || record?.dismissed || item.promptDismissed
    || (item.kind === "tv" ? record?.count || item.promptedCount > 0 : item.promptedCount >= item.watchCount))) return false;
  if (item) {
    if (dismissed) item.promptDismissed = true;
    else item.promptedCount++;
  }
  if (dismissed || item?.kind === "tv") {
    const prompts = promptRecords[uid] ||= {};
    prompts[tid] = { count: Math.max(item?.promptedCount || 0, record?.count || 0), dismissed };
  }
  save();
  return true;
}

function prompted(uid) {
  const out = { ...promptRecords[uid] };
  for (const item of all(uid)) {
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

function mergeAlias(alias, target) {
  let changed = false;
  for (const data of Object.values(users)) {
    const old = data.items[alias];
    const deleted = data.deletedAt[alias];
    if (!old && !deleted) continue;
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
      const units = Object.values(episodes);
      data.items[target] = {
        ...merged, tid: target, episodes,
        completed: merged.completed || units.some(episode => episode.completed),
        completedAt: Math.max(merged.completedAt || 0, ...units.map(episode => episode.completedAt || 0)) || null,
        watchCount: Math.max(merged.watchCount, units.reduce((sum, episode) => sum + episode.watchCount, 0)),
        kind: kindOf(target) || current?.kind || old.kind,
        promptedCount: Math.max(old.promptedCount, current?.promptedCount || 0),
        promptDismissed: old.promptDismissed || Boolean(current?.promptDismissed)
      };
    }
    delete data.items[alias];
    delete data.deletedAt[alias];
    changed = true;
  }
  for (const prompts of Object.values(promptRecords)) {
    if (!prompts[alias]) continue;
    const source = prompts[alias];
    const current = prompts[target];
    prompts[target] = {
      count: Math.max(source.count, current?.count || 0),
      dismissed: source.dismissed || Boolean(current?.dismissed)
    };
    delete prompts[alias];
    changed = true;
  }
  for (const [key, session] of sessions) {
    if (session.tid !== alias) continue;
    sessions.delete(key);
    if (session.at <= cutoffFor(users[session.uid], target)) continue;
    session.tid = target;
    const dest = unitKey(session.uid, target, session.s, session.e);
    if (!(sessions.get(dest)?.at >= session.at)) sessions.set(dest, session);
  }
  if (changed) save();
}

const storedIds = new Set([
  ...Object.values(users).flatMap(data => [...Object.keys(data.items), ...Object.keys(data.deletedAt)]),
  ...Object.values(promptRecords).flatMap(Object.keys)
]);
for (const tid of storedIds) {
  if (TID_RE.test(tid) && resolveTid(tid) !== tid) mergeAlias(tid, resolveTid(tid));
}
onAliasLinked(mergeAlias);
setInterval(() => {
  const cutoff = Date.now() - SESSION_MS;
  for (const [key, session] of sessions) if (session.receivedAt < cutoff) sessions.delete(key);
}, 60_000).unref();

module.exports = {
  OWNER_RE, REWATCH_GAP_DAYS, isCompletedPos, get, all, onWatchProgress,
  markWatched, remove, markPrompt, prompted, onChange
};

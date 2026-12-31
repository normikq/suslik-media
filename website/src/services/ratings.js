"use strict";

const config = require("../config");
const { makeJsonWriter, readVersionedJsonFile } = require("../utils/json-writer");
const { getUser } = require("./users");
const { TID_RE, resolveTid, onAliasLinked } = require("./titles");
const { OWNER_RE, get: watchedItem, prompted, reconcileCollectionHistory, reconcileCollectionHistories } = require("./history");

const MAX_USERS = 2000;
const MAX_RATINGS_PER_USER = 5000;
const byTid = new Map();
const byUser = new Map();
const listeners = new Set();

function validScore(score) {
  return Number.isInteger(score) && score >= 1 && score <= 10;
}

function index(tid, uid, value) {
  if (value) {
    if (!byTid.has(tid)) byTid.set(tid, new Map());
    if (!byUser.has(uid)) byUser.set(uid, new Map());
    byTid.get(tid).set(uid, value);
    byUser.get(uid).set(tid, value);
  } else {
    byTid.get(tid)?.delete(uid);
    byUser.get(uid)?.delete(tid);
    if (!byTid.get(tid)?.size) byTid.delete(tid);
    if (!byUser.get(uid)?.size) byUser.delete(uid);
  }
}

function boundRatings(uid) {
  const personal = byUser.get(uid);
  if (!personal || personal.size <= MAX_RATINGS_PER_USER) return [];
  const sorted = [...personal].sort((a, b) => a[1].ua - b[1].ua || a[0].localeCompare(b[0]));
  const evicted = [];
  for (const [tid] of sorted.slice(0, personal.size - MAX_RATINGS_PER_USER)) {
    index(tid, uid, null);
    evicted.push(tid);
  }
  return evicted;
}

function boundUsers() {
  const evicted = [];
  while (byUser.size > MAX_USERS) {
    const [uid, votes] = byUser.entries().next().value;
    for (const tid of votes.keys()) { index(tid, uid, null); evicted.push([tid, uid]); }
  }
  return evicted;
}

const VERSION = 1;
const loaded = readVersionedJsonFile(config.RATINGS_FILE, VERSION);
if (loaded?.v === VERSION) {
  for (const [source, voters] of Object.entries(loaded.items || {})) {
    if (!TID_RE.test(source)) continue;
    const tid = resolveTid(source);
    for (const [uid, value] of Object.entries(voters || {})) {
      if (!OWNER_RE.test(uid) || !validScore(value?.s)) continue;
      const previous = byTid.get(tid)?.get(uid);
      if (!previous || value.ua > previous.ua) index(tid, uid, value);
    }
  }
}

const save = makeJsonWriter(config.RATINGS_FILE, () => ({
  v: VERSION,
  items: Object.fromEntries([...byTid].map(([tid, voters]) => [tid, Object.fromEntries(voters)]))
}));

let trimmed = false;
if (byUser.size > MAX_USERS) {
  const recent = [...byUser].map(([uid, votes]) => [uid, [...votes.values()].reduce((latest, vote) => Math.max(latest, vote.ua || 0), 0)]);
  recent.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  for (const [uid] of recent) {
    const votes = byUser.get(uid);
    byUser.delete(uid);
    byUser.set(uid, votes);
  }
  trimmed = boundUsers().length > 0;
}
for (const uid of byUser.keys()) if (boundRatings(uid).length) trimmed = true;
if (trimmed) save();

function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function changed(tid, uid) {
  for (const fn of listeners) fn(tid, uid);
}

function get(uid, tid) {
  return byUser.get(uid)?.get(reconcileCollectionHistory(uid, resolveTid(tid))) || null;
}

function all(uid) {
  reconcileCollectionHistory(uid);
  return new Map(byUser.get(uid));
}

function set(uid, tid, score, now = Date.now()) {
  if (!OWNER_RE.test(uid) || !TID_RE.test(tid) || !validScore(score)) return null;
  tid = reconcileCollectionHistory(uid, resolveTid(tid));
  const old = byUser.get(uid)?.get(tid);
  index(tid, uid, { s: score, ca: old?.ca ?? now, ua: now });
  const personal = byUser.get(uid);
  byUser.delete(uid);
  byUser.set(uid, personal);
  const evictedRatings = boundRatings(uid);
  const evictedUsers = boundUsers();
  save();
  for (const evicted of evictedRatings) changed(evicted, uid);
  for (const [evicted, owner] of evictedUsers) changed(evicted, owner);
  changed(tid, uid);
  return get(uid, tid);
}

function remove(uid, tid) {
  if (!OWNER_RE.test(uid) || !TID_RE.test(tid)) return;
  tid = reconcileCollectionHistory(uid, resolveTid(tid));
  if (!byUser.get(uid)?.has(tid)) return;
  index(tid, uid, null);
  save();
  changed(tid, uid);
}

onAliasLinked((alias, target) => {
  const sources = [...byTid.get(alias) || []];
  for (const [uid, rating] of sources) {
    const current = byUser.get(uid)?.get(target);
    if (!current || rating.ua > current.ua) index(target, uid, rating);
    index(alias, uid, null);
  }
  if (sources.length) {
    save();
    changed(alias, null);
    changed(target, null);
  }
});

function moveCollectionRating(uid, source, target) {
  const rating = byUser.get(uid)?.get(source);
  if (!rating) return;
  const current = byUser.get(uid)?.get(target);
  if (!current || rating.ua > current.ua) index(target, uid, rating);
  index(source, uid, null);
  save();
  changed(source, uid);
  changed(target, uid);
}

function serverRating(tid, details = false, excludeUid = null) {
  reconcileCollectionHistories();
  let total = 0;
  let count = 0;
  let hiddenCount = 0;
  const voters = [];
  for (const [uid, rating] of byTid.get(resolveTid(tid)) || []) {
    const user = getUser(uid);
    if (uid === excludeUid || user?.role === "denied") continue;
    total += rating.s;
    count++;
    if (!user || user.ratings_private) hiddenCount++;
    else if (details) voters.push({
      id: uid, name: user.name, score: rating.s,
      avatar: user.avatar ? "/api/avatar/" + encodeURIComponent(uid) : null
    });
  }
  const base = { avg: count ? Math.round(total * 10 / count) / 10 : null, count };
  if (!details) return base;
  voters.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return { ...base, hiddenCount, voters };
}

function summary(uid) {
  reconcileCollectionHistories();
  const personal = all(uid);
  const server = {};
  for (const tid of byTid.keys()) {
    const rating = serverRating(tid);
    if (rating.count) server[tid] = rating;
  }
  return {
    my: Object.fromEntries([...personal].map(([tid, rating]) => [tid, rating.s])),
    server,
    prompted: prompted(uid)
  };
}

function detail(uid, tid) {
  tid = reconcileCollectionHistory(uid, resolveTid(tid));
  return {
    tid,
    myRating: get(uid, tid)?.s ?? null,
    watched: watchedItem(uid, tid),
    serverRating: serverRating(tid, true),
    friendsRating: serverRating(tid, false, uid)
  };
}

module.exports = { validScore, get, all, set, remove, serverRating, summary, detail, moveCollectionRating, onChange, changed };

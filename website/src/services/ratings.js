"use strict";

const config = require("../config");
const { makeJsonWriter, readJsonFile } = require("../utils/json-writer");
const { getUser } = require("./users");
const { TID_RE, resolveTid, onAliasLinked } = require("./titles");
const { OWNER_RE, get: watchedItem, prompted } = require("./history");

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

const loaded = readJsonFile(config.RATINGS_FILE);
if (loaded?.v === 1) {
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
  v: 1,
  items: Object.fromEntries([...byTid].map(([tid, voters]) => [tid, Object.fromEntries(voters)]))
}));

function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function changed(tid, uid) {
  for (const fn of listeners) fn(tid, uid);
}

function get(uid, tid) {
  return byUser.get(uid)?.get(resolveTid(tid)) || null;
}

function all(uid) {
  return new Map(byUser.get(uid));
}

function set(uid, tid, score, now = Date.now()) {
  if (!OWNER_RE.test(uid) || !TID_RE.test(tid) || !validScore(score)) return null;
  tid = resolveTid(tid);
  const old = get(uid, tid);
  index(tid, uid, { s: score, ca: old?.ca ?? now, ua: now });
  save();
  changed(tid, uid);
  return get(uid, tid);
}

function remove(uid, tid) {
  if (!OWNER_RE.test(uid) || !TID_RE.test(tid)) return;
  tid = resolveTid(tid);
  if (!get(uid, tid)) return;
  index(tid, uid, null);
  save();
  changed(tid, uid);
}

onAliasLinked((alias, target) => {
  const sources = [...byTid.get(alias) || []];
  for (const [uid, rating] of sources) {
    const current = get(uid, target);
    if (!current || rating.ua > current.ua) index(target, uid, rating);
    index(alias, uid, null);
  }
  if (sources.length) {
    save();
    changed(target, null);
  }
});

function serverRating(tid, details = false) {
  let total = 0;
  let count = 0;
  let hiddenCount = 0;
  const voters = [];
  for (const [uid, rating] of byTid.get(resolveTid(tid)) || []) {
    const user = getUser(uid);
    if (user?.role === "denied") continue;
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
  const server = {};
  for (const tid of byTid.keys()) {
    const rating = serverRating(tid);
    if (rating.count) server[tid] = rating;
  }
  return {
    my: Object.fromEntries([...all(uid)].map(([tid, rating]) => [tid, rating.s])),
    server,
    prompted: prompted(uid)
  };
}

function detail(uid, tid) {
  tid = resolveTid(tid);
  return { tid, myRating: get(uid, tid)?.s ?? null, watched: watchedItem(uid, tid), serverRating: serverRating(tid, true) };
}

module.exports = { validScore, get, all, set, remove, serverRating, summary, detail, onChange, changed };

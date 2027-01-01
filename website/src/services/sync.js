"use strict";

const crypto = require("node:crypto");
const config = require("../config");
const stats = require("./stats");
const history = require("./history");
const { watchIdentity, roomFileEpisode } = require("./watch-titles");
const { kindOf, resolveTid } = require("./titles");
const { makeJsonWriter, readJsonFile } = require("../utils/json-writer");

// ---- Синхронизация просмотра по аккаунту Discord ---------------------------------------------------------------
// Что хранится у пользователя (u_<id>), чтобы ПК, телефон и ТВ продолжали с одного места:
//  - watch: прогресс файла, ключ "magnetId|path" (как watchKey в приложениях) -> { p: позиция, l: длина, a: когда смотрели };
//  - tracks: выбранные озвучка/субтитры, ключ "m<magnetId>" (фильм или сериал) или "*" (последний выбор вообще)
//    -> { au: дорожка, sp: субтитры ("__off__" — выключены), sc: файл озвучки рядом с фильмом (Android), a: когда выбрали }.
// У каждой записи ещё c — когда сервер её изменил (по нему клиенты берут «что нового с прошлого раза») и u — когда ею
// пользовались. Пользовались — записали её или смотрели этот фильм: прогресс фильма продлевает и его дорожки, и "*".
// Запись, которой не пользовались SYNC_IDLE_DAYS дней (10), удаляется. Раздача удалена из AllDebrid — её записи тоже.
// Удаления клиентам не рассылаются: у них остаётся своё, сервер просто перестаёт это хранить.
const OWNER_RE = /^u_\d{1,25}$/;
const WATCH_KEY_RE = /^(\d{1,20})\|.{1,600}$/s;
const TRACK_KEY_RE = /^(?:\*|m(\d{1,20}))$/;
const MAX_WATCH = 3000;
const MAX_TRACKS = 1000;
const MAX_CLOCK_PAIRS = 200;
const MAX_USERS = 2000;
const MAX_BATCH = 500; // записей одного вида в одном запросе
const MAX_CLOCK_SKEW_MS = 10 * 60_000;
const MAX_CLOCK_PAIR_SPAN_MS = 1_800_000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;

const idleMs = () => config.SYNC_IDLE_DAYS * 24 * 3600 * 1000;

const users = new Map(); // owner -> { w: Map(key -> entry), t: Map(key -> entry) }

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function text(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string") return undefined; // не строка — запись некорректна
  // Управляющие символы (кроме таба) — мусор: клиенты кладут это в свои файлы настроек
  return v.length <= 300 && !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(v) ? v : undefined;
}

function load() {
  try {
    const saved = readJsonFile(config.SYNC_FILE);
    for (const [owner, data] of Object.entries(saved || {})) {
      if (!OWNER_RE.test(owner) || !data || typeof data !== "object") continue;
      const w = new Map();
      const t = new Map();
      const cp = new Map();
      for (const [k, e] of Object.entries(data.w || {})) if (WATCH_KEY_RE.test(k) && e && num(e.u) !== null) w.set(k, e);
      for (const [k, e] of Object.entries(data.t || {})) if (TRACK_KEY_RE.test(k) && e && num(e.u) !== null) t.set(k, e);
      for (const [k, e] of Object.entries(data.cp || {})) if (typeof k === "string" && k.length <= 64 && e && num(e.u) !== null) cp.set(k, e);
      if (w.size || t.size || cp.size) {
        const d = { w, t, cp, u: 0 };
        d.u = lastUse(d);
        users.set(owner, d);
      }
    }
    // Выстраиваем LRU-порядок по возрастанию времени использования
    const sorted = [...users.entries()].sort((a, b) => a[1].u - b[1].u);
    users.clear();
    for (const [k, v] of sorted) users.set(k, v);
  } catch {}
}
load();

const persist = makeJsonWriter(
  config.SYNC_FILE,
  () => Object.fromEntries([...users].map(([o, d]) => [o, {
    w: Object.fromEntries(d.w),
    t: Object.fromEntries(d.t),
    ...(d.cp?.size ? { cp: Object.fromEntries(d.cp) } : {})
  }])),
  3000
);

function bucket(owner, create, now = Date.now()) {
  let d = users.get(owner);
  if (!d && create) {
    if (users.size >= MAX_USERS) {
      const oldestKey = users.keys().next().value;
      if (oldestKey !== undefined) users.delete(oldestKey);
    }
    d = { w: new Map(), t: new Map(), cp: new Map(), u: now };
    users.set(owner, d);
  } else if (d && create) {
    d.cp ||= new Map();
    d.u = Math.max(d.u || 0, now);
    users.delete(owner);
    users.set(owner, d);
  }
  return d || null;
}

function lastUse(d) {
  let at = 0;
  for (const e of d.w.values()) if (e.u > at) at = e.u;
  for (const e of d.t.values()) if (e.u > at) at = e.u;
  if (d.cp) for (const e of d.cp.values()) if (e.u > at) at = e.u;
  return at;
}

// Больше лимита — уходят записи, которыми дольше всего не пользовались
function trim(map, max) {
  if (map.size <= max) return;
  const order = [...map].sort((a, b) => a[1].u - b[1].u);
  for (const [k] of order.slice(0, map.size - max)) map.delete(k);
}

function touch(d, key, now) {
  const e = d.t.get(key);
  if (e) e.u = now;
}

function clockPairId(key, anchor, watch) {
  return crypto.createHash("sha256").update(JSON.stringify([
    key,
    num(anchor.at), num(anchor.pos),
    typeof anchor.playbackPos === "number" ? num(anchor.playbackPos) : null,
    num(anchor.len) ?? 0,
    anchor.seek === true,
    num(watch.at), num(watch.pos),
    typeof watch.playbackPos === "number" ? num(watch.playbackPos) : null,
    num(watch.len) ?? 0
  ])).digest("hex").slice(0, 24);
}

function clockChainId(key, chain) {
  if (chain.length === 2) return clockPairId(key, chain[0].it, chain[1].it);
  return crypto.createHash("sha256").update(JSON.stringify([
    key,
    ...chain.map(({ it, anchor }) => [
      anchor,
      it?.progress === true,
      it?.seek === true,
      num(it.at),
      num(it.pos),
      typeof it.playbackPos === "number" ? num(it.playbackPos) : null,
      num(it.len) ?? 0,
      num(it.seq)
    ])
  ])).digest("hex").slice(0, 24);
}

function orderClockChain(anchors, watchEv) {
  const chain = [...anchors, watchEv];
  chain.sort((a, b) => {
    const atDiff = num(a.it.at) - num(b.it.at);
    if (atDiff !== 0) return atDiff;
    const sa = num(a.it?.seq);
    const sb = num(b.it?.seq);
    if (sa !== null && sb !== null && sa !== sb) return sa - sb;
    return Number(!a.anchor) - Number(!b.anchor);
  });
  if (chain[chain.length - 1] !== watchEv) return null;
  for (let i = 0; i < chain.length - 1; i++) {
    const a = chain[i];
    const b = chain[i + 1];
    const atA = num(a.it.at);
    const atB = num(b.it.at);
    if (atA < atB) continue;
    const sa = num(a.it?.seq);
    const sb = num(b.it?.seq);
    // Equal timestamps are only unambiguous when strictly ordered by seq.
    if (atA === atB && sa !== null && sb !== null && sa < sb) continue;
    return null;
  }
  return chain;
}

function cidOf(it) {
  if (typeof it?.cid === "string" && it.cid.trim()) return it.cid.trim().slice(0, 200);
  if (typeof it?.canonical_id === "string" && it.canonical_id.trim()) return it.canonical_id.trim().slice(0, 200);
  return null;
}

/**
 * Принять записи клиента. watchAnchors задают точку отсчёта истории, seek отмечает явную перемотку.
 * Побеждает запись с более поздним `at` (время клиента, но не позже, чем сейчас на сервере). Старше срока — не принимаются.
 * Возвращает { watch, tracks } — сколько записей принято.
 */
function apply(owner, body, now = Date.now(), meta) {
  if (!OWNER_RE.test(String(owner || ""))) return { watch: 0, tracks: 0 };
  const watch = Array.isArray(body?.watch) ? body.watch.slice(0, MAX_BATCH) : [];
  const watchAnchors = Array.isArray(body?.watchAnchors) ? body.watchAnchors.slice(0, MAX_BATCH) : [];
  const tracks = Array.isArray(body?.tracks) ? body.tracks.slice(0, MAX_BATCH) : [];
  if (!watch.length && !watchAnchors.length && !tracks.length) return { watch: 0, tracks: 0 };
  const d = bucket(owner, true, now);
  const oldest = now - idleMs();
  let nw = 0;
  let nt = 0;
  for (const it of tracks) {
    const key = typeof it?.key === "string" ? it.key : "";
    let at = num(it?.at);
    const au = text(it?.audio);
    const sp = text(it?.spu);
    const sc = text(it?.sidecar);
    const qv = text(it?.quality ?? it?.qv);
    const rawCid = key === "*" ? null : cidOf(it);
    if (!TRACK_KEY_RE.test(key) || at === null || au === undefined || sp === undefined || sc === undefined || qv === undefined) continue;
    if (au === null && sp === null && sc === null && qv === null) continue;
    at = Math.min(at, now);
    if (at < oldest) continue;
    const old = d.t.get(key);
    if (old && old.a > at) continue;
    // Поле, которое клиент не прислал, остаётся прежним: ПК не знает о файле озвучки, Android — о субтитрах, выбранных на ПК
    d.t.set(key, {
      au: au ?? old?.au ?? null,
      sp: sp ?? old?.sp ?? null,
      sc: sc ?? old?.sc ?? null,
      qv: qv ?? old?.qv ?? null,
      cid: key === "*" ? null : (rawCid ?? old?.cid ?? null),
      a: at,
      c: now,
      u: now
    });
    if (stats.canRecord(owner) && rawCid) stats.identify({ magnetId: key.slice(1), cid: rawCid });
    nt++;
  }

  // A6: Normalize an unambiguous fast-clock anchor -> watch pair before sorting and freshness checks.
  const rawEvents = [
    ...watchAnchors.map(it => ({ it, anchor: true })),
    ...watch.map(it => ({ it, anchor: false }))
  ];
  const byKey = new Map();
  for (const ev of rawEvents) {
    const key = typeof ev.it?.key === "string" ? ev.it.key : "";
    const pos = num(ev.it?.pos);
    const at = num(ev.it?.at);
    if (!WATCH_KEY_RE.test(key) || pos === null || at === null || (ev.anchor && at <= 0)) continue;
    let group = byKey.get(key);
    if (!group) {
      group = { anchors: [], watches: [] };
      byKey.set(key, group);
    }
    if (ev.anchor) group.anchors.push(ev);
    else group.watches.push(ev);
  }
  const skippedEvents = new Set();
  const normalizedAt = new Map();
  const noCreditEvents = new Set();
  const acceptedClockPairs = new Map();
  for (const [key, group] of byKey) {
    if (group.anchors.length >= 1 && group.watches.length === 1) {
      const wEv = group.watches[0];
      const allInGroup = [...group.anchors, wEv];
      const anyFuture = allInGroup.some(ev => num(ev.it?.at) > now);
      if (allInGroup.some(ev => ev.it?.mirrored === true)) {
        if (anyFuture) {
          for (const aEv of group.anchors) skippedEvents.add(aEv);
          noCreditEvents.add(wEv);
        }
        continue;
      }
      const chain = orderClockChain(group.anchors, wEv);
      if (!chain) {
        if (anyFuture) {
          for (const aEv of group.anchors) skippedEvents.add(aEv);
          noCreditEvents.add(wEv);
        }
        continue;
      }
      const pairId = clockChainId(key, chain);
      if (d.cp.has(pairId)) {
        for (const ev of chain) skippedEvents.add(ev);
        continue;
      }
      if (!anyFuture) continue;
      const rawFirst = num(chain[0].it.at);
      const rawLast = num(wEv.it.at);
      const span = rawLast - rawFirst;
      const shift = rawLast - now;
      if (rawLast <= now || rawFirst >= rawLast || span > MAX_CLOCK_PAIR_SPAN_MS || shift <= 0 || shift > MAX_CLOCK_SKEW_MS) {
        // Invalid future chain: handle conservatively without crediting a restored interval.
        for (const aEv of group.anchors) skippedEvents.add(aEv);
        noCreditEvents.add(wEv);
        continue;
      }
      const normFirst = rawFirst - shift;
      const normW = now;
      if (normFirst < oldest) {
        for (const aEv of group.anchors) skippedEvents.add(aEv);
        noCreditEvents.add(wEv);
        continue;
      }
      const old = d.w.get(key);
      const cid = cidOf(wEv.it) || group.anchors.map(a => cidOf(a.it)).find(Boolean) || old?.cid || null;
      const identity = watchIdentity(key, cid);
      const dev = stats.normalizeDevice(meta?.dev);
      const conflict = Boolean(old && old.a >= normFirst)
        || stats.clockConflict(owner, key, normFirst, { dev, cid, tid: identity.tid, s: identity.s, e: identity.e })
        || history.clockConflict(owner, key, normFirst, identity);
      if (conflict) {
        // Do not apply anchors or bridge from old/session; let watch update progress by normal freshness.
        for (const aEv of group.anchors) skippedEvents.add(aEv);
        normalizedAt.set(wEv, normW);
        noCreditEvents.add(wEv);
        continue;
      }
      for (const ev of chain) normalizedAt.set(ev, num(ev.it.at) - shift);
      acceptedClockPairs.set(wEv, { pairId, a: normW, u: now });
      continue;
    }
    // Single future records or ambiguous multi-event groups for the same key: conservative handling.
    for (const ev of [...group.anchors, ...group.watches]) {
      const rawAt = num(ev.it?.at);
      if (rawAt !== null && rawAt > now) {
        if (ev.anchor) skippedEvents.add(ev);
        else noCreditEvents.add(ev);
      }
    }
  }

  // An anchor for a seek can be newer than playback already queued for upload.
  const events = rawEvents
    .filter(ev => !skippedEvents.has(ev))
    .sort((a, b) => {
      const atDiff = (normalizedAt.get(a) ?? num(a.it?.at) ?? 0) - (normalizedAt.get(b) ?? num(b.it?.at) ?? 0);
      if (atDiff !== 0) return atDiff;
      const sa = num(a.it?.seq);
      const sb = num(b.it?.seq);
      if (sa !== null && sb !== null && sa !== sb) return sa - sb;
      return Number(a.it?.mirrored === true) - Number(b.it?.mirrored === true);
    });
  d.ci = null;
  for (const ev of events) {
    const { it, anchor } = ev;
    const isProgressBoundary = anchor && it?.progress === true;
    const isAnchor = anchor && !isProgressBoundary;
    const key = typeof it?.key === "string" ? it.key : "";
    const m = WATCH_KEY_RE.exec(key);
    const pos = num(it?.pos);
    const len = num(it?.len) ?? 0;
    let at = normalizedAt.has(ev) ? normalizedAt.get(ev) : num(it?.at);
    if (!m || pos === null || at === null || isAnchor && at <= 0) continue;
    at = Math.min(at, now);
    if (at < oldest) continue;
    const old = d.w.get(key);
    if (!isProgressBoundary && old && (old.a > at || ((old.reset || isAnchor) && old.a === at))) continue;
    const cid = cidOf(it);
    const next = { p: pos, l: len, a: at, c: now, u: now, ...(cid ? { cid } : (old?.cid ? { cid: old.cid } : {})) };
    if (typeof it.playbackPos === "number") {
      const playbackPos = num(it.playbackPos);
      if (playbackPos !== null && playbackPos <= pos) next.playbackPos = playbackPos;
    }
    if (it.mirrored === true) next.mirrored = true;
    const dev = stats.normalizeDevice(meta?.dev);
    if (dev) next.dev = dev;
    const identity = watchIdentity(key, next.cid);
    const noCredit = noCreditEvents.has(ev);
    const subState = stats.normalizeSubState(it?.subState);
    const seq = num(it?.seq);
    if (isAnchor) {
      next.anchor = true;
      if (it.seek === true) next.seek = true;
    } else if (!isProgressBoundary) {
      next.tid = resolveTid(identity.tid);
      d.w.set(key, next);
      d.ci = null;
      const clockPair = acceptedClockPairs.get(ev);
      if (clockPair) d.cp.set(clockPair.pairId, { a: clockPair.a, u: clockPair.u });
    }
    if (!isProgressBoundary) {
      history.onWatchProgress(owner, key, old, next, identity, noCredit ? { noCredit: true } : undefined);
    }
    if (stats.canRecord(owner)) {
      stats.onWatchProgress(owner, key, old, next, getTracks(owner, "m" + m[1], next.cid),
        {
          ...meta,
          tid: identity.tid,
          s: identity.s,
          e: identity.e,
          ...(noCredit ? { noCredit: true } : {}),
          ...(subState ? { subState } : {}),
          ...(seq !== null ? { seq } : {})
        });
    }
    if (anchor) continue;
    touch(d, "m" + m[1], now);
    touch(d, "*", now);
    nw++;
  }
  trim(d.w, MAX_WATCH);
  trim(d.t, MAX_TRACKS);
  trim(d.cp, MAX_CLOCK_PAIRS);
  d.ci = null;
  if (!d.w.size && !d.t.size && !d.cp.size) users.delete(owner);
  if (nw || nt) persist();
  return { watch: nw, tracks: nt };
}

/** Записи, изменённые на сервере не раньше since (0 — все). Клиент запоминает `now` и шлёт его в следующий раз. */
function changesSince(owner, since = 0, now = Date.now()) {
  const out = { now, watch: [], tracks: [] };
  const d = OWNER_RE.test(String(owner || "")) ? users.get(owner) : null;
  if (!d) return out;
  const from = num(since) ?? 0;
  for (const [key, e] of d.w) {
    if (e.c >= from) {
      const w = { key, pos: e.p, len: e.l, at: e.a };
      if (e.cid) w.cid = e.cid;
      out.watch.push(w);
    }
  }
  for (const [key, e] of d.t) {
    if (e.c >= from) {
      const entry = { key, audio: e.au ?? null, spu: e.sp ?? null, sidecar: e.sc ?? null, at: e.a };
      if (e.qv) entry.quality = e.qv;
      if (e.cid) entry.cid = e.cid;
      out.tracks.push(entry);
    }
  }
  return out;
}

/** Ключ дорожек для файла "<magnetId>|<путь>": дорожки хранятся на раздачу ("m<magnetId>"). */
function trackKeyFor(key) {
  return key && /^\d+\|/.test(key) ? "m" + key.split("|")[0] : key;
}

// Самая свежая запись на каждый canonical_id (прогресс и дорожки отдельно). Строится по требованию и сбрасывается
// при любом изменении, поэтому поиск по cid — O(1), а не обход всех записей пользователя при каждом запросе.
function cidIndex(d) {
  if (d.ci) return d.ci;
  const w = new Map();
  const t = new Map();
  for (const [k, e] of d.w) if (e.cid && !(w.get(e.cid)?.e.a >= e.a)) w.set(e.cid, { k, e });
  for (const [k, e] of d.t) if (k !== "*" && e.cid && !(t.get(e.cid)?.e.a >= e.a)) t.set(e.cid, { k, e });
  d.ci = { w, t };
  return d.ci;
}

const trackOut = (key, e) => ({ key, audio: e.au ?? null, spu: e.sp ?? null, sidecar: e.sc ?? null, quality: e.qv ?? null, cid: e.cid ?? null, at: e.a });

/** Дорожки: сначала по key, если нет — запись с тем же canonical_id (самая свежая). */
function getTracks(owner, key, canonicalId = null) {
  const d = OWNER_RE.test(String(owner || "")) ? users.get(owner) : null;
  if (!d) return null;
  if (key && d.t.has(key)) return trackOut(key, d.t.get(key));
  const hit = canonicalId ? cidIndex(d).t.get(canonicalId) : null;
  return hit ? trackOut(hit.k, hit.e) : null;
}

/** Прогресс просмотра: сначала по fileKey, если нет — запись с тем же canonical_id (самая свежая). */
function getProgress(owner, fileKey, canonicalId = null) {
  const d = OWNER_RE.test(String(owner || "")) ? users.get(owner) : null;
  if (!d) return null;
  const out = (k, e) => ({ key: k, pos: e.p, len: e.l, at: e.a, cid: e.cid || null });
  if (fileKey && d.w.has(fileKey)) return out(fileKey, d.w.get(fileKey));
  if (!canonicalId) return null;
  const episode = fileKey ? roomFileEpisode(fileKey, canonicalId) : null;
  if (episode) {
    const season = episode.season ?? 1;
    let best;
    for (const [key, entry] of d.w) {
      if (entry.cid !== canonicalId || best?.at >= entry.a) continue;
      const candidate = roomFileEpisode(key, entry.cid);
      if (candidate?.episode === episode.episode && (candidate.season ?? 1) === season)
        best = out(key, entry);
    }
    return best || null;
  }
  if (canonicalId.startsWith("s:") || kindOf("cid:" + canonicalId) === "tv") return null;
  const hit = cidIndex(d).w.get(canonicalId);
  return hit ? out(hit.k, hit.e) : null;
}

/** Прогресс и дорожки по key/cid одним ответом (query: key, cid, track_key). */
function lookup(owner, q = {}) {
  const key = typeof q.key === "string" ? q.key : null;
  const cid = typeof q.cid === "string" ? q.cid : null;
  const trackKey = typeof q.track_key === "string" ? q.track_key : trackKeyFor(key);
  return { progress: getProgress(owner, key, cid), trackChoice: getTracks(owner, trackKey, cid) };
}

// Keep a newer zero position so already synced clients can replace their local
// resume markers and older pushes cannot restore a position after unmarking.
function resetWatch(owner, tid, fileKey, season, episode, at = Date.now(), cid = null, len = 0) {
  const hasFile = typeof fileKey === "string" && WATCH_KEY_RE.test(fileKey);
  const data = users.get(owner) || (hasFile ? bucket(owner, true, at) : null);
  if (!data) return;
  const { roomFileTid } = require("./watch-titles");
  let updated = false;
  for (const [key, value] of data.w) {
    const sameFile = key === fileKey;
    if (!sameFile && roomFileTid({ key, canonical_id: value.cid }) !== tid) continue;
    if (!sameFile && episode != null) {
      const unit = roomFileEpisode(key, value.cid, tid);
      if (unit?.episode !== episode || (unit.season ?? 1) !== (season ?? 1)) continue;
    }
    Object.assign(value, { p: 0, a: at, c: at, u: at, reset: true });
    delete value.playbackPos;
    delete value.mirrored;
    delete value.dev;
    updated = true;
  }
  if (hasFile && !data.w.has(fileKey)) {
    data.w.set(fileKey, { p: 0, l: len, a: at, c: at, u: at, cid, tid, reset: true });
    trim(data.w, MAX_WATCH);
    updated = true;
  }
  if (updated) {
    bucket(owner, true, at);
    data.ci = null;
    persist();
  }
}

/** Удалить всё, чем не пользовались дольше срока. Возвращает, сколько записей удалено. */
function sweep(now = Date.now()) {
  const oldest = now - idleMs();
  let n = 0;
  for (const [owner, d] of users) {
    for (const map of [d.w, d.t, ...(d.cp ? [d.cp] : [])]) {
      for (const [k, e] of map) {
        if (!(e.u >= oldest)) { map.delete(k); n++; d.ci = null; }
      }
    }
    if (!d.w.size && !d.t.size && !d.cp?.size) users.delete(owner);
  }
  if (n) persist();
  return n;
}

/** Раздачи больше нет: её прогресс и дорожки не нужны никому. */
function dropMagnet(id) {
  const key = String(id ?? "");
  if (!/^\d{1,20}$/.test(key)) return;
  const prefix = key + "|";
  let changed = false;
  for (const [owner, d] of users) {
    for (const k of d.w.keys()) if (k.startsWith(prefix)) { d.w.delete(k); changed = true; }
    if (d.t.delete("m" + key)) changed = true;
    if (changed) d.ci = null;
    if (!d.w.size && !d.t.size && !d.cp?.size) users.delete(owner);
  }
  if (changed) persist();
}

/** Только для тестов. */
function _reset() {
  users.clear();
}

sweep();
setInterval(() => sweep(), SWEEP_EVERY_MS).unref();

module.exports = {
  apply,
  changesSince,
  getProgress,
  getTracks,
  lookup,
  sweep,
  resetWatch,
  dropMagnet,
  OWNER_RE,
  _reset
};

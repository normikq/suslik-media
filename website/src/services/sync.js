"use strict";

const fs = require("fs");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");

// ---- Синхронизация просмотра по аккаунту Discord ---------------------------------------------------------------
// Что хранится у пользователя (u_<id>), чтобы ПК, телефон и ТВ продолжали с одного места:
//  - watch: прогресс файла, ключ "magnetId|path" (как watchKey в приложениях) -> { p: позиция, l: длина, a: когда смотрели };
//  - tracks: выбранные озвучка/субтитры, ключ "m<magnetId>" (фильм или сериал) или "*" (последний выбор вообще)
//    -> { au: дорожка, sp: субтитры ("__off__" — выключены), sc: файл озвучки рядом с фильмом (Android), a: когда выбрали }.
// У каждой записи ещё c — когда сервер её изменил (по нему клиенты берут «что нового с прошлого раза») и u — когда ею
// пользовались. Пользовались — записали её или смотрели этот фильм: прогресс фильма продлевает и его дорожки, и "*".
// Запись, которой не пользовались SYNC_IDLE_DAYS дней (10), удаляется. Раздача удалена из AllDebrid — её записи тоже.
// Исключение — записи каталога с готовым видео (services/cards.js, docs/HLS.md §21): ни срок, ни удаление из облака
// их прогресс не стирают, а одно место у сайта (id записи) и приложений (id раздачи) пишется под обоими ключами.
// Удаления клиентам не рассылаются: у них остаётся своё, сервер просто перестаёт это хранить.
const OWNER_RE = /^u_\d{1,25}$/;
const WATCH_KEY_RE = /^(\d{1,20})\|.{1,600}$/s;
const TRACK_KEY_RE = /^(?:\*|m(\d{1,20}))$/;
const MAX_WATCH = 3000;
const MAX_TRACKS = 1000;
const MAX_USERS = 2000;
const MAX_BATCH = 500; // записей одного вида в одном запросе
const SWEEP_EVERY_MS = 60 * 60 * 1000;

// require внутри: cards сам зависит от этого модуля
const catalogue = () => (config.HLS_ENABLED ? require("./cards") : null);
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
    const saved = JSON.parse(fs.readFileSync(config.SYNC_FILE, "utf8"));
    for (const [owner, data] of Object.entries(saved || {})) {
      if (!OWNER_RE.test(owner) || !data || typeof data !== "object") continue;
      const w = new Map();
      const t = new Map();
      for (const [k, e] of Object.entries(data.w || {})) if (WATCH_KEY_RE.test(k) && e && num(e.u) !== null) w.set(k, e);
      for (const [k, e] of Object.entries(data.t || {})) if (TRACK_KEY_RE.test(k) && e && num(e.u) !== null) t.set(k, e);
      if (w.size || t.size) {
        const d = { w, t, u: 0 };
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
  () => Object.fromEntries([...users].map(([o, d]) => [o, { w: Object.fromEntries(d.w), t: Object.fromEntries(d.t) }])),
  3000
);

function bucket(owner, create, now = Date.now()) {
  let d = users.get(owner);
  if (!d && create) {
    if (users.size >= MAX_USERS) {
      const oldestKey = users.keys().next().value;
      if (oldestKey !== undefined) users.delete(oldestKey);
    }
    d = { w: new Map(), t: new Map(), u: now };
    users.set(owner, d);
  } else if (d && create) {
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

/**
 * Принять записи клиента. body: { watch: [{ key, pos, len, at }], tracks: [{ key, audio, spu, sidecar, at }] }.
 * Побеждает запись с более поздним `at` (время клиента, но не позже, чем сейчас на сервере). Старше срока — не принимаются.
 * Возвращает { watch, tracks } — сколько записей принято.
 */
function apply(owner, body, now = Date.now()) {
  if (!OWNER_RE.test(String(owner || ""))) return { watch: 0, tracks: 0 };
  const watch = Array.isArray(body?.watch) ? body.watch.slice(0, MAX_BATCH) : [];
  const tracks = Array.isArray(body?.tracks) ? body.tracks.slice(0, MAX_BATCH) : [];
  if (!watch.length && !tracks.length) return { watch: 0, tracks: 0 };
  const d = bucket(owner, true, now);
  const oldest = now - idleMs();
  let nw = 0;
  let nt = 0;
  const cards = catalogue();
  for (const it of watch) {
    const key = typeof it?.key === "string" ? it.key : "";
    const m = WATCH_KEY_RE.exec(key);
    const pos = num(it?.pos);
    const len = num(it?.len) ?? 0;
    let at = num(it?.at);
    if (!m || pos === null || at === null) continue;
    at = Math.min(at, now);
    if (at < oldest) continue;
    const old = d.w.get(key);
    if (old && old.a > at) continue;
    const cid = typeof it?.cid === "string" && it.cid.trim() ? it.cid.trim().slice(0, 200) : (typeof it?.canonical_id === "string" ? it.canonical_id.trim().slice(0, 200) : null);
    d.w.set(key, { p: pos, l: len, a: at, c: now, u: now, ...(cid ? { cid } : (old?.cid ? { cid: old.cid } : {})) });
    if (cards) {
      for (const other of cards.progressKeys(m[1], key.slice(m[1].length + 1))) {
        const seen = d.w.get(other);
        if (WATCH_KEY_RE.test(other) && !(seen && seen.a > at)) d.w.set(other, { ...d.w.get(key) });
      }
    }
    touch(d, "m" + m[1], now);
    touch(d, "*", now);
    nw++;
  }
  for (const it of tracks) {
    const key = typeof it?.key === "string" ? it.key : "";
    let at = num(it?.at);
    const au = text(it?.audio);
    const sp = text(it?.spu);
    const sc = text(it?.sidecar);
    const qv = text(it?.quality ?? it?.qv);
    const rawCid = key === "*" ? null : (typeof it?.cid === "string" && it.cid.trim() ? it.cid.trim().slice(0, 200) : (typeof it?.canonical_id === "string" && it.canonical_id.trim() ? it.canonical_id.trim().slice(0, 200) : null));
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
    if (cards && key !== "*") {
      for (const other of cards.trackKeys(key.slice(1))) {
        const seen = d.t.get(other);
        if (!(seen && seen.a > at)) d.t.set(other, { ...d.t.get(key) });
      }
    }
    nt++;
  }
  trim(d.w, MAX_WATCH);
  trim(d.t, MAX_TRACKS);
  d.ci = null;
  if (!d.w.size && !d.t.size) users.delete(owner);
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
  return key && /^d+|/.test(key) ? "m" + key.split("|")[0] : key;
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
  const hit = canonicalId ? cidIndex(d).w.get(canonicalId) : null;
  return hit ? out(hit.k, hit.e) : null;
}

/** Прогресс и дорожки по key/cid одним ответом (query: key, cid, track_key). */
function lookup(owner, q = {}) {
  const key = typeof q.key === "string" ? q.key : null;
  const cid = typeof q.cid === "string" ? q.cid : null;
  const trackKey = typeof q.track_key === "string" ? q.track_key : trackKeyFor(key);
  return { progress: getProgress(owner, key, cid), trackChoice: getTracks(owner, trackKey, cid) };
}

/** Удалить всё, чем не пользовались дольше срока. Возвращает, сколько записей удалено. */
function sweep(now = Date.now()) {
  const oldest = now - idleMs();
  const cards = catalogue();
  const held = new Map(); // id → держит ли его запись каталога
  const kept = k => {
    if (!cards || k === "*") return false;
    const id = k.startsWith("m") ? k.slice(1) : k.slice(0, k.indexOf("|"));
    if (!held.has(id)) held.set(id, cards.retains(id));
    return held.get(id);
  };
  let n = 0;
  for (const [owner, d] of users) {
    for (const map of [d.w, d.t]) {
      for (const [k, e] of map) {
        if (!(e.u >= oldest) && !kept(k)) { map.delete(k); n++; d.ci = null; }
      }
    }
    if (!d.w.size && !d.t.size) users.delete(owner);
  }
  if (n) persist();
  return n;
}

/**
 * Одно место под несколькими ключами: самая поздняя запись из from — всем to. groups — просмотр, tracks — дорожки.
 * Повтор ничего не меняет; клиенты получают изменённое как обычно (по c).
 */
function unify(groups, tracks = [], now = Date.now()) {
  let any = false;
  const same = (a, b) => JSON.stringify({ ...a, c: 0, u: 0 }) === JSON.stringify({ ...b, c: 0, u: 0 });
  for (const d of users.values()) {
    let touched = false;
    for (const [map, list] of [[d.w, groups], [d.t, tracks]]) {
      for (const { from, to } of list) {
        let last = null;
        for (const k of from) {
          const e = map.get(k);
          if (e && (!last || e.a > last.a)) last = e;
        }
        if (!last) continue;
        for (const k of to) {
          const old = map.get(k);
          if (old && same(old, last)) continue;
          map.set(k, { ...last, c: now });
          touched = true;
        }
      }
    }
    if (touched) {
      d.ci = null;
      any = true;
    }
  }
  if (any) persist();
}

/** Записи просмотра переезжают: [[откуда, куда]]. Все пары — от исходного состояния: один ключ может уйти в два места. */
function move(pairs, now = Date.now()) {
  let any = false;
  for (const d of users.values()) {
    const found = pairs.map(([from, to]) => ({ from, to, e: d.w.get(from) })).filter(x => x.e && x.from !== x.to);
    if (!found.length) continue;
    for (const x of found) d.w.delete(x.from);
    for (const x of found) {
      const old = d.w.get(x.to);
      if (!(old && old.a > x.e.a)) d.w.set(x.to, { ...x.e, c: now });
    }
    d.ci = null;
    any = true;
  }
  if (any) persist();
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
    if (!d.w.size && !d.t.size) users.delete(owner);
  }
  if (changed) persist();
}

/** Только для тестов. */
function _reset() {
  users.clear();
}

// С каталогом первая чистка — после загрузки модулей: до неё не известно, что он держит
if (config.HLS_ENABLED) setImmediate(() => sweep()).unref();
else sweep();
setInterval(() => sweep(), SWEEP_EVERY_MS).unref();

module.exports = {
  apply,
  changesSince,
  getProgress,
  getTracks,
  lookup,
  sweep,
  dropMagnet,
  unify,
  move,
  OWNER_RE,
  _reset
};

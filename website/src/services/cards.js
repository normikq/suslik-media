"use strict";

// Постоянные карточки сайта по infohash (docs/HLS.md §21): жизнь карточки.
//
//   карточка (постоянный id)  ← прогресс, избранное, полка, /watch/<id>
//    ├─ раздачи: infohash A, B, C…  ← ссылки провайдера {провайдер, id} заменяемы
//    └─ файлы: отпечаток + серия    ← что лежит на CDN и в архиве
//
// Облако только отмечает, есть ли раздача сейчас: пустой, частичный или ошибочный ответ ничего не удаляет.
// Что показать — card-view.js, обновления и слияния — card-updates.js, записи — card-store.js.

const config = require("../config");
const assets = require("./hls-store");
const hls = require("./hls");
const db = require("./card-store");
const updates = require("./card-updates");

const AD = "alldebrid";
const WAS = "was"; // ссылка, чей id провайдер выдал заново другой раздаче
const REF_RE = /^\d{1,20}$/;
const MKA_RE = /\.mka$/i;
const B32 = "abcdefghijklmnopqrstuvwxyz234567";

let ready = false;
let useDisk = true;
let settledRev = -1;
let settledHlsRev = -1;
let verifiedRev = -1;
let verifiedHlsRev = -1;
let settleSoon = null;
let seenFiles = new Map(); // ref → файлы последнего списка облака (ссылки для сверки, только в памяти)
let migration = null;

// ---- infohash ----

function plainHash(value) {
  let h = String(value).trim().toLowerCase();
  if (/^1220[0-9a-f]{64}$/.test(h)) h = h.slice(4); // multihash v2
  if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(h)) return /^0+$/.test(h) ? null : h;
  if (!/^[a-z2-7]{32}$/.test(h)) return null;
  let bits = 0;
  let n = 0;
  let hex = "";
  for (const ch of h) {
    n = (n << 5) | B32.indexOf(ch);
    bits += 5;
    while (bits >= 4) {
      bits -= 4;
      hex += ((n >> bits) & 15).toString(16);
    }
    n &= (1 << bits) - 1;
  }
  return hex;
}

/** infohash из hex, base32 или magnet → hex (v1 — 40, v2 — 64; у гибрида берётся v1). Не разобрать — null. */
function normHash(value) {
  if (typeof value !== "string" || !value || value.length > 10000) return null;
  if (!/^magnet:/i.test(value)) return plainHash(value);
  let v2 = null;
  for (const m of value.matchAll(/[?&]xt(?:\.\d+)?=urn(?::|%3a)bt([im])h(?::|%3a)([a-z0-9]+)/gi)) {
    const h = plainHash(m[2]);
    if (!h) continue;
    if (m[1].toLowerCase() === "i") return h;
    v2 = h;
  }
  return v2;
}

// ---- Файлы ----

const isFileItem = f => f && typeof f.path === "string" && f.path && f.path.length <= 1000 && (f.type === undefined || f.type === "file");

/** Видео и .mka раздачи (остальное карточке не нужно). */
function relevantFiles(files) {
  if (!Array.isArray(files)) return [];
  return files.filter(f => isFileItem(f) && ((hls.isVideoPath ? hls.isVideoPath(f.path) : hls.videoFiles([f]).length > 0) || MKA_RE.test(f.path)))
    .map(f => ({ p: db.normPath(f.path), s: Number.isSafeInteger(Number(f.size)) && Number(f.size) > 0 ? Number(f.size) : 0 }));
}

const rootOf = path => {
  const parts = db.normPath(path).split("/").filter(Boolean);
  return (parts.length > 1 ? parts[0] : String(parts[0] || "").replace(/\.[a-z0-9]{1,6}$/i, "")).slice(0, 300);
};

/** Дописать файлы раздачи; путь у этой ссылки может быть другого вида. → записи новых файлов. */
function addFiles(r, list, ref = null) {
  if (!list.length) return [];
  const taken = new Set();
  const rest = [];
  let touched = false;
  for (const x of list) {
    const f = db.fileOf(r, x.p, ref);
    if (!f || taken.has(f)) {
      rest.push(x);
      continue;
    }
    taken.add(f);
    if (!f.s && x.s) {
      f.s = x.s;
      touched = true;
    }
  }
  let existingPaths = null;
  const added = [];
  const prepared = rest.length ? updates.prepareMatchFiles(r.files) : null;
  for (const x of rest) {
    const f = updates.matchFile(r.files, x.p, x.s, taken, prepared);
    if (f) {
      taken.add(f);
      if (ref !== null && db.pathAt(f, ref) !== x.p) (f.at ||= {})[ref] = x.p;
      if (!f.s && x.s) f.s = x.s;
      touched = true;
    } else {
      if (!existingPaths) existingPaths = new Set(r.files.map(y => y.p));
      if (!existingPaths.has(x.p)) {
        existingPaths.add(x.p);
        added.push({ p: x.p, s: x.s });
      }
    }
  }
  if (!added.length) {
    if (touched) db.changed(r);
    return added;
  }
  const c = db.card(r.card);
  // в карточке из нескольких раздач новый файл встаёт на место той же серии
  const before = c && db.releasesOf(c).length > 1 ? updates.places(c) : null;
  r.files.push(...added);
  db.changed(r);
  if (before) updates.placeNewFiles(r, added, before);
  if (ref !== null) freeSlots(r, String(ref), added);
  return added;
}

/**
 * id ссылки совпал с id записи — чужой или этой же (провайдер выдал id заново): приложение пишет место файла под
 * «id|путь», и тот же ключ не должен значить другое место записи. Такое место получает свой ключ, прогресс переносится.
 * files — файлы ссылки: новые или все, если ссылку получила уже известная раздача.
 */
function freeSlots(r, ref, files) {
  const owner = db.allCards().get(ref);
  if (!owner) return;
  const mine = new Map(files.map(f => [db.pathAt(f, ref), f]));
  const { list, byPath } = db.slots(owner);
  const used = new Set(byPath.keys());
  const moves = [];
  for (const slot of list) {
    const f = mine.get(slot.path);
    if (!f || slot.files.some(x => x.f === f)) continue;
    let path = `~${slot.files[0].r.k}/${slot.path}`;
    for (let i = 2; used.has(path); i++) path = `~${slot.files[0].r.k}.${i}/${slot.path}`;
    used.add(path);
    for (const x of slot.files) updates.setSlot(x.f, path);
    moves.push([`${ref}|${slot.path}`, `${ref}|${path}`]);
    db.changed();
  }
  if (moves.length) require("./sync").move(moves);
}

/** Файл теперь играет этот ассет; готовую версию версией, которой ещё нет, не подменяем. */
function adopt(r, f, hlsId, shift) {
  const sh = Number(shift) || 0;
  if (f.h === hlsId && (f.sh || 0) === sh) return false;
  if (f.h && f.h !== hlsId && db.playsFile(f) && db.rankOf(assets.getAsset(hlsId)) < 2) return false;
  f.h = hlsId;
  if (sh) f.sh = sh;
  else delete f.sh;
  db.changed();
  return true;
}

// ---- Начало, миграция ----

function init() {
  if (ready) return;
  if (useDisk) db.read();
  ready = true;
  migration = migrate();
  // прогресс и дорожки второго id той же раздачи — и под id записи (повтор ничего не меняет)
  for (const c of db.allCards().values()) if (db.idsOf(c).length > 1) updates.unifyProgress(c);
}

function treeFiles(ref) {
  try {
    return require("./alldebrid").treeCache.get(Number(ref)) || null;
  } catch {
    return null;
  }
}

function linkOfFile(ref, path) {
  for (const list of [seenFiles.get(String(ref)), treeFiles(ref)]) {
    const f = Array.isArray(list) ? list.find(x => x && x.sourceLink && db.normPath(x.path) === path) : null;
    if (f) return f.sourceLink;
  }
  return null;
}

const sourceOf = a => (a && a.source && typeof a.source.path === "string" && a.source.path ? a.source : null);

/**
 * Карточки из того, что есть: алиасы, кэш деревьев, осиротевшие ассеты (раздачу удалили раньше — по source). Повтор
 * ничего не меняет. Не хватает source — считается, не угадывается.
 */
function migrate() {
  const out = { aliases: 0, created: 0, recovered: 0, unresolved: [], duplicates: [], joined: 0, aliases_restored: 0 };
  const size0 = db.allReleases().size;

  const byAd = new Map();
  for (const [key, al] of assets.allAliases()) {
    const bar = key.indexOf("|");
    const ad = key.slice(0, bar);
    if (bar < 1 || bar === key.length - 1 || !REF_RE.test(ad) || !al) continue;
    if (!byAd.has(ad)) byAd.set(ad, []);
    byAd.get(ad).push([key.slice(bar + 1), al]);
  }
  const ads = [...byAd.keys()].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  for (const ad of ads) {
    const list = byAd.get(ad);
    let r = db.releaseOfRef(ad);
    if (!r) {
      let hash = null;
      for (const [path, al] of list) {
        const s = sourceOf(assets.getAsset(al.hls_id));
        if (s && String(s.ad_id) === ad && db.normPath(s.path) === path) hash = hash || normHash(s.hash);
      }
      r = db.releaseOfHash(hash) || db.createRelease({ wanted: ad, seed: hash || `${AD}:${ad}`, hash, name: rootOf(list[0][0]) });
      db.addLink(r, { p: AD, id: ad, ref: ad, on: null });
    }
    if (!r.full) {
      const tree = relevantFiles(treeFiles(ad));
      if (tree.length) {
        r.full = true;
        addFiles(r, tree, ad);
        r.size ||= tree.reduce((n, f) => n + f.s, 0);
        db.changed(r);
      }
    }
    for (const [path, al] of list) {
      out.aliases++;
      const a = assets.getAsset(al.hls_id);
      const s = sourceOf(a);
      const size = s && db.normPath(s.path) === path && (String(s.ad_id) === ad || (r.hash && normHash(s.hash) === r.hash)) ? Number(s.size) || 0 : 0;
      let f = db.fileOf(r, path, ad);
      if (!f) f = addFiles(r, [{ p: path, s: size }], ad)[0] || db.fileOf(r, path, ad);
      if (!f) continue;
      if (!f.s && size) {
        f.s = size;
        db.changed(r);
      }
      if (a) adopt(r, f, al.hls_id, al.shift_ms);
    }
  }

  const used = new Set();
  for (const r of db.allReleases().values()) for (const f of r.files) if (f.h) used.add(f.h);
  for (const [id, a] of assets.allAssets()) {
    if (used.has(id) || !db.keptAsset(a)) continue;
    const s = sourceOf(a);
    const hash = s ? normHash(s.hash) : null;
    const ad = s && REF_RE.test(String(s.ad_id ?? "")) ? String(s.ad_id) : null;
    if (!s || (!hash && !ad)) {
      out.unresolved.push(id);
      continue;
    }
    const path = db.normPath(s.path);
    const owner = ad ? db.releaseOfRef(ad) : null;
    let r = db.releaseOfHash(hash);
    if (!r && owner && (!hash || !owner.hash || owner.hash === hash)) r = owner;
    if (!r) r = db.createRelease({ wanted: owner ? null : ad, seed: hash || `${AD}:${ad}`, hash, name: rootOf(path) });
    if (ad && !db.byRef(ad)) {
      db.addLink(r, { p: AD, id: ad, ref: ad, on: null });
    } else if (!r.links.length) {
      const ref = db.mint(`ref:${hash || id}`);
      db.addLink(r, { p: WAS, id: ref, ref, on: false });
    }
    let f = db.fileOf(r, path);
    if (!f) f = addFiles(r, [{ p: path, s: Number(s.size) || 0 }])[0] || db.fileOf(r, path);
    if (!f || (f.h && db.playsFile(f))) {
      out.duplicates.push(id); // у этого файла уже есть готовая версия
      continue;
    }
    adopt(r, f, id, 0);
    if (!r.full) {
      r.size = r.files.reduce((n, x) => n + (x.s || 0), 0);
      db.changed(r);
    }
    used.add(id);
    out.recovered++;
  }

  // одна раздача, добавлявшаяся под двумя id без infohash: все готовые файлы — те же пути и те же ассеты
  const same = new Map();
  for (const r of db.allReleases().values()) {
    const bound = r.files.filter(f => f.h && db.playsFile(f));
    if (!bound.length) continue;
    const sig = bound.map(f => `${f.p}\n${f.h}`).sort().join("\n");
    if (!same.has(sig)) same.set(sig, []);
    same.get(sig).push(r);
  }
  for (const list of same.values()) {
    if (list.length < 2 || new Set(list.map(r => r.hash).filter(Boolean)).size > 1) continue;
    const sizes = new Map();
    if (!list.every(r => r.files.every(f => {
      if (!f.s) return true;
      if (sizes.has(f.p)) return sizes.get(f.p) === f.s;
      sizes.set(f.p, f.s);
      return true;
    }))) continue;
    const keep = list.find(r => r.hash) || list[0];
    for (const r of list) {
      if (r === keep) continue;
      updates.absorbRelease(keep, r);
      out.joined++;
    }
  }

  // после старого кода (откат) алиасов удалённых раздач нет — связь помнит сама карточка
  for (const r of db.allReleases().values()) {
    for (const f of r.files) {
      if (!f.h || !db.playsFile(f)) continue;
      for (const l of r.links) {
        if (db.releaseOfRef(l.ref) !== r || assets.getAlias(l.ref, db.pathAt(f, l.ref))) continue;
        assets.setAlias(l.ref, db.pathAt(f, l.ref), f.h, f.sh || 0);
        out.aliases_restored++;
      }
    }
  }
  out.created = db.allReleases().size - size0;
  if (out.recovered || out.unresolved.length) {
    console.log(`[cards] восстановлено версий без раздачи: ${out.recovered}, не хватает сведений: ${out.unresolved.length}`);
  }
  return out;
}

// ---- Список облака ----

/** id, который провайдер выдал заново другой раздаче: старая держит всё своё под новым внутренним id. */
function detach(r, link) {
  const old = link.ref;
  const ref = db.mint(`was:${link.p}:${link.id}:${r.k}`);
  const moved = [...assets.allAliases()].filter(([key]) => key.startsWith(`${old}|`));
  db.relinkLink(r, link, { p: WAS, id: ref, ref, on: false, gone: Date.now() });
  for (const f of r.files) {
    if (f.at && old in f.at) {
      f.at[ref] = f.at[old];
      delete f.at[old];
    }
  }
  for (const [key, al] of moved) {
    assets.setAlias(ref, key.slice(old.length + 1), al.hls_id, al.shift_ms || 0);
    assets.deleteAlias(key);
  }
  assets.deleteJobsOf(old);
  for (const [id, a] of [...assets.allAssets()]) {
    let touched = false;
    const mine = s => s && String(s.ad_id) === old;
    if (mine(a.source)) {
      a.source.ad_id = ref;
      touched = true;
    }
    for (const e of Object.values(a.ext_audio && typeof a.ext_audio === "object" ? a.ext_audio : {})) {
      if (e && mine(e.src)) {
        e.src.ad_id = ref;
        touched = true;
      }
    }
    if (touched) assets.putAsset(id, a);
  }
  require("./custom-audio").rekeyMagnet(old, ref);
  db.changed(r);
  // места прежней раздачи — под её внутренним id: иначе их принял бы за свои новый владелец id
  require("./sync").move(r.files.filter(db.isVideo).map(f => [`${old}|${db.pathAt(f, ref)}`, `${ref}|${db.pathAt(f, ref)}`]));
  updates.unifyProgress(db.card(r.card));
  console.warn(`[cards] id ${old} выдан другой раздаче: прежняя раздача теперь ${ref}`);
}

/** Под этим id теперь другая раздача. */
function isOtherTorrent(r, hash, files) {
  if (hash && r.hash && hash.length === r.hash.length) return hash !== r.hash;
  if (!files.length || !r.files.length) return false;
  return !files.some(x => r.files.some(f => (!f.s || !x.s || f.s === x.s) && f.p === x.p) || updates.matchFile(r.files, x.p, x.s));
}

/** Раздача без infohash, чей ассет мог получить свой hls_id только от этого infohash, — та же раздача. */
function releaseByFormula(hash, files, except = null) {
  let unhashed = null;
  for (const x of files) {
    if (!(hls.isVideoPath ? hls.isVideoPath(x.p) : hls.videoFiles([{ path: x.p }]).length > 0)) continue;
    const id = hls.hlsId({ hash, adId: "", path: x.p, size: x.s });
    if (!assets.getAsset(id)) continue;
    if (!unhashed) {
      unhashed = [];
      for (const r of db.allReleases().values()) {
        if (r !== except && !r.hash) unhashed.push(r);
      }
    }
    for (const r of unhashed) {
      if (r.files.some(f => f.h === id && f.p === x.p)) return r;
    }
  }
  return null;
}

/**
 * Раздача облака → её запись. on: true — она сейчас в облаке. soft — название предварительное (из заказа).
 * → { r, ref, returned } | null.
 */
function learnOne(m, { provider = AD, on = null, soft = false } = {}) {
  const pid = String(m?.id ?? "");
  if (!pid || pid.length > 200 || (provider === AD && !REF_RE.test(pid))) return null;
  const hash = normHash(m.infohash || m.hash);
  const files = relevantFiles(m.files);
  let { r, link } = db.releaseOfLink(provider, pid) || {};
  if (r && isOtherTorrent(r, hash, files)) {
    detach(r, link);
    r = link = null;
  }
  let returned = false;
  if (r) {
    if (hash && hash !== r.hash) {
      const other = db.releaseOfHash(hash);
      if (other && other !== r) {
        r = updates.absorbRelease(other, r);
        returned = true;
      } else if (!r.hash || hash.length < r.hash.length) {
        // без списка файлов нельзя понять, та ли это раздача, что жила под этим id раньше
        if (files.length || !r.files.length) {
          const twin = releaseByFormula(hash, files, r);
          if (twin) {
            r = updates.absorbRelease(twin, r);
            returned = true;
          }
          db.setHash(r, hash);
        }
      }
    }
    link = db.releaseOfLink(provider, pid).link;
  } else {
    r = db.releaseOfHash(hash);
    if (!r && hash) {
      r = releaseByFormula(hash, files);
      if (r) db.setHash(r, hash);
    }
    returned = !!r;
    r ||= db.createRelease({
      wanted: provider === AD ? pid : null,
      seed: hash || `${provider}:${pid}`,
      hash,
      name: String(m.name || m.filename || "").slice(0, 500),
      size: Number(m.size) || 0
    });
    const ref = provider === AD && !db.byRef(pid) ? pid : db.mint(`ref:${provider}:${pid}`);
    link = db.addLink(r, { p: provider, id: pid, ref, on: null });
    freeSlots(r, ref, r.files);
  }

  if (on === true && link.on !== true) {
    if (link.on === false) returned = true;
    link.on = true;
    delete link.gone;
    db.changed();
  }
  const name = String(m.name || m.filename || "").slice(0, 500);
  // две копии одной раздачи в облаке зовутся по-разному — название не скачет между ними
  if (name && !/^Magnet \d+$/.test(name) && name !== r.name && (!r.name || (!soft && r.links.filter(l => l.on === true).length <= 1))) {
    r.name = name;
    db.changed(r);
  }
  if (Number(m.size) > 0 && Number(m.size) !== r.size) {
    r.size = Number(m.size);
    db.changed();
  }
  if (files.length && !r.full) {
    r.full = true;
    db.changed(r);
  }
  addFiles(r, files, link.ref);
  if (files.length) bindLink(r, link);
  if (on === true) {
    const c = db.card(r.card);
    if (c.hidden && !c.hidden.refs.includes(link.ref)) {
      delete c.hidden; // добавили снова
      db.changed();
    }
  }
  return { r, ref: link.ref, returned };
}

/** Файлы ссылки: алиасы → карточке, готовое карточки → алиасами этой ссылки (повторное добавление, другой путь). */
function bindLink(r, link) {
  for (const f of r.files) {
    const path = db.pathAt(f, link.ref);
    const al = assets.getAlias(link.ref, path);
    const plays = al && db.rankOf(assets.getAsset(al.hls_id)) >= 2;
    if (plays) adopt(r, f, al.hls_id, al.shift_ms);
    else if (f.h && db.playsFile(f) && !assets.jobForFile(link.ref, path)) assets.setAlias(link.ref, path, f.h, f.sh || 0);
  }
}

function afterReturn(refs) {
  const done = new Set();
  for (const ref of refs) {
    const r = db.releaseOfRef(ref);
    if (!r || done.has(r.k)) continue;
    done.add(r.k);
    const c = db.card(r.card);
    updates.unifyProgress(c);
    updates.audioLinked(c);
    // эта раздача могла быть источником чужих озвучек
    if (config.HLS_ENABLED && r.files.some(f => MKA_RE.test(f.p))) require("./hls-audio").onSourceBack(r.links.map(l => l.ref));
  }
}

/** Записать раздачу, не трогая остальных (заказ, список сайта до первой загрузки). → ref | null. */
function learn(m, opts = {}) {
  init();
  const res = learnOne(m, opts);
  if (!res) return null;
  if (res.returned) afterReturn([res.ref]);
  return res.ref;
}

const byId = (a, b) => {
  const [x, y] = [String(a.id), String(b.id)];
  return x.length - y.length || (x < y ? -1 : x > y ? 1 : 0);
};

/**
 * Успешный список облака одного провайдера. present — все его id, если список файлов обрезан (больше 1000 раздач).
 * Отсутствующие только отмечаются. → Map(id у провайдера → ref).
 */
function observe(magnets, { provider = AD, present = null, now = Date.now() } = {}) {
  init();
  const refs = new Map();
  if (!Array.isArray(magnets)) return refs;
  const inCloud = new Set(present ? [...present].map(String) : []);
  const back = [];
  const files = new Map();
  for (const m of [...magnets].sort(byId)) {
    if (!m || m.id === undefined || m.id === null) continue;
    inCloud.add(String(m.id));
    const res = learnOne(m, { provider, on: true });
    if (!res) continue;
    refs.set(String(m.id), res.ref);
    if (Array.isArray(m.files) && m.files.length) files.set(res.ref, m.files);
    if (res.returned) back.push(res.ref);
  }
  for (const r of db.allReleases().values()) {
    for (const l of r.links) {
      if (l.p !== provider || inCloud.has(l.id)) continue;
      if (l.on !== false) {
        l.on = false;
        l.gone = now;
        db.changed();
      }
      const c = db.card(r.card);
      if (c.hidden && c.hidden.refs.includes(l.ref)) {
        c.hidden.refs = c.hidden.refs.filter(x => x !== l.ref);
        db.changed();
      }
    }
  }
  for (const [ref, list] of files) seenFiles.set(ref, list);
  for (const ref of [...seenFiles.keys()]) if (isPresent(ref) === false) seenFiles.delete(ref);
  if (typeof assets.rev !== "function" || verifiedRev !== db.rev() || verifiedHlsRev !== assets.rev()) {
    settle();
  }
  if (back.length) afterReturn(back);
  return refs;
}

function settle(opts) {
  init();
  updates.settle(opts);
  settledRev = db.rev();
  if (typeof assets.rev === "function") settledHlsRev = assets.rev();
  if (!opts || opts.verify !== false) {
    verifiedRev = settledRev;
    verifiedHlsRev = settledHlsRev;
  }
}

/** Досчитать подтверждённое к этому моменту (список сайта, заказ). */
function catchUp() {
  init();
  if (settledRev !== db.rev() || (typeof assets.rev === "function" && settledHlsRev !== assets.rev())) settle({ verify: false });
}

function schedule() {
  if (settleSoon) return;
  settleSoon = setImmediate(() => {
    settleSoon = null;
    if (!ready) return;
    try {
      settle();
    } catch (err) {
      console.warn("[cards]", err.message);
    }
  });
}

// ---- События HLS ----

/** Файл раздачи по id и пути, при нужде — с записью. */
function fileFor(ad, path, size = 0) {
  const ref = String(ad ?? "");
  const p = db.normPath(path);
  if (!REF_RE.test(ref) || !p) return null;
  let r = db.releaseOfRef(ref);
  if (!r) {
    r = db.createRelease({ wanted: ref, seed: `${AD}:${ref}`, name: rootOf(p) });
    db.addLink(r, { p: AD, id: ref, ref, on: null });
  }
  let f = db.fileOf(r, p, ref);
  if (!f) f = addFiles(r, [{ p, s: Number(size) || 0 }], ref)[0] || db.fileOf(r, p, ref);
  return f ? { r, f } : null;
}

function onAlias({ ad_id: ad, path, hls_id: id, shift_ms: shift }) {
  if (!ready) return; // до init алиасы прочтёт миграция
  const a = assets.getAsset(id);
  const s = sourceOf(a);
  const size = s && db.normPath(s.path) === db.normPath(path) && String(s.ad_id) === String(ad) ? s.size : 0;
  const hit = fileFor(ad, path, size);
  if (hit) adopt(hit.r, hit.f, id, shift);
}

function onProbe({ ad_id: ad, path, size, fingerprint }) {
  init();
  const hit = fileFor(ad, path, size);
  if (!hit) return;
  if (hit.f.fp !== fingerprint) {
    hit.f.fp = fingerprint;
    delete hit.f.err;
    if (!hit.f.s && Number(size) > 0) hit.f.s = Number(size);
    db.changed(hit.r);
  }
  schedule();
}

function onProfileReady({ hls_id: id }) {
  init();
  for (const key of assets.aliasesOf(String(id))) {
    const al = assets.allAliases().get(key);
    const bar = key.indexOf("|");
    const hit = fileFor(key.slice(0, bar), key.slice(bar + 1));
    if (hit) adopt(hit.r, hit.f, String(id), al && al.shift_ms);
  }
  schedule();
}

const guarded = (name, fn) => payload => {
  try {
    fn(payload);
  } catch (err) {
    console.warn(`[cards] обработчик ${name}:`, err.message);
  }
};
assets.events.on("alias", guarded("alias", onAlias));
hls.events.on("probe", guarded("probe", onProbe));
hls.events.on("profile-ready", guarded("profile-ready", onProfileReady));
updates.setHooks({ linkOf: linkOfFile, afterCheck: () => ready && schedule() });

// ---- Вопросы служб ----

/** true — в облаке, false — нет, undefined — не знаем. */
function isPresent(ref) {
  init();
  const on = db.byRef(ref)?.link.on;
  return on === true || on === false ? on : undefined;
}

/** Под этим id в облаке уже другая раздача (кэш дерева файлов не годится). */
function isReused(ref, hash) {
  init();
  const e = db.releaseOfLink(AD, String(ref));
  const h = normHash(hash);
  return !!(e && h && e.r.hash && h.length === e.r.hash.length && h !== e.r.hash);
}

/**
 * Откуда качать файл: он сам, пока его раздача в облаке (или не знаем); иначе та же раздача под другим id или файл
 * карточки с тем же отпечатком. Нет — null.
 */
function liveSource(ad, path) {
  init();
  const ref = String(ad ?? "");
  const p = db.normPath(path);
  const e = db.byRef(ref);
  if (!e || e.link.on !== false) return { ad_id: ref, path: p, same: true };
  const f = db.fileOf(e.r, p, ref);
  if (!f) return null;
  const from = (r, file) => {
    const l = r.links.filter(x => x.on === true).at(-1);
    return l ? { ad_id: l.ref, path: db.pathAt(file, l.ref), size: file.s, hash: r.hash || null } : null;
  };
  const own = from(e.r, f);
  if (own) return own;
  const fp = db.fingerprintOf(e.r, f);
  if (!fp) return null;
  for (const r of db.releasesOf(db.card(e.r.card))) {
    for (const g of r.files) {
      const hit = db.fingerprintOf(r, g) === fp ? from(r, g) : null;
      if (hit) return hit;
    }
  }
  return null;
}

/** Все id той же записи; id сразу у двух разных записей (провайдер выдал заново) — только он сам. */
function idsFor(id) {
  init();
  const key = String(id ?? "");
  const own = db.card(key);
  const r = db.releaseOfRef(key);
  const byRelease = r ? db.card(r.card) : null;
  if (own && byRelease && own !== byRelease) return [key];
  const c = own || byRelease;
  return c ? [...new Set([key, ...db.idsOf(c)])] : [key];
}

/**
 * Другие раздачи того же места карточки, чья версия той же длительности: их озвучки подходят заменённой серии.
 * files — файлы ассета [{ ad_id, path }].
 */
function slotSiblings(hlsId, files) {
  init();
  const me = assets.getAsset(hlsId);
  if (!me || !me.duration_ms) return [];
  const out = [];
  const seen = new Set(files.map(f => `${f.ad_id}|${db.normPath(f.path)}`));
  for (const x of files) {
    const r = db.releaseOfRef(x.ad_id);
    const c = r ? db.card(r.card) : null;
    const f = r ? db.fileOf(r, x.path, x.ad_id) : null;
    const slot = c && f ? db.slots(c).byPath.get(db.slotOf(f)) : null;
    if (!slot) continue;
    for (const y of slot.files) {
      const a = db.assetOf(y.f);
      if (!a || y.f.h === hlsId || hls.shiftMs(a.duration_ms, me.duration_ms) !== 0) continue;
      for (const l of y.r.links) {
        const path = db.pathAt(y.f, l.ref);
        if (seen.has(`${l.ref}|${path}`)) continue;
        seen.add(`${l.ref}|${path}`);
        out.push({ ad_id: l.ref, path, shift_ms: -(Number(y.f.sh) || 0) || 0 });
      }
    }
  }
  return out;
}

const keeps = c => !!c && db.releasesOf(c).some(r => r.files.some(f => f.h && db.keptAsset(assets.getAsset(f.h))));

/** У этого id есть карточка с готовым на CDN или в архиве: данные по нему не удалять. */
function retains(id) {
  init();
  const r = db.releaseOfRef(id);
  return keeps(db.card(id)) || (!!r && keeps(db.card(r.card)));
}

/** Раздачи больше нет в облаке (автоочистка, приложение, заказ). → держит ли её карточка. */
function forget(id, now = Date.now()) {
  init();
  const keep = retains(id);
  const e = db.byRef(id);
  if (e && e.link.on !== false) {
    e.link.on = false;
    e.link.gone = now;
    db.changed();
  }
  seenFiles.delete(String(id));
  return keep;
}

/** «Удалить» на плитке: { id карточки, refs: её раздачи в облаке } или null. */
function removal(id) {
  init();
  const c = db.card(id);
  if (!c) return null;
  return { id: c.id, refs: db.releasesOf(c).flatMap(r => r.links.filter(l => l.on === true && l.p === AD).map(l => l.ref)) };
}

/** Скрыть карточку. lingering — только что удалённые раздачи: мелькнут в списке облака — это не повторное добавление. */
function hide(id, lingering = [], now = Date.now()) {
  init();
  const c = db.card(id);
  if (!c) return false;
  c.hidden = { at: now, refs: [...lingering].map(String) };
  db.changed();
  return true;
}

/** Ключи того же места: id карточки и раздачи в облаке (одно место у сайта и приложений). */
function progressKeys(id, path) {
  init();
  const p = db.normPath(path);
  const r = db.releaseOfRef(id);
  const f = r ? db.fileOf(r, p, id) : null;
  const c = f ? db.card(r.card) : db.card(id);
  const slot = !c ? null : f ? db.slots(c).byPath.get(db.slotOf(f)) : db.slotAt(c, id, p);
  if (!slot) return [];
  const out = new Set([`${c.id}|${slot.path}`]);
  for (const x of slot.files) {
    for (const l of x.r.links) if (l.on === true) out.add(`${l.ref}|${db.pathAt(x.f, l.ref)}`);
  }
  out.delete(`${id}|${path}`);
  return [...out];
}

/** Ключи выбора дорожек той же карточки. */
function trackKeys(id) {
  init();
  const r = db.releaseOfRef(id);
  const c = r ? db.card(r.card) : db.card(id);
  if (!c) return [];
  const own = db.idsOf(c);
  const out = new Set([c.id]);
  for (const x of db.releasesOf(c)) for (const l of x.links) if (l.on === true && own.includes(l.ref)) out.add(l.ref);
  out.delete(String(id));
  return [...out].map(x => `m${x}`);
}

/** Заказ знает фильм и серии файлов точно: [{ path, episode }]. */
function setSeries(ref, { tmdb = null, titles = [], season = null, files = [] } = {}) {
  init();
  const r = db.releaseOfRef(ref);
  if (!r) return;
  if (tmdb) r.series = { tmdb, ...(titles.length ? { titles } : {}) };
  if (season) {
    for (const x of files) {
      const f = Number.isInteger(x.episode) ? db.fileOf(r, x.path, ref) : null;
      if (f) f.ep = [season, x.episode];
    }
  }
  db.changed(r);
}

// ---- Обслуживание ----

function unmerge(n) {
  init();
  return updates.unmerge(n);
}

/** Для тестов: { reload: true } — как перезапуск (прочитать файл и пройти миграцию). */
function _reset({ reload = false } = {}) {
  if (settleSoon) clearImmediate(settleSoon);
  settleSoon = null;
  updates.reset();
  seenFiles = new Map();
  settledRev = -1;
  settledHlsRev = -1;
  verifiedRev = -1;
  verifiedHlsRev = -1;
  migration = null;
  ready = false;
  useDisk = reload;
  db.clear();
}

/** Дождаться сверок и фоновых проходов (тесты). */
async function idle() {
  for (;;) {
    if (settleSoon) await new Promise(resolve => setImmediate(resolve));
    await updates.idle();
    if (!settleSoon) return;
  }
}

module.exports = {
  normHash,
  init,
  migration: () => migration,
  learn,
  observe,
  settle,
  catchUp,
  isPresent,
  idsFor,
  isReused,
  liveSource,
  slotSiblings,
  retains,
  forget,
  removal,
  hide,
  progressKeys,
  trackKeys,
  setSeries,
  unmerge,
  merges: () => db.allMerges(),
  deps: updates.deps,
  flush: db.flush,
  idle,
  _reset
};

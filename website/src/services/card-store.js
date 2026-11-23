"use strict";

// Хранилище карточек сайта (docs/HLS.md §21): DATA_DIR/cards.json, запись через makeJsonWriter. Только данные, индексы
// и то, что из них выводится (места серий, строение). Что с ними делать — cards.js, card-updates.js, card-view.js.
//
//   карточка  { id, seq, was: [прежние id влитых карточек], hidden?: { at, refs: [раздачи, которые ещё могут мелькнуть в облаке] } }
//   раздача   { k, card, seq, hash?, name, size, full, series?: { tmdb, titles? }, pin?: { season, ai }, links: [...], files: [...] }
//     pin: раздача в записи сериала (§21.6) — её сезон и её ответ ИИ закреплены, чужие сезоны записи их не меняют.
//     ссылка  { p: провайдер, id: id у него (строка), ref: числовой id, под которым раздачу знают службы сайта,
//               on: true | false | null (в облаке | нет | не знаем), gone?: с какого времени нет (мс) }
//     файл    { p: путь, s: размер, h?: hls_id, sh?: сдвиг, fp?: отпечаток, slot?: место в карточке (нет — p),
//               at?: { ref: путь у этой ссылки }, ep?: [сезон, серия] из заказа, err?: { n, at } сверки }
//   журнал    merges: слияния с причиной и тем, что нужно для отмены; apart: пары раздач, которые разъединили вручную.
//
// Ссылка провайдера — заменяемая деталь: файл помнит свой ассет сам, алиасы hls-store — лишь вид этой связи для кода HLS.
// Ссылок на файлы, magnet и passkey здесь нет.

const fs = require("fs");
const crypto = require("crypto");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");
const assets = require("./hls-store");
const hls = require("./hls");
const { layoutOf } = require("./card-layout");

const VERSION = 1;
const MINT_BASE = 900000000000000; // 15 цифр: проходит /watch/<id>, ^\d{1,20}$ и Safe Integer
const MINT_SPAN = 99000000000000;
const MERGES_MAX = 5000;
const REF_RE = /^\d{1,20}$/;

const cards = new Map(); // id → карточка
const releases = new Map(); // k → раздача
let merges = [];
let apart = [];
let seq = 0;

const byWas = new Map(); // прежний id → id карточки
const byRef = new Map(); // ref → { r, link }
const byLink = new Map(); // "провайдер|id" → { r, link }
const byHash = new Map(); // infohash → раздача
const members = new Map(); // id карточки → Set(k)
const byMergeFromId = new Map(); // from.id → последняя активная запись в merges

// производное; сбрасывается при изменениях
let cardCache = new Map();
let fileIndex = new Map();
let layouts = new Map();
let rev = 0;

const normPath = p => String(p ?? "").replace(/\\/g, "/");
const pathAt = (f, ref) => (f.at && Object.prototype.hasOwnProperty.call(f.at, ref) ? f.at[ref] : f.p);
const slotOf = f => f.slot || f.p;
const isVideo = f => (hls.isVideoPath ? hls.isVideoPath(f.p) : hls.videoFiles([{ path: f.p }]).length > 0);

const persist = makeJsonWriter(config.CARDS_FILE, () => ({
  v: VERSION,
  seq,
  cards: Object.fromEntries(cards),
  releases: Object.fromEntries(releases),
  merges,
  apart
}), 2000);

/** Записи изменились. release — у которой менялись файлы или название (её строение считается заново). */
function changed(release = null) {
  rev++;
  if (release && release.card) {
    cardCache.delete(release.card);
  } else {
    cardCache = new Map();
  }
  if (release) {
    fileIndex.delete(release.k);
    layouts.delete(release.k);
  }
  persist();
}

const nextSeq = () => ++seq;

// ---- Индексы ----

function indexLink(r, link) {
  byRef.set(link.ref, { r, link });
  byLink.set(`${link.p}|${link.id}`, { r, link });
}

function rebuildMerges() {
  byMergeFromId.clear();
  for (const m of merges) {
    if (!m.undone && m.from && m.from.id) byMergeFromId.set(m.from.id, m);
  }
}

function rebuild() {
  for (const m of [byWas, byRef, byLink, byHash, members, byMergeFromId]) m.clear();
  for (const c of cards.values()) {
    members.set(c.id, new Set());
    for (const old of c.was) if (!cards.has(old)) byWas.set(old, c.id);
  }
  for (const r of releases.values()) {
    members.get(r.card).add(r.k);
    if (r.hash) byHash.set(r.hash, r);
    for (const l of r.links) indexLink(r, l);
  }
  rebuildMerges();
  cardCache = new Map();
  fileIndex = new Map();
  layouts = new Map();
  rev++;
}

/** Карточка по id, в том числе по id влитой в неё. */
function card(id) {
  const key = String(id ?? "");
  return cards.get(key) || cards.get(byWas.get(key)) || null;
}

const byRefEntry = ref => byRef.get(String(ref ?? "")) || null;
const releaseOfRef = ref => byRefEntry(ref)?.r || null;
const releaseOfLink = (provider, id) => byLink.get(`${provider}|${id}`) || null;
const releaseOfHash = hash => (hash ? byHash.get(hash) || null : null);
const releasesOf = c => [...(members.get(c.id) || [])].map(k => releases.get(k));

/** Свободный id из верхнего диапазона; один и тот же seed даёт один и тот же id (пересборка не меняет адреса). */
function mint(seed) {
  let n = crypto.createHash("sha1").update(String(seed)).digest().readUIntBE(0, 6) % MINT_SPAN;
  for (;;) {
    const id = String(MINT_BASE + n);
    if (!cards.has(id) && !byWas.has(id) && !byRef.has(id)) return id;
    n = (n + 1) % MINT_SPAN;
  }
}

// ---- Записи ----

/** Новая раздача со своей карточкой. wanted — желаемый id карточки (старый id раздачи), занят — новый по seed. */
function createRelease({ wanted = null, seed, hash = null, name = "", size = 0, full = false }) {
  const n = nextSeq();
  const free = wanted && REF_RE.test(wanted) && Number.isSafeInteger(Number(wanted)) && wanted.length <= 15 &&
    Number(wanted) > 0 && !cards.has(wanted) && !byWas.has(wanted);
  const id = free ? wanted : mint(`card:${seed}`);
  cards.set(id, { id, seq: n, was: [] });
  const r = { k: `r${n}`, card: id, seq: n, name, size, full, links: [], files: [] };
  if (hash) {
    r.hash = hash;
    byHash.set(hash, r);
  }
  releases.set(r.k, r);
  members.set(id, new Set([r.k]));
  changed(r);
  return r;
}

function setHash(r, hash) {
  if (r.hash && byHash.get(r.hash) === r) byHash.delete(r.hash);
  r.hash = hash;
  byHash.set(hash, r);
  changed();
}

function addLink(r, link) {
  r.links.push(link);
  indexLink(r, link);
  changed();
  return link;
}

/** Ссылка переходит другой раздаче или меняет id (повторная выдача id). */
function relinkLink(r, link, patch) {
  if (byRef.get(link.ref)?.link === link) byRef.delete(link.ref);
  if (byLink.get(`${link.p}|${link.id}`)?.link === link) byLink.delete(`${link.p}|${link.id}`);
  Object.assign(link, patch);
  indexLink(r, link);
  changed();
}

function moveRelease(r, toId) {
  members.get(r.card)?.delete(r.k);
  r.card = toId;
  if (!members.has(toId)) members.set(toId, new Set());
  members.get(toId).add(r.k);
  changed();
}

function deleteRelease(r) {
  members.get(r.card)?.delete(r.k);
  releases.delete(r.k);
  if (r.hash && byHash.get(r.hash) === r) byHash.delete(r.hash);
  changed(r);
}

/** Карточка влита в другую: её id продолжает открываться. */
function retireCard(from, into) {
  cards.delete(from.id);
  members.delete(from.id);
  into.was = [...new Set([...into.was, from.id, ...from.was])];
  for (const old of [from.id, ...from.was]) byWas.set(old, into.id);
  changed();
}

/** Отмена слияния: карточка снова своя. */
function reviveCard(c, from) {
  cards.set(c.id, c);
  members.set(c.id, new Set());
  from.was = from.was.filter(x => x !== c.id && !c.was.includes(x));
  byWas.delete(c.id);
  for (const old of c.was) byWas.set(old, c.id);
  changed();
}

function logMerge(entry) {
  merges.push(entry);
  if (merges.length > MERGES_MAX) {
    merges = merges.slice(-MERGES_MAX);
    rebuildMerges();
  } else if (!entry.undone && entry.from && entry.from.id) {
    byMergeFromId.set(entry.from.id, entry);
  }
  changed();
}

function markMergeUndone(entry, at) {
  entry.undone = at;
  if (entry.from && entry.from.id && byMergeFromId.get(entry.from.id) === entry) {
    byMergeFromId.delete(entry.from.id);
    for (let i = merges.length - 1; i >= 0; i--) {
      const m = merges[i];
      if (!m.undone && m.from && m.from.id === entry.from.id) {
        byMergeFromId.set(entry.from.id, m);
        break;
      }
    }
  }
}

function keepApart(a, b) {
  apart.push([a, b]);
  changed();
}

// ---- Файлы ----

/** Файл раздачи по пути (своему или пути этой ссылки). */
function fileOf(r, path, ref = null) {
  let idx = fileIndex.get(r.k);
  if (!idx) {
    idx = new Map();
    for (const f of r.files) idx.set(f.p, f);
    for (const f of r.files) {
      for (const [at, p] of Object.entries(f.at || {})) {
        idx.set(`${at}|${p}`, f);
        if (!idx.has(p)) idx.set(p, f);
      }
    }
    fileIndex.set(r.k, idx);
  }
  const p = normPath(path);
  return (ref !== null && idx.get(`${ref}|${p}`)) || idx.get(p) || null;
}

const profilesOf = a => Object.entries((a && a.profiles) || {});

/** Версия ещё есть на CDN или в архиве (в том числе ждёт удаления, пока CDN не ответил evicted). */
const keptAsset = a => profilesOf(a).some(([, v]) => v && (v.status === "ready" || v.status === "cold"));

/** Как играет ассет: 4 готов, 3 прямо из архива, 2 из архива после возврата, 1 потерян (архив не отдал, источника нет), 0 нет. */
function rankOf(a) {
  if (!a) return 0;
  if (hls.liveProfile(a)) return 4;
  const cold = hls.coldProfile(a);
  const gone = p => (a.pending_delete || []).includes(p);
  if (cold && !gone(cold)) return hls.archiveStreamProfile(a) ? 3 : 2;
  return profilesOf(a).some(([p, v]) => v && v.status === "cold" && v.lost && !gone(p)) ? 1 : 0;
}

const assetOf = f => (f.h ? assets.getAsset(f.h) : null);
const rankFile = f => rankOf(assetOf(f));
const playsFile = f => rankFile(f) >= 2;

/** Отпечаток файла: измеренный или отпечаток ассета, источником которого был этот файл. */
function fingerprintOf(r, f) {
  if (f.fp) return f.fp;
  const a = assetOf(f);
  const s = a && a.fingerprint ? a.source : null;
  if (!s || !s.path) return null;
  const p = normPath(s.path);
  if (p !== f.p && !Object.values(f.at || {}).includes(p)) return null;
  if (f.s && Number(s.size) && Number(s.size) !== f.s) return null;
  if (s.hash && r.hash ? String(s.hash).toLowerCase() !== r.hash : !r.links.some(l => l.ref === String(s.ad_id))) return null;
  return String(a.fingerprint).toLowerCase();
}

// ---- Строение ----

let aiMod = null;
function getAi() {
  if (aiMod === null) {
    try { aiMod = require("./aititle"); } catch { aiMod = false; }
  }
  return aiMod;
}

/** Принятое название ИИ карточки: по id её самой, её прежних id и её раздач. */
function acceptedAi(c) {
  const ai = getAi();
  if (!ai) return null;
  for (const id of idsOf(c)) {
    const r = ai.resultFor(id);
    if (r) return r.status === "accepted" ? r : null;
  }
  return null;
}

function layout(r) {
  const c = cards.get(r.card);
  // в записи сериала ответ ИИ у каждой раздачи свой: сезон записи перекрасил бы все сезоны в один
  const ai = r.pin ? r.pin.ai : c ? acceptedAi(c) : null;
  const aiKey = `${ai ? `${ai.kind}|${ai.season}` : ""}|${r.pin ? r.pin.season : "-"}`;
  const hit = layouts.get(r.k);
  if (hit && hit.aiKey === aiKey) return hit;
  const files = r.files.filter(isVideo);
  const made = layoutOf({ name: r.name, files, partial: !r.full, ai, season: r.pin ? r.pin.season : null });
  made.aiKey = aiKey;
  layouts.set(r.k, made);
  return made;
}

function cached(c, what, make) {
  let box = cardCache.get(c.id);
  if (!box) cardCache.set(c.id, (box = {}));
  if (!(what in box)) box[what] = make();
  return box[what];
}

/** Все id карточки: свой, влитых и ссылок её раздач (кроме id, ставших чужими карточками). */
function idsOf(c) {
  return cached(c, "ids", () => {
    const out = new Set([c.id, ...c.was]);
    for (const r of releasesOf(c)) {
      for (const l of r.links) {
        const other = cards.get(l.ref);
        if (!other || other === c) out.add(l.ref);
      }
    }
    return [...out];
  });
}

/** Раздачи карточки от главной: где больше серий, из равных — увиденная позже (обновление). */
function ordered(c) {
  return cached(c, "ordered", () => {
    const list = releasesOf(c);
    if (list.length < 2) return list;
    const count = new Map(list.map(r => [r, layout(r).at.size]));
    return list.sort((a, b) => count.get(b) - count.get(a) || b.seq - a.seq);
  });
}

/** Места карточки: { list: [{ path, files: [{ r, f }] от главной раздачи }], byPath: путь места или любого его файла → место }. */
function slots(c) {
  return cached(c, "slots", () => {
    const list = [];
    const own = new Map();
    const rels = ordered(c);
    // порядок мест — как файлы появились: сначала старая раздача
    for (const r of [...rels].sort((a, b) => a.seq - b.seq)) {
      for (const f of r.files) {
        if (!isVideo(f) || own.has(slotOf(f))) continue;
        const slot = { path: slotOf(f), files: [] };
        own.set(slot.path, slot);
        list.push(slot);
      }
    }
    for (const r of rels) for (const f of r.files) if (isVideo(f)) own.get(slotOf(f)).files.push({ r, f });
    const byPath = new Map(own);
    for (const slot of list) {
      for (const { f } of slot.files) {
        for (const p of [f.p, ...Object.values(f.at || {})]) if (!byPath.has(p)) byPath.set(p, slot);
      }
    }
    return { list, byPath };
  });
}

/** Запись сериала из нескольких частей (§21.6). */
const isShow = c => cached(c, "show", () => releasesOf(c).some(r => r.pin));

/** Раздачи, которыми была запись id до слияния в c (или раздача с этим id). */
function formerReleases(c, id) {
  const key = String(id);
  if (key === c.id) return [];
  const own = releaseOfRef(key);
  if (own && own.card === c.id) return [own];
  if (!c.was.includes(key)) return [];
  const entry = byMergeFromId.get(key);
  return entry ? entry.releases.map(k => releases.get(k)).filter(r => r && r.card === c.id) : [];
}

/**
 * Место по id и пути. У сезонов бывают одинаковые пути («01.mkv»): под прежним id путь значит файл той раздачи, под id
 * записи — её место.
 */
function slotAt(c, id, path) {
  const p = normPath(path);
  const { byPath } = slots(c);
  for (const r of formerReleases(c, id)) {
    const f = fileOf(r, p, String(id));
    if (f && isVideo(f)) return byPath.get(slotOf(f)) || null;
  }
  return byPath.get(p) || null;
}

// ---- Файл ----

const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);

/** Прочитать cards.json. Повреждённый или чужой версии файл откладывается копией, а карточки собираются заново. */
function read() {
  clear();
  let text;
  try {
    text = fs.readFileSync(config.CARDS_FILE, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err; // файл есть, но не читается: молча начать заново — потерять слияния
  }
  let raw = null;
  try {
    raw = JSON.parse(text);
  } catch { /* ниже */ }
  if (!isObj(raw) || raw.v !== VERSION || !isObj(raw.cards) || !isObj(raw.releases)) {
    const aside = `${config.CARDS_FILE}.broken-${Date.now()}`;
    fs.writeFileSync(aside, text, { mode: 0o600 }); // копии нет — не продолжаем: следующая запись стёрла бы оригинал
    console.warn(`[cards] cards.json повреждён или другой версии: копия в ${aside}, карточки собираются заново`);
    return;
  }
  for (const [id, c] of Object.entries(raw.cards)) {
    if (!REF_RE.test(id) || !isObj(c)) continue;
    cards.set(id, { ...c, id, seq: Number(c.seq) || 0, was: Array.isArray(c.was) ? c.was.filter(x => REF_RE.test(x)).map(String) : [] });
    seq = Math.max(seq, Number(c.seq) || 0);
  }
  for (const [k, r] of Object.entries(raw.releases)) {
    if (!isObj(r) || !cards.has(String(r.card)) || !Array.isArray(r.links) || !Array.isArray(r.files)) continue;
    const links = r.links.filter(l => isObj(l) && typeof l.p === "string" && typeof l.id === "string" && REF_RE.test(l.ref));
    const files = r.files.filter(f => isObj(f) && typeof f.p === "string" && f.p);
    releases.set(k, { ...r, k, card: String(r.card), seq: Number(r.seq) || 0, name: typeof r.name === "string" ? r.name : "", links, files });
    seq = Math.max(seq, Number(r.seq) || 0);
  }
  seq = Math.max(seq, Number(raw.seq) || 0);
  merges = Array.isArray(raw.merges) ? raw.merges.filter(isObj) : [];
  apart = Array.isArray(raw.apart) ? raw.apart.filter(Array.isArray) : [];
  rebuild();
}

function clear() {
  cards.clear();
  releases.clear();
  merges = [];
  apart = [];
  seq = 0;
  rebuild();
}

/** Записать сейчас (тесты, скрипт, остановка). */
function flush() {
  persist.flush();
}

module.exports = {
  normPath, pathAt, slotOf, isVideo, changed, read, clear, flush,
  allCards: () => cards,
  allReleases: () => releases,
  allMerges: () => merges,
  allApart: () => apart,
  rev: () => rev,
  card, byRef: byRefEntry, releaseOfRef, releaseOfLink, releaseOfHash, releasesOf,
  mint, createRelease, setHash, addLink, relinkLink, moveRelease, deleteRelease, retireCard, reviveCard, logMerge, markMergeUndone, keepApart,
  fileOf, keptAsset, rankOf, assetOf, rankFile, playsFile, fingerprintOf,
  acceptedAi, layout, cached, idsOf, ordered, slots, isShow, formerReleases, slotAt
};

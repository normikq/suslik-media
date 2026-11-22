"use strict";

// Обновлённая раздача (docs/HLS.md §21.4): сверка отпечатков, слияние карточек, отмена слияния.
// Кандидаты для сверки — по размеру файла (он входит в отпечаток), подтверждение — только отпечаток или тот же
// infohash, правило — card-match.js. Сверка ничего не кодирует: совпавший файл своей карточки лишь получает алиас.

const config = require("../config");
const assets = require("./hls-store");
const db = require("./card-store");
const match = require("./card-match");
const { titleKeys } = require("./card-layout");
const { fingerprintLink } = require("./card-fingerprint");

const CHECK_PARALLEL = 2;
const CHECKS_PER_HOUR = 120; // каждая — до 3 МиБ, то есть не больше ~360 МиБ в час
const RETRY_MIN = [10, 60, 360, 1440]; // после сбоя, дальше — раз в сутки
const GIVE_UP_WAITING = 3; // после стольких сбоев файл не держит решение о слиянии (и считается несовпавшим)
const POPULAR_FILE = 20; // один ролик в стольких карточках (реклама раздающего) — не повод их сравнивать
const ROUNDS_MAX = 64;

const deps = {
  fingerprint: (link, size) => fingerprintLink(link, size),
  now: () => Date.now()
};

// ---- Общее ----

const onLinks = r => r.links.filter(l => l.on === true);
const present = r => r.links.some(l => l.on === true);
const compatibleSize = (a, b) => !a || !b || a === b;

/** Ссылка принадлежит этой раздаче (id не выдан провайдером заново другой). */
const owns = (r, link) => db.releaseOfRef(link.ref) === r;

/** Файл играет этот ассет: записать и дать алиасы всем id раздачи. */
function bindFile(r, f, hlsId, shift = 0) {
  const sh = Number(shift) || 0;
  if (f.h !== hlsId || (f.sh || 0) !== sh) {
    f.h = hlsId;
    if (sh) f.sh = sh;
    else delete f.sh;
    db.changed();
  }
  for (const l of r.links) {
    if (!owns(r, l)) continue;
    const path = db.pathAt(f, l.ref);
    const al = assets.getAlias(l.ref, path);
    if (al && al.hls_id !== hlsId && db.keptAsset(assets.getAsset(al.hls_id)) && l.on === true) continue;
    if (!al || al.hls_id !== hlsId || (al.shift_ms || 0) !== sh) assets.setAlias(l.ref, path, hlsId, sh);
  }
}

const noRoot = segs => (segs.length > 1 ? segs.slice(1) : segs);
const endsWith = (long, short) => short.length <= long.length && short.every((s, i) => long[long.length - short.length + i] === s);

/**
 * Тот же файл той же раздачи при другом виде пути (другой провайдер: ведущий «/», без корневой папки): тот же размер
 * и хвост пути, единственный. Размера нет — только полное совпадение без ведущего «/».
 */
function matchFile(files, path, size, taken = null) {
  const want = db.normPath(path).split("/").filter(Boolean);
  let best = [];
  let bestScore = 0;
  for (const f of files) {
    if (taken && taken.has(f)) continue;
    if (!compatibleSize(f.s, size)) continue;
    const have = f.p.split("/").filter(Boolean);
    let score = 0;
    if (have.join("/") === want.join("/")) score = 1000;
    else if (f.s && size) {
      if (endsWith(have, want)) score = want.length;
      else if (endsWith(want, have)) score = have.length;
      else if (noRoot(have).join("/") === noRoot(want).join("/")) score = noRoot(have).length;
    }
    if (!score || score < bestScore) continue;
    if (score > bestScore) best = [];
    bestScore = score;
    best.push(f);
  }
  return best.length === 1 ? best[0] : null;
}

// ---- Строение карточки ----

/** Вид карточки и номера её мест: { type, at: Map(путь места → подсказка) }. */
function shape(c) {
  const rels = db.ordered(c);
  const lays = new Map(rels.map(r => [r, db.layout(r)]));
  const type = rels.some(r => lays.get(r).type === "series") ? "series" : rels.length ? lays.get(rels[0]).type : "none";
  const at = new Map();
  let season = null; // сезон, названный главной раздачей: старая часть без пометки сезона берёт его
  if (type === "series") {
    for (const r of rels) {
      if (lays.get(r).type !== "series") continue;
      const named = new Set([...lays.get(r).at.values()].filter(h => h.sure && h.s > 0).map(h => h.s));
      if (named.size === 1) season = [...named][0];
      if (named.size) break;
    }
  }
  for (const slot of db.slots(c).list) {
    let hint = null;
    for (const { r, f } of slot.files) {
      const lay = lays.get(r);
      const h = lay.at.get(f.p);
      if (!h) continue;
      if (type === "series" && lay.type !== "series") {
        if (lay.type === "collection" && !hint) hint = { ...h, title: null };
        continue;
      }
      hint = h;
      break;
    }
    if (!hint) continue;
    if (season !== null && !hint.sure) hint = { ...hint, s: season };
    at.set(slot.path, hint);
  }
  return { type, at };
}

/** Места карточки для сопоставления. */
function places(c) {
  const { type, at } = shape(c);
  return db.slots(c).list.map(slot => ({
    path: slot.path,
    fps: new Set(slot.files.map(({ r, f }) => db.fingerprintOf(r, f)).filter(Boolean)),
    at: type === "series" ? at.get(slot.path) || null : null
  }));
}

/** Куда в карточке встают места пришедшей части: по отпечатку, по серии, по тому же пути, иначе — новое место. */
function pairPlaces(target, incoming) {
  const out = new Map();
  const used = new Set();
  const side = list => ({ files: list });
  const loose = match.looseSeason(side(target), side(incoming));
  const take = (b, a) => {
    used.add(a);
    out.set(b.path, a.path);
  };
  for (const b of incoming) {
    const a = target.find(x => !used.has(x) && [...b.fps].some(v => x.fps.has(v)));
    if (a) take(b, a);
  }
  const count = (list, key) => list.filter(x => match.episodeKey(x.at, loose) === key).length;
  for (const b of incoming) {
    if (out.has(b.path)) continue;
    const key = match.episodeKey(b.at, loose);
    if (!key || count(incoming, key) !== 1 || count(target, key) !== 1) continue;
    const a = target.find(x => match.episodeKey(x.at, loose) === key);
    if (!used.has(a)) take(b, a);
  }
  for (const b of incoming) {
    if (out.has(b.path)) continue;
    const a = target.find(x => x.path === b.path);
    if (!a || used.has(a)) continue;
    const ka = match.episodeKey(a.at, loose);
    const kb = match.episodeKey(b.at, loose);
    if (!ka || !kb || ka === kb) take(b, a);
  }
  const taken = new Set([...target.map(x => x.path), ...out.values()]);
  for (const b of incoming) {
    if (out.has(b.path)) continue;
    let path = b.path;
    for (let i = 2; taken.has(path); i++) path = `~${i}/${b.path}`;
    taken.add(path);
    out.set(b.path, path);
  }
  return out;
}

function setSlot(f, path) {
  if (path === f.p) delete f.slot;
  else f.slot = path;
}

/** Новые файлы раздачи в карточке, где уже есть места (before — они же до добавления файлов). */
function placeNewFiles(r, files, before) {
  const vids = files.filter(db.isVideo);
  if (!before.length || !vids.length) return;
  db.changed(r);
  const at = db.layout(r).at;
  const map = pairPlaces(before, vids.map(f => ({ path: f.p, fps: new Set([db.fingerprintOf(r, f)].filter(Boolean)), at: at.get(f.p) || null })));
  for (const f of vids) setSlot(f, map.get(f.p));
  db.changed(r);
}

// ---- Прогресс и озвучки при связи ----

/**
 * Прогресс всех одно и то же место: самая поздняя запись — и на id карточки, и на раздачи в облаке (их пишут приложения).
 * before — ключи, которыми место называлось раньше (путь места → [ключи]).
 */
function unifyProgress(c, before = null) {
  const groups = [];
  for (const slot of db.slots(c).list) {
    const to = new Set([`${c.id}|${slot.path}`]);
    const from = new Set((before && before.get(slot.path)) || []);
    for (const { r, f } of slot.files) {
      for (const l of r.links) {
        if (!owns(r, l)) continue;
        const key = `${l.ref}|${db.pathAt(f, l.ref)}`;
        from.add(key);
        if (l.on === true) to.add(key);
      }
    }
    for (const key of to) from.add(key);
    if (from.size > 1) groups.push({ from: [...from], to: [...to] });
  }
  const ids = db.idsOf(c);
  const trackTo = [c.id, ...db.releasesOf(c).flatMap(r => onLinks(r).map(l => l.ref))].filter(id => ids.includes(id));
  const tracks = ids.length > 1 ? [{ from: ids.map(id => `m${id}`), to: [...new Set(trackTo)].map(id => `m${id}`) }] : [];
  if (groups.length || tracks.length) require("./sync").unify(groups, tracks);
}

/** Файлы связались с готовым: у ассетов могли появиться озвучки (.mka обновления, привязанные к новой раздаче). */
function audioLinked(c) {
  if (!config.HLS_ENABLED) return;
  const rels = db.releasesOf(c);
  let any = rels.some(r => r.files.some(f => /\.mka$/i.test(f.p)));
  if (!any) {
    const ca = require("./custom-audio");
    any = db.idsOf(c).some(id => ca.linkedAudioMagnets(id).length > 0);
  }
  if (!any) return;
  const ids = new Set();
  for (const slot of db.slots(c).list) for (const { f } of slot.files) if (db.playsFile(f)) ids.add(f.h);
  require("./hls-audio").onLinked([...ids]);
}

// ---- Слияние ----

/** Влить from в into (into старше). evidence: { reason, matched?, compared? }. */
function mergeCards(into, from, evidence) {
  const map = pairPlaces(places(into), places(from));
  const before = new Map();
  for (const slot of db.slots(from).list) {
    const to = map.get(slot.path);
    if (!before.has(to)) before.set(to, []);
    before.get(to).push(`${from.id}|${slot.path}`);
  }
  const moved = db.releasesOf(from);
  const entry = {
    n: (db.allMerges().at(-1)?.n || 0) + 1,
    at: deps.now(),
    into: into.id,
    from: { id: from.id, seq: from.seq, was: [...from.was], ...(from.hidden ? { hidden: from.hidden } : {}) },
    reason: evidence.reason,
    ...(evidence.compared ? { matched: evidence.matched, compared: evidence.compared } : {}),
    releases: moved.map(r => r.k),
    slots: []
  };
  if (into.hidden) entry.into_hidden = into.hidden;
  for (const r of moved) {
    for (const f of r.files) {
      if (!db.isVideo(f)) continue;
      const was = f.slot || null;
      setSlot(f, map.get(db.slotOf(f)));
      if ((f.slot || null) !== was) entry.slots.push([r.k, f.p, was]);
    }
    db.moveRelease(r, into.id);
    db.changed(r);
  }
  // скрытой остаётся, только если скрыты обе: добавленное снова возвращает карточку
  if (into.hidden && from.hidden) into.hidden = { at: into.hidden.at, refs: [...new Set([...into.hidden.refs, ...from.hidden.refs])] };
  else delete into.hidden;
  db.retireCard(from, into);
  db.logMerge(entry);
  console.log(`[cards] карточка ${from.id} влита в ${into.id}: ${evidence.reason}${evidence.compared ? ` (${evidence.matched} из ${evidence.compared})` : ""}`);
  unifyProgress(into, before);
  return into;
}

/** from — та же раздача, что into (тот же infohash): одна запись. */
function absorbRelease(into, from) {
  const a = db.card(into.card);
  const b = db.card(from.card);
  if (a !== b) {
    if (a.seq <= b.seq) mergeCards(a, b, { reason: "infohash" });
    else mergeCards(b, a, { reason: "infohash" });
  }
  const taken = new Set();
  const mapped = [];
  for (const f of from.files) {
    const g = matchFile(into.files, f.p, f.s, taken);
    if (g) {
      taken.add(g);
      if (f.h && (!g.h || !db.playsFile(g))) {
        g.h = f.h;
        if (f.sh) g.sh = f.sh;
        else delete g.sh;
      }
      if (!g.fp && f.fp) g.fp = f.fp;
      if (!g.ep && f.ep) g.ep = f.ep;
      if (!g.s && f.s) g.s = f.s;
      mapped.push([f, g]);
    } else {
      into.files.push(f);
    }
  }
  for (const link of from.links) {
    for (const [f, g] of mapped) {
      const path = db.pathAt(f, link.ref);
      if (db.pathAt(g, link.ref) !== path) (g.at ||= {})[link.ref] = path;
    }
  }
  if (from.full && !into.full) {
    into.full = true;
    into.name = from.name || into.name;
  }
  if (!into.size && from.size) into.size = from.size;
  if (!into.series && from.series) into.series = from.series;
  for (const link of [...from.links]) {
    into.links.push(link);
    db.relinkLink(into, link, {});
  }
  db.deleteRelease(from);
  db.changed(into);
  return into;
}

/** Отменить слияние из журнала (scripts/cards.js): пара больше не склеивается сама. */
function unmerge(n) {
  const entry = db.allMerges().find(m => m.n === Number(n));
  if (!entry) throw new Error("Нет такого слияния.");
  if (entry.undone) throw new Error("Это слияние уже отменено.");
  if (entry.reason === "infohash") throw new Error("Тот же infohash — это одна раздача, разъединять нечего.");
  const into = db.allCards().get(entry.into);
  if (!into) throw new Error(`Карточка ${entry.into} сама влита дальше: сначала отмените более позднее слияние.`);
  if (db.allCards().has(entry.from.id)) throw new Error(`Id ${entry.from.id} уже занят другой карточкой.`);
  const moved = entry.releases.map(k => db.allReleases().get(k)).filter(r => r && r.card === into.id);
  const stay = db.releasesOf(into).filter(r => !moved.includes(r));
  if (!moved.length || !stay.length) throw new Error("Разъединять нечего: раздачи слияния уже объединены.");
  const card = { id: entry.from.id, seq: entry.from.seq, was: [...entry.from.was] };
  if (entry.from.hidden) card.hidden = entry.from.hidden;
  db.reviveCard(card, into);
  for (const r of moved) db.moveRelease(r, card.id);
  for (const [k, p, was] of entry.slots) {
    const r = db.allReleases().get(k);
    const f = r && r.card === card.id ? r.files.find(x => x.p === p) : null;
    if (f) setSlot(f, was || f.p);
  }
  if (entry.into_hidden) into.hidden = entry.into_hidden;
  for (const a of moved) for (const b of stay) db.keepApart(a.k, b.k);
  entry.undone = deps.now();
  for (const r of moved) db.changed(r);
  return card;
}

// ---- Обзор всех карточек ----

function scan() {
  const byFp = new Map(); // отпечаток → [{ r, f, plays, main }]
  const bySize = new Map(); // размер → то же, только играющие с отпечатком
  const unknown = [];
  for (const r of db.allReleases().values()) {
    let lay = null;
    for (const f of r.files) {
      if (!db.isVideo(f)) continue;
      const fp = db.fingerprintOf(r, f);
      if (!fp) {
        if (f.s) unknown.push({ r, f });
        continue;
      }
      lay ||= db.layout(r);
      const x = { r, f, plays: db.playsFile(f), main: lay.at.has(f.p) };
      if (!byFp.has(fp)) byFp.set(fp, []);
      byFp.get(fp).push(x);
      if (x.plays && f.s) {
        if (!bySize.has(f.s)) bySize.set(f.s, []);
        bySize.get(f.s).push(x);
      }
    }
  }
  return { byFp, bySize, unknown };
}

/** Совпавшие файлы своей карточки играют то же самое, ничего не кодируя. */
function linkSame(seen, linked) {
  for (const list of seen.byFp.values()) {
    if (list.length < 2) continue;
    for (const x of list) {
      if (x.plays) continue;
      const from = list.find(y => y.plays && y.r.card === x.r.card);
      if (!from) continue;
      if (x.r.links.some(l => assets.jobForFile(l.ref, db.pathAt(x.f, l.ref)))) continue; // уже кодируется
      bindFile(x.r, x.f, from.f.h, from.f.sh);
      x.plays = db.playsFile(x.f);
      linked.add(x.r.card);
    }
  }
}

const mainFiles = r => {
  const lay = db.layout(r);
  return r.files.filter(f => lay.at.has(f.p) && db.isVideo(f));
};

function editionOf(name) {
  return require("./aititle").parseEdition(String(name || "").replace(/[._]+/g, " "));
}

function releaseSide(r) {
  const lay = db.layout(r);
  const main = mainFiles(r);
  return {
    type: lay.type,
    files: main.map(f => ({ p: f.p, fps: new Set([db.fingerprintOf(r, f)].filter(Boolean)), at: lay.at.get(f.p) })),
    titles: titleKeys(r.name, main.map(f => f.p)),
    edition: editionOf(r.name),
    tmdb: r.series ? r.series.tmdb : null
  };
}

function cardSide(c) {
  const { type, at } = shape(c);
  const rels = db.ordered(c);
  const files = [];
  for (const slot of db.slots(c).list) {
    if (!at.has(slot.path)) continue;
    files.push({
      p: slot.path,
      at: at.get(slot.path),
      ready: slot.files.some(x => db.playsFile(x.f)),
      fps: new Set(slot.files.map(({ r, f }) => db.fingerprintOf(r, f)).filter(Boolean)),
      sizes: new Set(slot.files.filter(({ r, f }) => db.fingerprintOf(r, f)).map(({ f }) => f.s))
    });
  }
  return {
    type,
    files,
    titles: new Set(rels.flatMap(r => [...titleKeys(r.name, mainFiles(r).map(f => f.p))])),
    edition: editionOf(rels[0] && rels[0].name),
    tmdb: rels.find(r => r.series)?.series.tmdb || null
  };
}

/** У раздачи есть несверенный файл, который может совпасть: решать рано. */
function unsure(r, side) {
  if (!config.HLS_CARD_CHECK || !present(r)) return false;
  const sizes = new Set(side.files.filter(f => f.ready).flatMap(f => [...f.sizes]));
  return mainFiles(r).some(f => sizes.has(f.s) && !db.fingerprintOf(r, f) && (f.err?.n || 0) < GIVE_UP_WAITING);
}

function qualifies(from, to, sides) {
  if (!sides.has(to.id)) sides.set(to.id, cardSide(to));
  const target = sides.get(to.id);
  for (const r of db.releasesOf(from)) {
    if (!sides.has(r.k)) sides.set(r.k, releaseSide(r));
    const d = match.decide(sides.get(r.k), target);
    if (!d) continue;
    if (d.reason !== "same_files" && unsure(r, target)) continue;
    return d;
  }
  return null;
}

/** Какие пары склеить в этом проходе: у пары те же соседи (иначе неоднозначно), каждая карточка — в одной паре. */
function pickMerges(seen) {
  const pairs = new Map();
  for (const list of seen.byFp.values()) {
    if (list.length < 2) continue;
    const ids = [...new Set(list.filter(x => x.main).map(x => x.r.card))];
    if (ids.length < 2 || ids.length > POPULAR_FILE) continue;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const [x, y] = [db.card(ids[i]), db.card(ids[j])];
        const [a, b] = x.seq <= y.seq ? [x, y] : [y, x];
        pairs.set(`${a.id}|${b.id}`, [a, b]);
      }
    }
  }
  if (!pairs.size) return [];
  const separated = new Set(db.allApart().flatMap(([a, b]) => [`${a}|${b}`, `${b}|${a}`]));
  const sides = new Map();
  const near = new Map();
  const edges = [];
  for (const [a, b] of pairs.values()) {
    if (separated.size && db.releasesOf(a).some(x => db.releasesOf(b).some(y => separated.has(`${x.k}|${y.k}`)))) continue;
    const evidence = qualifies(b, a, sides) || qualifies(a, b, sides);
    if (!evidence) continue;
    edges.push({ a, b, evidence });
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!near.has(x.id)) near.set(x.id, new Set());
      near.get(x.id).add(y.id);
    }
  }
  edges.sort((x, y) => x.a.seq - y.a.seq || x.b.seq - y.b.seq);
  const busy = new Set();
  return edges.filter(({ a, b }) => {
    if (busy.has(a.id) || busy.has(b.id)) return false;
    const others = (x, y) => [...near.get(x.id)].filter(id => id !== y.id).sort().join(",");
    if (others(a, b) !== others(b, a)) return false;
    busy.add(a.id);
    busy.add(b.id);
    return true;
  });
}

// ---- Сверка ----

let queue = [];
const checking = new Set();
let started = []; // когда начинали за последний час
let generation = 0;
let working = Promise.resolve();
const running = new Set();

function retryAt(err) {
  return err ? err.at + RETRY_MIN[Math.min(Math.max(1, err.n), RETRY_MIN.length) - 1] * 60000 : 0;
}

/** Что сверить: файл в облаке без отпечатка того же размера, что играющий файл другой раздачи. */
function planChecks(seen) {
  const now = deps.now();
  const out = [];
  for (const { r, f } of seen.unknown) {
    const near = seen.bySize.get(f.s);
    if (!near || !present(r) || retryAt(f.err) > now) continue;
    let main = null;
    const wanted = near.some(x => {
      if (x.r === r) return false;
      if (x.r.card === r.card) return true;
      main ??= db.layout(r).at.has(f.p);
      return main && x.main;
    });
    if (wanted) out.push({ r, f });
  }
  return out;
}

let linkOf = () => null; // (ref, путь) → ссылка провайдера: даёт cards.js (ссылки на диске не храним)
let afterCheck = () => {};

async function check({ r, f }) {
  const gen = generation;
  let fp = null;
  try {
    const link = onLinks(r).map(l => linkOf(l.ref, db.pathAt(f, l.ref))).find(Boolean);
    if (!link) throw new Error("нет ссылки");
    fp = String((await deps.fingerprint(link, f.s)) || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(fp)) throw new Error("нет отпечатка");
  } catch (err) {
    if (gen !== generation) return;
    f.err = { n: (f.err?.n || 0) + 1, at: deps.now() };
    // ни ссылки, ни пути в журнал: только номер раздачи и причина
    console.warn(`[cards] сверка файла раздачи ${r.links.at(-1)?.ref || r.k} (${f.err.n}): ${String(err && err.message).replace(/https?:\/\/\S+/g, "…").slice(0, 120)}`);
    db.changed();
    afterCheck();
    return;
  }
  if (gen !== generation) return;
  f.fp = fp;
  delete f.err;
  db.changed();
  afterCheck();
}

function pump() {
  if (!config.HLS_ENABLED || !config.HLS_CARD_CHECK) return;
  const now = deps.now();
  started = started.filter(t => now - t < 3600e3);
  while (checking.size < CHECK_PARALLEL && started.length < CHECKS_PER_HOUR && queue.length) {
    const next = queue.shift();
    const key = `${next.r.k}|${next.f.p}`;
    if (checking.has(key) || next.f.fp || retryAt(next.f.err) > now || db.allReleases().get(next.r.k) !== next.r) continue;
    checking.add(key);
    started.push(now);
    const job = check(next).catch(err => console.warn("[cards] сверка:", err && err.message)).finally(() => {
      checking.delete(key);
      running.delete(job);
      pump();
    });
    running.add(job);
  }
}

// ---- Проход ----

let settling = false;

/**
 * Связать и склеить то, что уже подтверждено, и поставить на сверку остальное. Синхронно, без сети (сверка — в фоне).
 * verify: false — только посчитать (список сайта).
 */
function settle({ verify = true } = {}) {
  if (settling) return 0;
  settling = true;
  let merged = 0;
  try {
    const linked = new Set();
    let seen;
    for (let round = 0; ; round++) {
      seen = scan();
      linkSame(seen, linked);
      if (round >= ROUNDS_MAX) break;
      const todo = pickMerges(seen);
      if (!todo.length) break;
      for (const { a, b, evidence } of todo) {
        mergeCards(a, b, evidence);
        linked.add(a.id);
        merged++;
      }
    }
    for (const id of new Set([...linked].map(x => db.card(x)).filter(Boolean))) {
      unifyProgress(id);
      audioLinked(id);
    }
    if (verify) {
      queue = planChecks(seen);
      // очередь стартует после ответа: список библиотеки её не ждёт
      working = working.then(pump);
    }
  } finally {
    settling = false;
  }
  return merged;
}

async function idle() {
  for (;;) {
    await working;
    if (!running.size) return;
    await Promise.all([...running]);
  }
}

function setHooks(hooks) {
  linkOf = hooks.linkOf;
  afterCheck = hooks.afterCheck;
}

function reset() {
  generation++;
  queue = [];
  checking.clear();
  started = [];
}

module.exports = {
  deps, setHooks, bindFile, matchFile, shape, places, placeNewFiles, setSlot, unifyProgress, audioLinked,
  mergeCards, absorbRelease, unmerge, settle, idle, reset
};

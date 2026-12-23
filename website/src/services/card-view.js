"use strict";

// Что сайт показывает и играет по карточкам (docs/HLS.md §21.3): список ?hls=1, одна карточка, файл для variant-url,
// готовое для заказа. Облако не нужно: список облака лишь добавляет ссылки, размер и статус.

const assets = require("./hls-store");
const aiRev = () => { try { return require("./aititle").rev(); } catch { return 0; } };
const hls = require("./hls");
const db = require("./card-store");
const cards = require("./cards");
const updates = require("./card-updates");
const L = require("../../public/library-model.js");

const baseName = p => String(p).split("/").pop();
const isVideoItem = f => !!f && typeof f.path === "string" && (f.type === undefined || f.type === "file") &&
  (hls.isVideoPath ? hls.isVideoPath(f.path) : hls.videoFiles([f]).length > 0);

/** Версия места, которой играть: готовая важнее архивной, из равных — главной раздачи (обновление). */
function best(slot) {
  let out = null;
  for (const x of slot.files) {
    const rank = db.rankFile(x.f);
    if (rank && (!out || rank > out.rank)) out = { ...x, rank };
  }
  return out;
}

/** Из каких файлов места можно взять выбранную версию: она сама, потом те же ассет и сдвиг у других раздач. */
const sameVersion = (slot, pick) =>
  [pick, ...slot.files.filter(x => x.f !== pick.f && x.f.h === pick.f.h && (x.f.sh || 0) === (pick.f.sh || 0))];

/** Карточка по id: своему, прежнему или id её раздачи. */
function cardOf(id) {
  const c = db.card(id);
  if (c) return c;
  const r = db.releaseOfRef(id);
  return r ? db.card(r.card) : null;
}

const SEASON_TOKEN = /[\s._-]*(?:[([]\s*)?(?<![\p{L}\p{N}])(?:s\d{1,2}(?:e\d{1,3})?|season[\s._:]*\d{1,2}|сезон[\s._:]*\d{1,2}|\d{1,2}(?:[\s._-]*й)?[\s._]*сезон)(?![\p{L}\p{N}])(?:\s*[)\]])?/giu;

/** Имя записи сериала: раздача первого сезона без пометки сезона и серии («Show.S01.1080p» → «Show.1080p»). */
function showName(shown, at) {
  let first = null;
  for (const x of shown) {
    const slot = x.slot || x;
    const h = at.get(slot.path);
    if (!h || (!x.slot && !best(slot))) continue;
    const order = [h.s > 0 ? h.s : 999, h.e];
    if (!first || order[0] < first.order[0] || (order[0] === first.order[0] && order[1] < first.order[1])) first = { order, r: slot.files.at(-1).r };
  }
  if (!first || !first.r.name) return "";
  const name = first.r.name.replace(SEASON_TOKEN, "").replace(/^[\s._-]+/, "").trim();
  return /\p{L}{2}/u.test(L.escapeTitle(name)) ? name : first.r.name;
}

/** Элемент списка сайта или null — играть нечего. cloud(ref) → { m, files: Map(путь → файл) } готовой раздачи облака. */
function siteItem(c, cloud) {
  const shown = new Map(); // путь места → { slot, pick }
  for (const slot of db.slots(c).list) {
    const pick = best(slot);
    if (pick) shown.set(slot.path, { slot, pick });
  }
  if (!shown.size) return null;
  const rels = db.ordered(c);
  const liveOf = r => {
    for (let i = r.links.length - 1; i >= 0; i--) {
      const l = r.links[i];
      const x = db.releaseOfRef(l.ref) === r ? cloud(l.ref) : null;
      if (x) return { ref: l.ref, ...x };
    }
    return null;
  };
  const live = new Map(rels.map(r => [r, liveOf(r)]));
  const main = rels.find(r => live.get(r)) || null;
  const { type, at } = updates.shape(c);
  let movieMain = null;
  if (type === "movie") {
    let bestAt = Infinity;
    for (const [path, { slot }] of shown) {
      if (!at.has(path)) continue;
      const i = rels.indexOf(slot.files[0].r);
      if (i < bestAt) [bestAt, movieMain] = [i, path];
    }
  }

  const show = db.isShow(c) && type === "series";
  // прежние адреса частей: «id|путь» → место (у сезонов бывают одинаковые пути)
  const from = new Map();
  if (show) {
    for (const id of db.idsOf(c)) {
      for (const r of db.formerReleases(c, id)) {
        for (const f of r.files) {
          if (!db.isVideo(f)) continue;
          const path = db.slotOf(f);
          if (!from.has(path)) from.set(path, new Set());
          from.get(path).add(`${id}|${db.pathAt(f, id)}`);
        }
      }
    }
  }

  const fileFor = ({ slot, pick }) => {
    let out = null;
    for (const x of sameVersion(slot, pick)) {
      const box = live.get(x.r);
      const src = box && box.files.get(db.pathAt(x.f, box.ref));
      if (!src) continue;
      out = { ...src, path: slot.path };
      break;
    }
    out ||= { name: baseName(pick.f.p), path: slot.path, type: "file", size: pick.f.s || null, sourceLink: null };
    const other = new Set();
    for (const x of slot.files) for (const p of [x.f.p, ...Object.values(x.f.at || {})]) if (p !== slot.path) other.add(p);
    if (other.size) out.was = [...other]; // старые ссылки ?f=
    if (from.has(slot.path)) out.from = [...from.get(slot.path)];
    const h = at.get(slot.path);
    if (type === "movie") {
      if (slot.path === movieMain) out.at = [];
    } else if (h && Number.isFinite(h.e)) {
      out.at = type === "collection" ? [1, h.e, h.title || baseName(slot.path)] : [h.s, h.e];
    }
    return out;
  };

  const files = [];
  const added = new Set();
  const box = main && live.get(main);
  if (box) {
    for (const item of box.m.files) {
      if (!isVideoItem(item)) {
        files.push(item); // субтитры, озвучки, папки — как были
        continue;
      }
      const f = db.fileOf(main, item.path, box.ref);
      const path = f && db.slotOf(f);
      if (!path || !shown.has(path) || added.has(path)) continue;
      added.add(path);
      files.push(fileFor(shown.get(path)));
    }
  }
  for (const [path, x] of shown) if (!added.has(path)) files.push(fileFor(x));

  const first = rels[0];
  const sum = [...shown.values()].reduce((n, x) => n + (x.pick.f.s || 0), 0);
  const size = (show && sum) || first.size || (box && box.m.size) || sum;
  const seasons = show ? new Set([...shown.keys()].map(path => at.get(path)?.s).filter(Number.isFinite)).size : 0;
  const out = {
    ...(box ? box.m : { status: "Ready", hash: null, gone: true }),
    id: Number(c.id),
    name: (show && showName(shown.values(), at)) || first.name || (box && box.m.name) || baseName(files.find(isVideoItem).path),
    statusCode: 4,
    size,
    downloaded: box ? box.m.downloaded : size,
    files
  };
  if (files.some(f => f.at)) out.layout = type === "movie" ? "movie" : "series";
  if (seasons > 1) out.seasons = seasons;
  const others = db.idsOf(c).filter(id => id !== c.id);
  if (others.length) out.aliases = others;
  return out;
}

let siteListMemo = null;

/** Список сайта: всё готовое на CDN и в архиве. magnets — список облака ([] — облако недоступно). */
function siteList(magnets) {
  cards.init();
  const list = Array.isArray(magnets) ? magnets : [];
  const canMemo = typeof assets.rev === "function";
  // запомненный список годен, пока те же облако, записи, ассеты и ответы ИИ (принятое название меняет вид записи)
  const fresh = () => canMemo && siteListMemo && siteListMemo.magnets === magnets && siteListMemo.dbRev === db.rev() &&
    siteListMemo.hlsRev === assets.rev() && siteListMemo.aiRev === aiRev();
  if (fresh()) return siteListMemo.result;
  for (const m of list) {
    if (!m || m.id === undefined) continue;
    const r = db.releaseOfRef(m.id);
    if (!r || (!r.full && Array.isArray(m.files) && m.files.length)) cards.learn(m);
  }
  cards.catchUp();
  if (fresh()) return siteListMemo.result;
  const byRef = new Map();
  for (const m of list) if (m && Number(m.statusCode) === 4 && Array.isArray(m.files)) byRef.set(String(m.id), { m, files: null });
  const cloud = ref => {
    const x = byRef.get(ref);
    if (!x) return null;
    x.files ||= new Map(x.m.files.filter(f => f && typeof f.path === "string").map(f => [db.normPath(f.path), f]));
    return x;
  };
  const out = [];
  const done = new Set();
  const add = c => {
    if (!c || done.has(c.id)) return;
    done.add(c.id);
    if (c.hidden) return;
    const item = siteItem(c, cloud);
    if (item) out.push(item);
  };
  // порядок облака, за ним — карточки без раздачи, новые первыми
  for (const m of list) {
    const r = m ? db.releaseOfRef(m.id) : null;
    if (r) add(db.card(r.card));
  }
  for (const c of [...db.allCards().values()].sort((a, b) => b.seq - a.seq)) add(c);
  if (canMemo) siteListMemo = { magnets, dbRev: db.rev(), hlsRev: assets.rev(), aiRev: aiRev(), result: out };
  return out;
}

const shows = c => !!c && !c.hidden && db.slots(c).list.some(slot => best(slot));

/** Карточка как раздача — для сведений о фильме и названия ИИ: { id, name, size, statusCode, files: все файлы }. */
function item(id) {
  cards.init();
  const c = cardOf(id);
  if (!shows(c)) return null;
  const r = db.ordered(c)[0];
  const files = r.files.filter(db.isVideo).map(f => ({ name: baseName(f.p), path: f.p, size: f.s || null, type: "file" }));
  const name = db.isShow(c) ? showName(db.slots(c).list, updates.shape(c).at) : "";
  return { id: Number(c.id), name: name || r.name || baseName(r.files[0]?.p || ""), size: r.size || 0, statusCode: 4, files };
}

/**
 * Файл карточки для variant-url → { card, slot, ref, path, size, live, lost } — раздача и путь той версии, которой играть;
 * live: false — в облаке её нет, играет CDN. Играть нечего — null.
 */
function variant(id, path) {
  cards.init();
  cards.catchUp();
  const c = cardOf(id);
  if (!c || c.hidden) return null;
  const slot = db.slotAt(c, id, path);
  const pick = slot && best(slot);
  if (!pick) return null;
  const options = sameVersion(slot, pick);
  let chosen = null;
  for (const want of [true, null, false]) {
    for (const x of options) {
      const link = x.r.links.filter(l => (want === false || l.on === want) && db.releaseOfRef(l.ref) === x.r).at(-1);
      if (!link) continue;
      chosen = { ...x, link };
      break;
    }
    if (chosen) break;
  }
  if (!chosen) return null;
  updates.bindFile(chosen.r, chosen.f, pick.f.h, pick.f.sh);
  return {
    card: c.id,
    slot: slot.path,
    ref: chosen.link.ref,
    path: db.pathAt(chosen.f, chosen.link.ref),
    size: chosen.f.s || 0,
    live: chosen.link.on !== false,
    lost: pick.rank === 1
  };
}

/** Сведения о видео из manifest готовой версии — без облака и ffprobe. */
function metadata(id, path) {
  cards.init();
  const c = cardOf(id);
  const slot = c && db.slotAt(c, id, path);
  const pick = slot && best(slot);
  if (!pick) return null;
  const a = db.assetOf(pick.f);
  const profile = hls.liveProfile(a) || hls.coldProfile(a);
  const man = profile ? a.profiles[profile].manifest : null;
  const v = man && Array.isArray(man.video) ? man.video[0] : null;
  if (!v || !v.width || !v.height) return null;
  const rate = Number(v.avg_bandwidth || v.bandwidth) || 0;
  const ms = Number(a.duration_ms || man.duration_ms) || 0;
  return {
    width: v.width,
    height: v.height,
    codec: hls.videoCodecOf(pick.f.h, profile) || null,
    bitrate: rate || null,
    bitrateMbps: rate ? Math.round(rate / 100000) / 10 : null,
    durationSec: ms ? Math.round(ms / 1000) : null,
    frameRate: v.fps ? String(v.fps) : null
  };
}

// ---- Заказ ----

/** Карточки с готовым: [{ id, ids, names }] — для поиска готового по названию фильма. */
function readyCards() {
  cards.init();
  cards.catchUp();
  const out = [];
  for (const c of db.allCards().values()) {
    if (c.hidden || !db.slots(c).list.some(slot => slot.files.some(x => db.playsFile(x.f)))) continue;
    const names = new Set();
    for (const r of db.releasesOf(c)) {
      if (r.name) names.add(r.name);
      const vids = r.files.filter(db.isVideo);
      // у одиночного файла название бывает только в нём самом
      if (vids.length === 1) names.add(baseName(vids[0].p).replace(/\.[a-z0-9]{1,6}$/i, ""));
    }
    out.push({ id: c.id, ids: db.idsOf(c), names: [...names], show: db.isShow(c) });
  }
  return out;
}

/** Готовое карточки: { movie: { path, hls_id } | null, files: [{ path (места), hls_id, paths, at, ep }] }. */
function readyFiles(id) {
  cards.init();
  const c = db.card(id);
  if (!c || c.hidden) return { movie: null, files: [] };
  const { type, at } = updates.shape(c);
  const files = [];
  const all = [];
  for (const slot of db.slots(c).list) {
    const pick = best(slot);
    const x = {
      path: slot.path,
      paths: [...new Set(slot.files.map(y => y.f.p))],
      ep: slot.files.find(y => Array.isArray(y.f.ep))?.f.ep || null,
      at: type === "series" ? at.get(slot.path) || null : null,
      hls_id: pick && pick.rank >= 2 ? pick.f.h : null,
      size: Math.max(0, ...slot.files.map(y => y.f.s || 0)),
      main: type === "movie" && at.has(slot.path)
    };
    all.push(x);
    if (x.hls_id) files.push(x);
  }
  // фильм готов, когда готов основной файл, а не бонус
  const largest = all.reduce((a, b) => (!a || b.size > a.size ? b : a), null);
  const movie = files.find(x => x.main) || (largest && largest.hls_id ? largest : null);
  return { movie: movie ? { path: movie.path, hls_id: movie.hls_id } : null, files };
}

module.exports = { siteList, item, variant, metadata, readyCards, readyFiles };

'use strict';

// Закодированное, но ещё не выгруженное (work/.ready/<ключ>/): после проверки (verify) папка профиля переезжает сюда
// вместе с meta.json. Выгрузка упала окончательно, воркер остановили или POST done не прошёл — при повторе того же
// задания кодирование пропускается: сразу выгрузка в ту же временную папку на CDN (rsync --partial докачивает).
// Ключ — hls_id, профиль, отпечаток исходника и аргументы ffmpeg (без путей): другие настройки кодирования — другой ключ.
// Хранится не больше readyKeep(cfg) записей (не меньше KEEP) и не дольше MAX_AGE_MS; после done запись удаляется.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const READY_DIR = '.ready';
const KEEP = 2;
const MAX_AGE_MS = 48 * 3600 * 1000;
const KEY_RE = /^[0-9a-f]{16}\.(v1|v1-copy)\.[0-9a-f]{16}$/;

const readyRoot = (cfg) => path.join(cfg.workDir, READY_DIR);

// Записи заданий, которые сейчас в работе (выгружаются или ждут очереди на выгрузку, worker.runLoop): подрезка их не
// трогает. Без этого четвёртое закодированное задание удаляло папку того, что грузилось на CDN (rsync exit 24
// «files vanished»), и повтор кодировал фильм с нуля.
const busy = new Set();

/** Задание закончило с записью (done, ошибка, отмена): она снова подчиняется KEEP и сроку. */
function releaseReady(key) {
  busy.delete(String(key || ''));
}

/** Ключ записи: аргументы ffmpeg с подставленными SRC/OUT вместо адреса зеркала и папки. */
function readyKey(hlsId, profile, fingerprint, sigArgs) {
  const h = crypto.createHash('sha1').update(`${fingerprint}\n${JSON.stringify(sigArgs)}`).digest('hex').slice(0, 16);
  return `${hlsId}.${profile}.${h}`;
}

/**
 * Несколько воркеров на одной машине (vast: work1/, work2/ рядом): задание после перезапуска может достаться соседу.
 * Запись того же ключа в <соседняя папка>/.ready/ забираем себе переносом (одна ФС) — без кодирования заново.
 * Одно задание в аренде у одного воркера, так что сосед этой записью сейчас не пользуется.
 */
function adoptSibling(cfg, key, dir) {
  const own = path.resolve(cfg.workDir);
  const parent = path.dirname(own);
  let names;
  try { names = fs.readdirSync(parent); } catch { return false; }
  for (const n of names) {
    const other = path.join(parent, n);
    if (other === own) continue;
    const src = path.join(other, READY_DIR, key);
    try {
      if (!fs.statSync(src).isDirectory()) continue;
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      fs.renameSync(src, dir);
      return true;
    } catch { /* нет такой записи или не перенеслась — следующий */ }
  }
  return false;
}

/**
 * Сколько закодированных, но не выгруженных записей лежит в .ready/ этого воркера и соседей на той же машине (диск общий).
 * После перезапуска воркер о них не знает (очередь выгрузки в памяти пуста), а место они занимают.
 */
function pendingReady(cfg, { skipBusy = false } = {}) {
  const own = path.resolve(cfg.workDir);
  const dirs = [own];
  try {
    for (const n of fs.readdirSync(path.dirname(own))) {
      const d = path.join(path.dirname(own), n);
      if (d !== own) dirs.push(d);
    }
  } catch { /* только своя */ }
  let n = 0;
  for (const d of dirs) {
    // skipBusy — без своих записей, которые сейчас выгружаются (соседские «в работе» отсюда не видны — считаются)
    try { n += fs.readdirSync(path.join(d, READY_DIR)).filter((x) => KEY_RE.test(x) && !(skipBusy && busy.has(x))).length; } catch { /* нет .ready */ }
  }
  return n;
}

/** Готовая запись или null: meta.json читается, папка профиля и её manifest.json на месте. */
function loadReady(cfg, key) {
  if (!KEY_RE.test(key)) return null;
  const dir = path.join(readyRoot(cfg), key);
  if (!fs.existsSync(dir)) adoptSibling(cfg, key, dir);
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    const outDir = path.join(dir, meta.profile);
    if (meta.key !== key || !fs.existsSync(path.join(outDir, 'manifest.json')) || !meta.out || !meta.tmpName) return null;
    busy.add(key); // повтор задания выгружает её — пока он идёт, не подрезать
    return { ...meta, outDir };
  } catch {
    return null;
  }
}

/** Перенести проверенную папку профиля в .ready/<key>/ и записать meta.json. → { ...meta, outDir }. */
function saveReady(cfg, key, outDir, meta) {
  const dir = path.join(readyRoot(cfg), key);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, meta.profile);
  fs.renameSync(outDir, target);
  const full = { ...meta, key, at: Date.now() };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(full));
  busy.add(key);
  pruneReady(cfg, { keepKey: key });
  return { ...full, outDir: target };
}

function dropReady(cfg, key) {
  releaseReady(key);
  if (KEY_RE.test(String(key || ''))) fs.rmSync(path.join(readyRoot(cfg), key), { recursive: true, force: true });
}

/**
 * Сколько записей держать: не меньше, чем закодированных заданий может одновременно ждать выгрузки и выгружаться
 * (uploadQueue + uploadConcurrency). С KEEP = 2 перезапуск воркера с очередью выгрузок (busy после старта пуст) удалял
 * закодированное сверх двух — и повтор этих заданий кодировал фильмы заново (27.11, vast: 4 записи в .ready).
 */
function readyKeep(cfg) {
  const n = (x) => (Number.isFinite(Number(x)) ? Math.max(0, Math.floor(Number(x))) : 0);
  return Math.max(KEEP, n(cfg?.uploadQueue) + n(cfg?.uploadConcurrency));
}

/** Старше MAX_AGE_MS и сверх readyKeep (самые старые) — удалить; keepKey и записи заданий в работе не трогать. → сколько удалено. */
function pruneReady(cfg, { keepKey = null, now = Date.now(), keep = readyKeep(cfg), maxAgeMs = MAX_AGE_MS } = {}) {
  const root = readyRoot(cfg);
  let entries;
  try { entries = fs.readdirSync(root); } catch { return 0; }
  let keepLeft = keep;
  const list = [];
  for (const name of entries) {
    if (busy.has(name)) continue;
    if (name === keepKey) { keepLeft--; continue; }
    let at = 0;
    try { at = Number(JSON.parse(fs.readFileSync(path.join(root, name, 'meta.json'), 'utf8')).at) || 0; } catch { /* битая запись */ }
    list.push({ name, at });
  }
  list.sort((a, b) => b.at - a.at);
  let n = 0;
  list.forEach((e, i) => {
    if (!KEY_RE.test(e.name) || !e.at || now - e.at > maxAgeMs || i >= keepLeft) {
      fs.rmSync(path.join(root, e.name), { recursive: true, force: true });
      n++;
    }
  });
  return n;
}

module.exports = { READY_DIR, readyKey, loadReady, saveReady, dropReady, releaseReady, pruneReady, readyKeep, pendingReady, KEEP, MAX_AGE_MS, _busy: busy };

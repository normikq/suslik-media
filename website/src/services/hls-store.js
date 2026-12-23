"use strict";

const fs = require("fs");
const { EventEmitter } = require("events");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");

// ---- Хранилище HLS (docs/HLS.md §3) -----------------------------------------------------------------------------
// Три JSON-файла в DATA_DIR, запись через makeJsonWriter (атомарно, с задержкой):
//   hls-assets.json  — hls_id → ассет (отпечаток, монтаж, серия, длительность, источник, профили на CDN);
//   hls-aliases.json — "<adId>|<путь>" → { hls_id, shift_ms }: этот файл раздачи играет этот ассет со сдвигом;
//   hls-queue.json   — job_id → задание кодировщика.
// Холодный архив (§17) хранится в записи версии (profiles[<профиль>]) и переживает перезапуск вместе с ассетом:
//   archived, archive_bytes, archived_at — копия проверена в архиве; status "cold" — вытеснена с CDN, есть в архиве;
//   restore_requested_at, restore_attempts, restore_timeouts, restore_error, restore_user, restore_file — запрос возврата.
// Индексы в памяти строятся при старте и поддерживаются при каждом изменении:
//   byFingerprint — отпечаток → hls_id; byReuseKey — "canonical_id|edition|episode" → Set(hls_id);
//   byAlias — hls_id → Set(ключей алиасов) (обратный индекс: вытеснение ассета удаляет его алиасы);
//   jobByFile — "<adId>|<путь>" → job_id, jobByHls — hls_id → job_id (дедупликация очереди, §11).
// Задания «звук» (§18, type: "audio") в индексы файлов не входят: у них нет файла, только hls_id и профиль.
// У ассета внешние озвучки (§18): ext_audio — ключ дорожки → { dir: "xN", … }, pending_delete_paths — [{profile, path}].
// Логика (что ставить, что отвечать воркеру) — в services/hls.js; здесь только данные и индексы.

// "alias" { ad_id, path, hls_id, shift_ms } — файл связан с ассетом (записи каталога, services/cards.js)
const events = new EventEmitter();

let assets = new Map();
let aliases = new Map();
let jobs = new Map();
let assetRev = 0;

const byFingerprint = new Map();
const byReuseKey = new Map();
const byAlias = new Map();
const aliasesByAdId = new Map();
const jobByFile = new Map();
const jobByHls = new Map();
const jobsByHls = new Map();
const pendingRestoreAssets = new Set();
const pendingDeleteAssets = new Set();

function readJson(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

const persistAssets = makeJsonWriter(config.HLS_ASSETS_FILE, () => Object.fromEntries(assets), 2000);
const persistAliases = makeJsonWriter(config.HLS_ALIASES_FILE, () => Object.fromEntries(aliases), 2000);
const persistQueue = makeJsonWriter(config.HLS_QUEUE_FILE, () => Object.fromEntries(jobs), 2000);

const fileKey = (adId, path) => `${adId}|${path}`;

/**
 * Ключ переиспользования (§8): "canonical_id|edition|episode". Без canonical_id — null (только отпечаток).
 * У сериала (canonical_id "s:…") без распознанного номера серии — тоже null: canonical_id один на весь сезон.
 */
function reuseKeyOf(a) {
  if (!a || typeof a.canonical_id !== "string" || !a.canonical_id) return null;
  const episode = a.episode || "";
  if (a.canonical_id.startsWith("s:") && !episode) return null;
  return `${a.canonical_id}|${a.edition || "default"}|${episode}`;
}

function addTo(map, key, value) {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}

function removeFrom(map, key, value) {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (!set.size) map.delete(key);
}

function hasPendingRestore(a) {
  if (!a?.profiles) return false;
  for (const v of Object.values(a.profiles)) {
    if (v?.status === "cold" && v.restore_requested_at) return true;
  }
  return false;
}

function hasPendingDelete(a) {
  return (Array.isArray(a?.pending_delete) && a.pending_delete.length > 0) ||
    (Array.isArray(a?.pending_delete_paths) && a.pending_delete_paths.length > 0);
}

function indexAsset(id, a) {
  if (a.fingerprint) byFingerprint.set(a.fingerprint, id);
  const rk = reuseKeyOf(a);
  if (rk) addTo(byReuseKey, rk, id);
  if (hasPendingRestore(a)) pendingRestoreAssets.add(id);
  if (hasPendingDelete(a)) pendingDeleteAssets.add(id);
}

function unindexAsset(id, a) {
  if (a.fingerprint && byFingerprint.get(a.fingerprint) === id) byFingerprint.delete(a.fingerprint);
  const rk = reuseKeyOf(a);
  if (rk) removeFrom(byReuseKey, rk, id);
  pendingRestoreAssets.delete(id);
  pendingDeleteAssets.delete(id);
}

const isAudioJob = j => !!j && j.type === "audio";

// Под какими ключами задание стоит в индексах: putJob получает тот же объект, уже изменённый на месте (startEncode
// меняет hls_id), и снимать его надо по прежним ключам, иначе старая запись остаётся и jobsForHls отдаёт чужое задание
const jobKeys = new Map(); // id → { hls, fk }

function indexJob(id, j) {
  const keys = { hls: j.hls_id || null, fk: isAudioJob(j) ? null : fileKey(j.ad_id, j.path) };
  jobKeys.set(id, keys);
  if (keys.hls) addTo(jobsByHls, keys.hls, id);
  if (isAudioJob(j)) return;
  jobByFile.set(keys.fk, id);
  if (keys.hls) jobByHls.set(keys.hls, id);
}

function unindexJob(id, j) {
  const keys = jobKeys.get(id) || { hls: j.hls_id || null, fk: isAudioJob(j) ? null : fileKey(j.ad_id, j.path) };
  jobKeys.delete(id);
  if (keys.hls) removeFrom(jobsByHls, keys.hls, id);
  if (keys.fk && jobByFile.get(keys.fk) === id) jobByFile.delete(keys.fk);
  if (keys.hls && jobByHls.get(keys.hls) === id) jobByHls.delete(keys.hls);
}

function rebuildIndexes() {
  for (const m of [byFingerprint, byReuseKey, byAlias, aliasesByAdId, jobByFile, jobByHls, jobsByHls, jobKeys, pendingRestoreAssets, pendingDeleteAssets]) m.clear();
  for (const [id, a] of assets) indexAsset(id, a);
  for (const [key, al] of aliases) {
    if (al && al.hls_id) addTo(byAlias, al.hls_id, key);
    const bar = key.indexOf("|");
    if (bar > 0) addTo(aliasesByAdId, key.slice(0, bar), key);
  }
  for (const [id, j] of jobs) indexJob(id, j);
}

function load() {
  assets = new Map(Object.entries(readJson(config.HLS_ASSETS_FILE)).filter(([, a]) => a && typeof a === "object"));
  aliases = new Map(Object.entries(readJson(config.HLS_ALIASES_FILE)).filter(([, a]) => a && typeof a.hls_id === "string"));
  jobs = new Map(Object.entries(readJson(config.HLS_QUEUE_FILE)).filter(([, j]) => j && (isAudioJob(j) ? typeof j.hls_id === "string" && Array.isArray(j.keys) : j.ad_id != null && typeof j.path === "string")));
  rebuildIndexes();
  assetRev++;
}
load();

// ---- Ассеты ----

function getAsset(id) {
  return assets.get(id) || null;
}

/** Записать ассет целиком (новый или изменённый: индексы пересчитываются по старой и новой записи). */
function putAsset(id, a) {
  const old = assets.get(id);
  if (old) unindexAsset(id, old);
  assets.set(id, a);
  indexAsset(id, a);
  assetRev++;
  persistAssets();
  return a;
}

/** Обновить last_access ассета без переиндексации и без сдвига rev (не чаще раза в минуту, запись через 30 с). */
function touchAsset(id, ts) {
  const a = assets.get(id);
  if (!a) return false;
  if (a.last_access && ts - a.last_access < 60) return true;
  a.last_access = ts;
  persistAssets(30_000);
  return true;
}

/** Удалить ассет и все его алиасы. */
function deleteAsset(id) {
  const old = assets.get(id);
  if (!old) return false;
  unindexAsset(id, old);
  assets.delete(id);
  assetRev++;
  persistAssets();
  for (const key of [...(byAlias.get(id) || [])]) deleteAlias(key);
  return true;
}

function pendingRestoreIds() {
  return [...pendingRestoreAssets];
}

function pendingDeleteIds() {
  return [...pendingDeleteAssets];
}

function assetByFingerprint(fp) {
  const id = fp ? byFingerprint.get(fp) : null;
  return id ? { id, asset: assets.get(id) } : null;
}

/** hls_id ассетов с этим ключом переиспользования. */
function assetsByReuseKey(key) {
  return key ? [...(byReuseKey.get(key) || [])] : [];
}

// ---- Алиасы ----

function getAlias(adId, path) {
  return aliases.get(fileKey(adId, path)) || null;
}

function setAlias(adId, path, hlsId, shiftMs = 0) {
  const key = fileKey(adId, path);
  const old = aliases.get(key);
  if (old) removeFrom(byAlias, old.hls_id, key);
  aliases.set(key, { hls_id: hlsId, shift_ms: shiftMs });
  addTo(byAlias, hlsId, key);
  addTo(aliasesByAdId, String(adId), key);
  persistAliases();
  events.emit("alias", { ad_id: String(adId), path, hls_id: hlsId, shift_ms: shiftMs });
}

function deleteAlias(key) {
  const old = aliases.get(key);
  if (!old) return false;
  removeFrom(byAlias, old.hls_id, key);
  const bar = key.indexOf("|");
  if (bar > 0) removeFrom(aliasesByAdId, key.slice(0, bar), key);
  aliases.delete(key);
  persistAliases();
  return true;
}

/** Удалить алиасы всех файлов раздачи. Возвращает, сколько удалено. */
function deleteAliasesOf(adId) {
  const set = aliasesByAdId.get(String(adId));
  if (!set || !set.size) return 0;
  let n = 0;
  for (const key of [...set]) if (deleteAlias(key)) n++;
  return n;
}

function aliasesOfAdId(adId) {
  const set = aliasesByAdId.get(String(adId));
  return set ? [...set] : [];
}

function aliasesOf(hlsId) {
  return [...(byAlias.get(hlsId) || [])];
}

// ---- Задания ----

function getJob(id) {
  return jobs.get(id) || null;
}

function putJob(id, j) {
  const old = jobs.get(id);
  if (old) unindexJob(id, old);
  jobs.set(id, j);
  indexJob(id, j);
  persistQueue();
  return j;
}

/** Запланировать сохранение очереди после обновления прогресса задания (без переиндексации). */
function touchJobProgress(jobId) {
  if (!jobs.has(jobId)) return false;
  persistQueue(30_000);
  return true;
}

function deleteJob(id) {
  const old = jobs.get(id);
  if (!old) return false;
  unindexJob(id, old);
  jobs.delete(id);
  persistQueue();
  return true;
}

function jobForFile(adId, path) {
  const id = jobByFile.get(fileKey(adId, path));
  return id ? jobs.get(id) || null : null;
}

function jobForHls(hlsId) {
  const id = hlsId ? jobByHls.get(hlsId) : null;
  return id ? jobs.get(id) || null : null;
}

/** Все задания (видео и звук) для ассета hls_id. */
function jobsForHls(hlsId) {
  const ids = hlsId ? jobsByHls.get(String(hlsId)) : null;
  if (!ids || !ids.size) return [];
  const out = [];
  for (const id of ids) {
    const j = jobs.get(id);
    if (j && j.hls_id === String(hlsId)) out.push(j); // страховка: только задания этого ассета
  }
  return out;
}

/** Удалить задания раздачи. Возвращает, сколько удалено. */
function deleteJobsOf(adId) {
  let n = 0;
  for (const [id, j] of [...jobs]) if (!isAudioJob(j) && String(j.ad_id) === String(adId) && deleteJob(id)) n++;
  return n;
}

/** Записать на диск сейчас (тесты, остановка). */
function flush() {
  persistAssets.flush();
  persistAliases.flush();
  persistQueue.flush();
}

/** Для тестов: очистить память (reload — заново прочитать файлы). */
function _reset({ reload = false } = {}) {
  if (reload) return load();
  assets = new Map();
  aliases = new Map();
  jobs = new Map();
  rebuildIndexes();
  assetRev++;
}

module.exports = {
  events,
  fileKey,
  isAudioJob,
  reuseKeyOf,
  rev: () => assetRev,
  getAsset,
  putAsset,
  touchAsset,
  deleteAsset,
  pendingRestoreIds,
  pendingDeleteIds,
  assetByFingerprint,
  assetsByReuseKey,
  getAlias,
  setAlias,
  deleteAlias,
  deleteAliasesOf,
  aliasesOfAdId,
  aliasesOf,
  getJob,
  putJob,
  touchJobProgress,
  deleteJob,
  jobForFile,
  jobForHls,
  jobsForHls,
  deleteJobsOf,
  allAssets: () => assets,
  allAliases: () => aliases,
  allJobs: () => jobs,
  flush,
  _reset,
  _indexes: { byFingerprint, byReuseKey, byAlias, aliasesByAdId, jobByFile, jobByHls, jobsByHls, pendingRestoreAssets, pendingDeleteAssets }
};

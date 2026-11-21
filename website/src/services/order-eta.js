"use strict";

// Прогноз заказа (docs/AI-ORDER.md §2.8): «готово около 21:40» = очередь впереди + своё. Своё = скачивание исходника
// (если раздача не готова в AllDebrid) + кодирование + выгрузка на CDN. Скорости — скользящее среднее (EWMA) по замерам:
// скорость кодирования ×N к длительности (v1 и v1-copy отдельно) и скорость выгрузки — с воркера (поля encode_speed и
// upload_bps в /internal/hls/progress и /done), скорость скачивания — по опросу AllDebrid в заказах (services/orders.js).
// До первых замеров (и со старым воркером без этих полей) — ×8 кодирование, 1 МБ/с выгрузка, 2 МБ/с скачивание.
// Замеры хранятся в DATA_DIR/order-eta.json. Прогноз показывается с округлением вверх до 5 мин.

const fs = require("fs");
const path = require("path");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");

const FILE = path.join(config.DATA_DIR, "order-eta.json");
const DEFAULT_ENCODE_SPEED = 8; // ×8 к длительности
const DEFAULT_UPLOAD_BPS = 1024 * 1024; // 1 МБ/с
const DEFAULT_DOWNLOAD_BPS = 2 * 1024 * 1024; // 2 МБ/с: скачивание раздачи в AllDebrid, пока замеров нет
const ALPHA = 0.3; // вес нового замера (done, итог файла)
const ALPHA_LIVE = 0.05; // вес текущей скорости из progress: она часто приходит и колеблется
const ROUND_S = 5 * 60;
// Оценка выходного размера v1 (1080p): ~6 Мбит/с видео со звуком; v1-copy — примерно размер исходника
const V1_OUT_BPS = 6e6 / 8;
// Длительность файла, когда её не знаем (ни ассета, ни TMDB): по размеру при ~10 Мбит/с, от 20 мин до 3 ч
const GUESS_BITRATE = 10e6 / 8;

const PROFILES = ["v1", "v1-copy"];
const state = { encode: { v1: null, "v1-copy": null }, upload_bps: null, download_bps: null, samples: { encode: 0, upload: 0, download: 0 } };

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
    for (const p of PROFILES) if (validSpeed(raw?.encode?.[p])) state.encode[p] = raw.encode[p];
    if (validBps(raw?.upload_bps)) state.upload_bps = raw.upload_bps;
    if (validBps(raw?.download_bps)) state.download_bps = raw.download_bps;
    if (raw?.samples && typeof raw.samples === "object") Object.assign(state.samples, raw.samples);
  } catch {
    /* файла ещё нет */
  }
}
load();
const persist = makeJsonWriter(FILE, () => state, 5000);

const validSpeed = v => typeof v === "number" && Number.isFinite(v) && v > 0.01 && v < 1000;
const validBps = v => typeof v === "number" && Number.isFinite(v) && v >= 1000 && v < 1e11;
const ewma = (old, v, a) => (old === null || old === undefined ? v : old + a * (v - old));

/** Замер скорости кодирования (×N к длительности). live — из progress (малый вес), иначе — итог файла из done. */
function recordEncodeSpeed(profile, speed, { live = false } = {}) {
  const p = PROFILES.includes(profile) ? profile : null;
  const v = Number(speed);
  if (!p || !validSpeed(v)) return false;
  state.encode[p] = Math.round(ewma(state.encode[p], v, live ? ALPHA_LIVE : ALPHA) * 1000) / 1000;
  state.samples.encode++;
  persist();
  return true;
}

function recordUploadBps(bps) {
  const v = Number(bps);
  if (!validBps(v)) return false;
  state.upload_bps = Math.round(ewma(state.upload_bps, v, ALPHA));
  state.samples.upload++;
  persist();
  return true;
}

function recordDownloadBps(bps) {
  const v = Number(bps);
  if (!validBps(v)) return false;
  state.download_bps = Math.round(ewma(state.download_bps, v, ALPHA));
  state.samples.download++;
  persist();
  return true;
}

const encodeSpeed = profile => state.encode[PROFILES.includes(profile) ? profile : "v1"] || DEFAULT_ENCODE_SPEED;
const uploadBps = () => state.upload_bps || DEFAULT_UPLOAD_BPS;
const downloadBps = () => state.download_bps || DEFAULT_DOWNLOAD_BPS;

/** Длительность файла по размеру, когда другой нет (с). */
function guessDurationS(sizeBytes) {
  const s = Number(sizeBytes) > 0 ? Number(sizeBytes) / GUESS_BITRATE : 0;
  return Math.min(3 * 3600, Math.max(20 * 60, s || 0));
}

/**
 * Своё время файла (с): { duration_s, size, profile, download_left } → скачивание + кодирование + выгрузка.
 * download_left — сколько байт ещё качать в AllDebrid (0 — раздача уже готова).
 */
function fileSeconds({ duration_s, size = 0, profile = "v1", download_left = 0, progress = 0 } = {}) {
  const dur = Number(duration_s) > 0 ? Number(duration_s) : guessDurationS(size);
  const left = Math.max(0, 1 - (Number(progress) || 0));
  const outBytes = profile === "v1-copy" ? Math.max(Number(size) || 0, dur * V1_OUT_BPS) : dur * V1_OUT_BPS;
  const dl = Number(download_left) > 0 ? Number(download_left) / downloadBps() : 0;
  return dl + left * (dur / encodeSpeed(profile) + outBytes / uploadBps());
}

/** Округление прогноза вверх до 5 мин (не меньше 5 мин); null/не число — null. */
function roundEta(seconds) {
  if (seconds === null || seconds === undefined || seconds === "") return null;
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return null;
  return Math.max(ROUND_S, Math.ceil(s / ROUND_S) * ROUND_S);
}

/** Прогноз: очередь впереди + своё (массивы описаний файлов fileSeconds, либо уже секунды). → секунды, округлённые до 5 мин. */
function estimate({ ahead = [], own = [] } = {}) {
  const sum = list => list.reduce((acc, x) => acc + (typeof x === "number" ? Math.max(0, x) : fileSeconds(x)), 0);
  return roundEta(sum(ahead) + sum(own));
}

function snapshot() {
  return {
    encode_speed: { v1: encodeSpeed("v1"), "v1-copy": encodeSpeed("v1-copy") },
    upload_bps: uploadBps(),
    download_bps: downloadBps(),
    measured: { v1: state.encode.v1 !== null, "v1-copy": state.encode["v1-copy"] !== null, upload: state.upload_bps !== null, download: state.download_bps !== null },
    samples: { ...state.samples }
  };
}

module.exports = {
  DEFAULT_ENCODE_SPEED,
  DEFAULT_UPLOAD_BPS,
  DEFAULT_DOWNLOAD_BPS,
  ROUND_S,
  recordEncodeSpeed,
  recordUploadBps,
  recordDownloadBps,
  encodeSpeed,
  uploadBps,
  downloadBps,
  guessDurationS,
  fileSeconds,
  roundEta,
  estimate,
  snapshot,
  _reset() {
    state.encode = { v1: null, "v1-copy": null };
    state.upload_bps = null;
    state.download_bps = null;
    state.samples = { encode: 0, upload: 0, download: 0 };
  },
  _file: FILE
};

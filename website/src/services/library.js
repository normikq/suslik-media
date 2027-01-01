"use strict";

const axios = require("axios");
const config = require("../config");
const { identify, resolveTid, releaseYear, releaseCanonicalId } = require("./titles");
const { parseMediaName } = require("./title-parser");
const { resolveRelease, resolvePart } = require("./title-resolver");
const { videoFiles, collectionVideos, collectionOf, releaseKind, collectionPartTid } = require("./watch-titles");
const { adAuth, fetchMagnetTrees, treeCache, persistTreeCache } = require("./alldebrid");
const { cleanupFinishedDownloads, setLibraryChangedHook } = require("./downloads");

let libraryInflight = null;
let libraryLastGood = null;
let libraryLastGoodAt = 0;
let libraryLastGoodGen = -1;
let libraryFresh = null; // { at, data } — the last AllDebrid answer, reused for a few seconds
let libraryGen = 0;
let libraryRevision = 1;
const libraryChangeListeners = new Set();
let libraryNotifyTimer = null;
const pendingReady = new Set();
let metadataRevision = 0;
const resolvedRevisions = new WeakMap();
const STATUS_CACHE_MS = 4000;
let statusRequest;
let statusSnapshot;
let statusGen = 0;
let statusSeq = 0;
let statusSnapshotSeq = 0;

function invalidateLibraryCache() {
  libraryGen++;
  libraryFresh = null;
  libraryInflight = null;
}

function bumpLibraryRevision() {
  libraryRevision++;
  if (libraryChangeListeners.size === 0 || libraryNotifyTimer) return;
  libraryNotifyTimer = setTimeout(() => {
    libraryNotifyTimer = null;
    const rev = libraryRevision;
    for (const fn of libraryChangeListeners) {
      try {
        fn(rev);
      } catch {}
    }
  }, 300);
  libraryNotifyTimer.unref?.();
}

function getLibraryRevision() {
  return libraryRevision;
}

function onLibraryChanged(fn) {
  if (typeof fn !== "function") return () => {};
  libraryChangeListeners.add(fn);
  return () => {
    libraryChangeListeners.delete(fn);
  };
}

function invalidateForReadyMagnets(ids) {
  const knownReady = new Set(libraryLastGood?.magnets.filter(m => m.statusCode === 4).map(m => m.id));
  let changed = false;
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id <= 0 || knownReady.has(id) || pendingReady.has(id)) continue;
    pendingReady.add(id);
    changed = true;
  }
  if (changed) {
    invalidateLibraryCache();
    bumpLibraryRevision();
  }
  return changed;
}

function readyMagnetIds(magnets) {
  return magnets.filter(m => Number(m?.statusCode) === 4).map(m => Number(m.id));
}

function resetStatusCache() {
  statusGen++;
  statusRequest = null;
  statusSnapshot = null;
  statusSnapshotSeq = 0;
}

function noteMagnetReady(id) {
  if (invalidateForReadyMagnets([Number(id)])) resetStatusCache();
}

// Metadata is reapplied to the current snapshot. Changes to the magnet list
// also discard in-flight AllDebrid responses from the previous generation.
function libraryChanged({ metadataOnly = false } = {}) {
  metadataRevision++;
  if (metadataOnly) {
    bumpLibraryRevision();
    return;
  }
  pendingReady.clear();
  invalidateLibraryCache();
  resetStatusCache();
  bumpLibraryRevision();
}

// Connect downloads slot listener to library invalidation
setLibraryChangedHook(libraryChanged);

async function fetchMagnetStatuses() {
  const statusResponse = await axios.post(
    `${config.ALLDEBRID_API_BASE}/v4.1/magnet/status`,
    new URLSearchParams(),
    {
      headers: { ...adAuth(), "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 20000,
      validateStatus: () => true
    }
  );
  if (statusResponse.status < 200 || statusResponse.status >= 300 || statusResponse.data?.status === "error") {
    const err = new Error(statusResponse.data?.error?.message || "Не удалось загрузить список раздач из облачного хранилища.");
    err.userMessage = err.message;
    throw err;
  }
  return statusResponse.data?.data?.magnets;
}

function getMagnetStatuses(fresh = false, { invalidateLibrary = true } = {}) {
  if (!fresh && statusSnapshot && Date.now() - statusSnapshot.at < STATUS_CACHE_MS) {
    if (invalidateLibrary && libraryLastGood) invalidateForReadyMagnets(readyMagnetIds(statusSnapshot.magnets));
    return Promise.resolve(statusSnapshot.magnets);
  }
  if (!fresh && statusRequest) return statusRequest;
  const gen = statusGen;
  const seq = ++statusSeq;
  const request = fetchMagnetStatuses().then(raw => {
    if (!raw || typeof raw !== "object") return null;
    const magnets = Array.isArray(raw) ? raw : [raw];
    if (gen === statusGen && seq > statusSnapshotSeq) {
      statusSnapshotSeq = seq;
      statusSnapshot = { at: Date.now(), magnets };
      const states = new Map(magnets.filter(m => m?.id != null).map(m => [String(m.id), Number(m.statusCode ?? 0)]));
      cleanupFinishedDownloads(states);
      if (invalidateLibrary && libraryLastGood) invalidateForReadyMagnets(readyMagnetIds(magnets));
    }
    return magnets;
  }).finally(() => {
    if (statusRequest === request) statusRequest = null;
  });
  statusRequest = request;
  return request;
}

function parseAddedAt(m) {
  const raw = Number(m?.uploadDate);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const sec = Math.floor(raw);
  return sec > 0 ? sec * 1000 : null;
}

async function buildLibrary(gen = libraryGen) {
  const rawMagnets = await getMagnetStatuses(true, { invalidateLibrary: false });
  const listKnown = !!rawMagnets && typeof rawMagnets === "object"; // поля нет — это не «облако пусто»
  const magnets = Array.isArray(rawMagnets) ? rawMagnets : (rawMagnets && typeof rawMagnets === "object" ? [rawMagnets] : []);
  const normalized = magnets
    .filter(m => m && Number.isSafeInteger(Number(m.id)))
    .slice(0, 1000)
    .map(m => {
      const addedAt = parseAddedAt(m);
      const item = {
        id: Number(m.id),
        name: m.filename || m.name || `Magnet ${m.id}`,
        status: m.status || "Неизвестно",
        statusCode: Number(m.statusCode ?? 0),
        size: Number(m.size || 0),
        downloaded: Number(m.downloaded || 0),
        files: []
      };
      if (addedAt != null) item.addedAt = addedAt;
      return item;
    });

  const isReady = m => m.statusCode === 4;
  if (libraryInflight && gen === libraryGen) {
    // Пока загружаются деревья файлов, опрос загрузок может увидеть те же готовые раздачи.
    for (const m of normalized) if (isReady(m)) pendingReady.add(m.id);
  }
  const missing = normalized.filter(m => !(isReady(m) && treeCache.has(m.id))).map(m => m.id);
  const fetched = missing.length ? await fetchMagnetTrees(missing) : new Map();
  let cacheChanged = false;

  for (const m of normalized) {
    const cached = isReady(m) && treeCache.get(m.id);
    m.files = cached || fetched.get(m.id) || [];
    if (!cached && isReady(m) && m.files.length) {
      treeCache.set(m.id, m.files);
      cacheChanged = true;
    }
  }

  // Forget trees of magnets that were deleted from the account.
  const present = new Set(normalized.map(m => m.id));
  for (const id of [...treeCache.keys()]) {
    if (listKnown && !present.has(id)) {
      treeCache.delete(id);
      cacheChanged = true;
    }
  }
  if (cacheChanged) persistTreeCache();

  if (listKnown && gen === libraryGen) {
    // Автоочистка (не чаще раза в час) — в фоне: ответ библиотеки её не ждёт, следующий уже без удалённых
    require("./cleanup").maybeSweep(normalized, libraryChanged).catch(err => console.warn("[cleanup]", err.message));
  }

  return withResolvedTitles({ ok: true, total: normalized.length, magnets: normalized });
}

function withResolvedTitles(data) {
  if (resolvedRevisions.get(data) === metadataRevision) return data;
  const magnets = data.magnets.map(magnet => {
    const m = { ...magnet };
    const result = require("./aititle").resultFor(m.id);
    const ai = result?.status === "accepted" ? result : null;
    const collection = collectionOf(m, ai);
    const videos = videoFiles(m.files);
    const name = m.name === `Magnet ${m.id}` ? null : m.name;
    const mainVideo = collection ? null : videos.reduce(
      (best, file) => !best || Number(file.size || 0) > Number(best.size || 0) ? file : best,
      null
    );
    const parts = collection ? new Set(collectionVideos(m, ai)) : new Set();
    const earliestCollectionYear = collection
      ? [...parts].map(file => parseMediaName(file.path, { collectionPart: true }).year).filter(Boolean).sort((a, b) => a - b)[0] || null
      : null;
    const year = collection ? (ai?.year || releaseYear(name) || earliestCollectionYear) : ai?.year || releaseYear(mainVideo?.path || mainVideo?.name) || releaseYear(name);
    const kind = releaseKind(m, ai);
    m.tid = resolveTid(identify({
      magnetId: m.id, cid: collection ? null : ai?.canonical_id, name, kind, year,
      trustedYear: ai?.kind === "movie" ? Number(ai.year) : null,
      skipRaw: collection || Boolean(ai)
    }));
    m.meta = resolveRelease({ name: name || m.name, tid: m.tid, ai, collection, kind, year, magnetId: m.id, magnet: m, collectionVideos: collection ? [...parts] : null });
    const filmTitles = new Map((ai?.filmsPending ? [] : ai?.films || []).map(film => [film.path, film]));
    m.files = m.files.map(file => {
      if (parts.has(file)) {
        const part = resolvePart(file.path, filmTitles.get(file.path), name || m.name, m.id);
        const partTid = collectionPartTid(m.id, file.path);
        const reliablePartTid = /^(?:tmdb:(?:movie|tv):[0-9]{1,16}|cid:)/.test(partTid || "") ? partTid : null;
        if (part || reliablePartTid) {
          return { ...file, ...(part ? { meta: part } : {}), ...(reliablePartTid ? { tid: reliablePartTid } : {}) };
        }
        return file;
      }
      if (!file.meta && !file.tid) return file;
      const { meta, tid, ...plain } = file;
      return plain;
    });
    return m;
  });
  const result = { ...data, magnets };
  resolvedRevisions.set(result, metadataRevision);
  return result;
}

function refreshLibraryTitles(data) {
  const resolved = withResolvedTitles(data);
  if (libraryFresh?.data === data) libraryFresh.data = resolved;
  if (libraryLastGood === data) libraryLastGood = resolved;
  return resolved;
}

function startLibraryFetch() {
  if (!libraryInflight) {
    const gen = libraryGen;
    const job = buildLibrary(gen)
      .then(d => {
        if (gen < libraryLastGoodGen) return d;
        const now = Date.now();
        libraryLastGood = d;
        libraryLastGoodAt = now;
        libraryLastGoodGen = gen;
        if (gen === libraryGen) {
          libraryFresh = { at: now, data: d };
        }
        return d;
      })
      .finally(() => {
        if (libraryInflight === job) {
          libraryInflight = null;
          pendingReady.clear();
        }
      });
    libraryInflight = job;
  }
  return libraryInflight;
}

async function getLibrary() {
  const now = Date.now();
  if (libraryFresh && now - libraryFresh.at < config.LIBRARY_CACHE_MS) {
    return { data: refreshLibraryTitles(libraryFresh.data), stale: false };
  }
  // Stale-while-revalidate: если локальных изменений (добавить/удалить раздачу) не было и последний снимок
  // ещё свежий (до LIBRARY_STALE_MS), отдаём его клиенту сразу, а AllDebrid опрашиваем в фоне.
  if (libraryLastGood && libraryLastGoodGen === libraryGen && now - libraryLastGoodAt < config.LIBRARY_STALE_MS) {
    startLibraryFetch().catch(err => console.error("Фоновое обновление медиатеки:", err.message));
    return { data: refreshLibraryTitles(libraryLastGood), stale: false };
  }
  try {
    const data = await startLibraryFetch();
    return { data, stale: false };
  } catch (err) {
    console.error("Не удалось получить медиатеку:", err.message);
    if (libraryLastGood) {
      return { data: refreshLibraryTitles(libraryLastGood), stale: true };
    }
    throw err;
  }
}

async function getCachedLibrary() {
  const now = Date.now();
  if (libraryFresh && now - libraryFresh.at < config.LIBRARY_CACHE_MS) {
    return { data: refreshLibraryTitles(libraryFresh.data), stale: false };
  }
  if (libraryLastGood) {
    if (!libraryFresh || libraryLastGoodGen !== libraryGen || now - libraryLastGoodAt >= config.LIBRARY_CACHE_MS) {
      startLibraryFetch().catch(err => console.error("Фоновое обновление медиатеки:", err.message));
    }
    return { data: refreshLibraryTitles(libraryLastGood), stale: libraryLastGoodGen !== libraryGen || now - libraryLastGoodAt >= config.LIBRARY_STALE_MS };
  }
  return getLibrary();
}

function watchMagnet(id) {
  id = Number(id);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  return libraryLastGood?.magnets.find(magnet => magnet.id === id)
    || (treeCache.has(id) ? { id, files: treeCache.get(id) } : null);
}

function magnetTid(magnet, ai) {
  const key = "magnet:" + magnet.id;
  const resolved = resolveTid(key);
  // Prefer the live alias after an AI decision changes the release identity.
  if (resolved !== key || (ai?.status === "accepted" && (ai.canonical_id || ai.kind === "collection"))) return resolved;
  const snapshotTid = magnet.tid;
  if (!snapshotTid || snapshotTid.startsWith("tmdb:")) return resolved;
  if (snapshotTid.startsWith("cid:") && !releaseCanonicalId(magnet.id, snapshotTid.slice(4))) return resolved;
  return resolveTid(snapshotTid);
}

module.exports = {
  watchMagnet,
  magnetTid,
  libraryChanged,
  noteMagnetReady,
  getLibraryRevision,
  onLibraryChanged,
  buildLibrary,
  getLibrary,
  getCachedLibrary,
  getMagnetStatuses
};

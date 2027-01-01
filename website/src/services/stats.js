"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const config = require("../config");
const { pendingWriters } = require("../utils/json-writer");
const { getUser, setRecapOptOut } = require("./users");
const { rawTid, resolveTid, identify, linkAlias, upsertTitleFromTmdb, kindOf, titles } = require("./titles");

const OWNER_RE = /^u_\d{1,25}$/;
const CURRENT_VERSION = 1;
const MIGRATE_EVENT = { 1: event => event };
const TIME_ZONES = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
const TZ_CACHE_LIMIT = 512;
const tzCache = new Map();
const DEVICES = new Set(["desktop-qt", "android", "android-tv", "tizen", "web", "discord"]);
const ACTIONS = new Set(["add_magnet", "favorite", "custom_audio", "ai_discovery", "recap_share"]);
const FILE_RE = /^events-(\d{4})\.jsonl(?:\.gz)?$/;
const VARIANT_TIMESTAMP_TOLERANCE_MS = 500;
const WATCH_MAX_RATE = 2.1;
const WATCH_DRIFT_SEC = 2;
const COMPLETION_SNAP_SEC = 15;
const ACTION_DEDUP_MS = 60_000;
const ACTION_DEDUP_LIMIT = 2000;
const SIDECAR_NONE = "__none__";
const SPU_OFF = "__off__";
const SPU_SMART = "__smart__";
const RU_SUB_TOKENS = new Set([
  "ru", "rus", "russian",
  "рус", "русский", "русская", "русское", "русские", "русского"
]);
const EN_SUB_TOKENS = new Set([
  "en", "eng", "english",
  "англ", "английский", "английская", "английское", "английские", "английского"
]);
const SUB_TAG_LANG_RE = /^(ru|rus|en|eng)(?:-(cyrl|latn|hans|hant))?(?:-([a-z]{2}|\d{3}))?$/;
const STRUCTURED_LANG_RE = /^([a-z]{2,3})(?:-[a-z]{4})?(?:-([a-z]{2}|\d{3}))?$/;
const SUB_TOKEN_SPLIT_RE = /[^\p{L}\p{N}\p{M}-]+/gu;
const LANG_DISPLAY = new Intl.DisplayNames(["en"], { type: "language" });
const REGION_DISPLAY = new Intl.DisplayNames(["en"], { type: "region" });
const GMT_OFFSET_RE = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?00)?$/i;
const sessions = new Map();
const lastUnitProgress = new Map();
const anchorsAfter = new Map();
const recentActions = new Map();
const queue = new Map();
const cutoffs = new Map();
const counters = {
  stats_write_errors: 0,
  stats_parse_skipped_lines: 0,
  stats_invalid_tz_count: 0,
  gemini_fallback_count: 0,
  stats_share_errors: 0
};
let parseHour = -1;
let skippedThisHour = 0;
let drain = null;
let stopping = false;
let loadingCutoffs;
let roomHooks = { flush() {}, count: () => 0, privacy() {} };

const enabled = config.STATS_ENABLED;
if (enabled) pendingWriters.unshift({
  prepareFlush() {
    stopping = true;
    return drain;
  },
  flush: flushStatsSync
});

function isOwner(uid) {
  return typeof uid === "string" && OWNER_RE.test(uid);
}

function canRecord(uid) {
  return enabled && isOwner(uid) && getUser(uid)?.recap_opt_out !== true;
}

function normalizeTz(value) {
  if (typeof value !== "string" || !value || value.length > 64) return null;
  if (TIME_ZONES.has(value)) return value;

  const cached = tzCache.get(value);
  if (cached !== undefined) return cached;

  let resolved = null;
  const gmt = GMT_OFFSET_RE.exec(value);
  let candidate = value;
  if (gmt) {
    const sign = gmt[1];
    const hours = Number(gmt[2]);
    if (hours === 0) candidate = "UTC";
    else if ((sign === "+" && hours <= 14) || (sign === "-" && hours <= 12)) {
      candidate = `Etc/GMT${sign === "+" ? "-" : "+"}${hours}`;
    }
  }
  try {
    const zone = new Intl.DateTimeFormat("en-US", { timeZone: candidate }).resolvedOptions().timeZone;
    // Intl can also return numeric offsets. Stats uses named zones.
    if (zone && !/^[+-]/.test(zone)) resolved = zone;
  } catch {
    // Intl rejects unknown zone names.
  }
  if (tzCache.size < TZ_CACHE_LIMIT) tzCache.set(value, resolved);
  return resolved;
}

function validateTz(value) {
  if (value == null || value === "") return null;
  const tz = normalizeTz(value);
  if (tz === null) counters.stats_invalid_tz_count++;
  return tz;
}

function deviceOf(req) {
  const client = req.get("X-Suslik-Client");
  if (DEVICES.has(client)) return client;
  if (req.activity) return "discord";

  const name = req.device?.name || "";
  if (/samsung tv|tizen/i.test(name)) return "tizen";
  if (/\btv\b/i.test(name)) return "android-tv";
  if (/android/i.test(name)) return "android";
  if (/windows|linux|mac|desktop/i.test(name)) return "desktop-qt";

  const ua = req.get("User-Agent") || "";
  if (/Tizen/i.test(ua)) return "tizen";
  if (/Android|okhttp/i.test(ua)) return /TV|BRAVIA|MIBOX|AFT/i.test(ua) ? "android-tv" : "android";
  if (/Electron|Qt/i.test(ua)) return "desktop-qt";
  if (req.session?.authenticated && !req.device && /^Mozilla\//i.test(ua)) return "web";
  return null;
}

function normalizeDevice(dev) {
  return DEVICES.has(dev) ? dev : null;
}

function requestMeta(req) {
  return { dev: deviceOf(req), tz: validateTz(req.get("X-Suslik-Tz")) };
}

function watchFilePath(fileKey) {
  return fileKey.slice(fileKey.indexOf("|") + 1);
}

function isValidRegionSubtag(region) {
  if (!region) return true;
  const upper = region.toUpperCase();
  if (upper === "ZZ") return false;
  return REGION_DISPLAY.of(upper) !== upper;
}

function isKnownLangCode(code) {
  if (!code || code === "und") return false;
  const name = LANG_DISPLAY.of(code);
  return Boolean(name) && name.toLowerCase() !== code.toLowerCase();
}

function classifySubtitleLang(label, lang = null) {
  if (typeof lang === "string") {
    const normalizedLang = lang.trim().replaceAll("_", "-").toLowerCase();
    const match = STRUCTURED_LANG_RE.exec(normalizedLang);
    if (match && isKnownLangCode(match[1]) && isValidRegionSubtag(match[2])) {
      if (match[1] === "ru" || match[1] === "rus") return "ru";
      if (match[1] === "en" || match[1] === "eng") return "en";
      return "other";
    }
  }
  if (typeof label !== "string") return "other";
  const normalized = label.trim().replace(/\s+/g, " ").toLowerCase();
  if (!normalized) return "other";
  let hasRu = false;
  let hasEn = false;
  for (const token of normalized.split(SUB_TOKEN_SPLIT_RE)) {
    if (!token) continue;
    if (RU_SUB_TOKENS.has(token)) {
      hasRu = true;
    } else if (EN_SUB_TOKENS.has(token)) {
      hasEn = true;
    } else if (/^(?:ru|rus)-(?:en|eng)$|^(?:en|eng)-(?:ru|rus)$/.test(token)) {
      return "other";
    } else {
      const tag = SUB_TAG_LANG_RE.exec(token);
      if (tag && isValidRegionSubtag(tag[3])) {
        if (tag[1] === "ru" || tag[1] === "rus") hasRu = true;
        else hasEn = true;
      }
    }
    if (hasRu && hasEn) return "other";
  }
  if (hasRu) return "ru";
  if (hasEn) return "en";
  return "other";
}

function cleanSubText(v, maxLen) {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > maxLen || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function normalizeSubState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const state = raw.state;
  if (state === "off") return { state: "off" };
  if (state !== "on") return null; // "unknown" or invalid -> unknown
  const lang = cleanSubText(raw.lang, 64);
  const label = cleanSubText(raw.label, 300);
  const out = { state: "on" };
  if (lang) out.lang = lang;
  if (label) out.label = label;
  return out;
}

function trackMeta(tracks, fileKey, magnetId, subState = null) {
  const { parseResolution, parseVideoTech, store } = require("./mediatags");
  const au = tracks?.audio || "";
  const sp = tracks?.spu;
  const filePath = watchFilePath(fileKey);
  const external = au && require("./custom-audio").isCustomTrack(magnetId, filePath, au);
  const hasSidecar = typeof tracks?.sidecar === "string" && tracks.sidecar !== "" && tracks.sidecar !== SIDECAR_NONE;
  const audio = hasSidecar || /^(?:custom:|внешняя озвучка)/i.test(au)
    || external
    ? "custom" : /дубляж|\bdub\b/i.test(au) ? "dub"
      : /оригинал|\borig\b/i.test(au) ? "orig"
        : /многоголос|двухголос|одноголос|hdrezka|lostfilm|jaskier|кубик|tvshows|red\s*head|newstudio|anilibria|studio\s*band/i.test(au)
          ? "voiceover" : au ? "other" : null;
  const sub = subState?.state === "off" ? null
    : subState?.state === "on" ? classifySubtitleLang(subState.label, subState.lang)
      : (!sp || sp === SPU_OFF || sp === SPU_SMART ? null : classifySubtitleLang(sp));
  const profile = store.get(magnetId);
  const dimensions = profile?.meta;
  const streams = dimensions?.w > 0 && dimensions?.h > 0
    ? [{ codec_type: "video", width: dimensions.w, height: dimensions.h }] : [];
  const trackQuality = tracks?.quality || "";
  const trackResolution = parseResolution(trackQuality);
  const resolution = parseResolution(path.win32.basename(filePath)) || parseResolution(filePath, streams) || trackResolution;
  const trackTech = parseVideoTech(trackQuality);
  const useTrackTech = (!trackResolution || trackResolution === resolution)
    && (/\bSDR\b/i.test(trackQuality) || trackTech !== "SDR");
  const tech = useTrackTech ? trackTech : parseVideoTech(filePath, [], profile?.t || []);
  const qual = resolution === "4K" ? (/^(?:DV|HDR10\+?)$/.test(tech) ? "4k-hdr" : "4k")
    : resolution === "1080p" ? "1080p" : ["720p", "480p"].includes(resolution) ? "720p-sd" : null;
  return { audio, sub, qual };
}

function eventTime(event) {
  return event.ts ?? event.startedAt ?? event.beforeTs;
}

function enqueue(event) {
  const year = new Date(eventTime(event)).getUTCFullYear();
  if (!Number.isInteger(year) || year < 1000 || year > 9999) return;
  const name = `events-${year}.jsonl`;
  if (!queue.has(name)) queue.set(name, []);
  queue.get(name).push(JSON.stringify({ v: CURRENT_VERSION, ...event }) + "\n");
}

function onAction(uid, act, tid, ts = Date.now()) {
  if (!canRecord(uid) || !ACTIONS.has(act)) return;
  if ((act === "favorite" || act === "add_magnet") && tid) {
    const key = `${uid}|${act}|${resolveTid(tid)}`;
    const prev = recentActions.get(key);
    if (prev !== undefined && Math.abs(ts - prev) < ACTION_DEDUP_MS) return;
    recentActions.delete(key);
    recentActions.set(key, ts);
    if (recentActions.size > ACTION_DEDUP_LIMIT) recentActions.delete(recentActions.keys().next().value);
  }
  enqueue({ type: "action", uid, ts, act, tid });
}

function episodeOf(fileKey) {
  const episode = require("./custom-audio").videoEpisode(watchFilePath(fileKey));
  return { s: episode?.season ?? null, e: episode?.episode ?? null };
}

function sameEpisode(a, b) {
  const aHas = a.e !== null && a.e !== undefined;
  const bHas = b.e !== null && b.e !== undefined;
  if (!aHas && !bHas) return true;
  if (aHas !== bHas) return false;
  return a.e === b.e && (a.s ?? 1) === (b.s ?? 1);
}

function unitKeyFor(titleId, episode, fileKey) {
  if (episode.e != null) return titleId + "#S" + (episode.s ?? 1) + "E" + episode.e;
  // An unlinked torrent can contain several videos even when its inferred kind is movie.
  return titleId.startsWith("magnet:") || kindOf(titleId) === "tv" ? titleId + "#file:" + fileKey : titleId;
}

function deviceKey(uid, dev, key) {
  return uid + "|" + (dev ?? "") + "|" + key;
}

function recordUnitProgress(uid, dev, unitKey, prevAtMs, maxPosSec, receivedAt) {
  const mapKey = deviceKey(uid, dev, unitKey);
  const existing = lastUnitProgress.get(mapKey);
  if (!existing || prevAtMs >= existing.prevAtMs) {
    lastUnitProgress.set(mapKey, {
      prevAtMs,
      maxPosSec: existing && prevAtMs === existing.prevAtMs ? Math.max(existing.maxPosSec, maxPosSec) : maxPosSec,
      receivedAt
    });
  }
}

function closeOtherUnitSessions(uid, fileKey, titleId, episode, nextAtMs, dev, existingSession) {
  const unitKey = unitKeyFor(titleId, episode, fileKey);
  let closedNewer = false;
  for (const [otherKey, other] of sessions) {
    if (other.uid !== uid || other.fileKey === fileKey || other.dev !== dev) continue;
    if (unitKeyFor(resolveTid(other.tid), other, other.fileKey) !== unitKey) continue;
    // Close another release only when switching forward, not when two distinct positions
    // are stamped at the exact same timestamp.
    if (nextAtMs <= other.prevAtMs) continue;
    if (existingSession && other.prevAtMs > existingSession.prevAtMs) closedNewer = true;
    recordUnitProgress(uid, dev, unitKey, other.prevAtMs, other.maxPosSec, other.receivedAt);
    saveSession(other);
    sessions.delete(otherKey);
  }
  return closedNewer;
}

function isFreshAnchor(session) {
  return Boolean(session.isAnchor) && session.watchedSec === 0 && session.ts === session.prevAtMs;
}

function saveSession(session) {
  const { prevAtMs, receivedAt, lastProgress, isAnchor, lastSeq, cont, subConfirmed, playId, ...event } = session;
  if (event.watchedSec > 0) enqueue(event);
}

function isMirroredProgress(uid, fileKey, tid, episode, next, receivedAt, dev) {
  const titleId = resolveTid(tid);
  const unlinkedTitle = titleId.startsWith("magnet:");
  const knownMovie = !unlinkedTitle && episode.e == null && kindOf(titleId) === "movie";
  const knownEpisode = episode.e != null;

  // Android reuses the timestamp. Desktop can stamp the two copies separately.
  const tolerance = dev === "desktop-qt" ? VARIANT_TIMESTAMP_TOLERANCE_MS : 0;
  let releaseNameId;
  for (const other of sessions.values()) {
    if (other.uid !== uid || other.fileKey === fileKey || other.dev !== dev
      || !sameEpisode(other, episode)
      || (next.playbackPos != null && other.lastProgress.playbackPos != null)
      || Math.abs(other.prevAtMs - next.a) > tolerance
      || Math.abs(other.receivedAt - receivedAt) >= 900_000) continue;

    const clampedMirror = (next.l > 0 && next.p >= next.l && other.lastProgress.p >= next.l)
      || (other.lastProgress.l > 0 && other.lastProgress.p >= other.lastProgress.l && next.p >= other.lastProgress.l);
    const samePos = other.lastProgress.p === next.p
      || clampedMirror
      || (next.l > 0 && other.lastProgress.l > 0
        && next.p >= next.l && other.lastProgress.p >= other.lastProgress.l);
    if (!samePos) continue;

    const otherTitle = resolveTid(other.tid);
    if (otherTitle === titleId && (knownMovie || knownEpisode)) return true;
    if (otherTitle === titleId || (!unlinkedTitle && !otherTitle.startsWith("magnet:"))) continue;

    releaseNameId ??= rawTid(path.win32.basename(watchFilePath(fileKey)), true);
    const otherReleaseName = path.win32.basename(watchFilePath(other.fileKey));
    // Keep the year so releases of different films with the same title stay distinct.
    if (releaseNameId && releaseNameId === rawTid(otherReleaseName, true)
      && (next.l > 0 && other.lastProgress.l === next.l || next.p > 0 || knownEpisode)) return true;
  }
  return false;
}

function clockConflict(uid, fileKey, anchorAt, meta = {}) {
  const cutoff = Math.max(anchorsAfter.get(uid) ?? -Infinity, cutoffs.get(uid) ?? -Infinity);
  if (anchorAt <= cutoff) return true;
  if (!canRecord(uid)) return false;
  const magnetId = fileKey.split("|")[0];
  const tid = meta.tid || identify({ magnetId, cid: meta.cid });
  const titleId = resolveTid(tid);
  const hasEpisode = Object.hasOwn(meta, "s") || Object.hasOwn(meta, "e");
  const episode = hasEpisode ? { s: meta.s ?? null, e: meta.e ?? null } : episodeOf(fileKey);
  const unitKey = unitKeyFor(titleId, episode, fileKey);
  const dev = normalizeDevice(meta.dev);
  const session = sessions.get(deviceKey(uid, dev, fileKey));
  if (session && session.prevAtMs >= anchorAt) return true;
  const unitState = lastUnitProgress.get(deviceKey(uid, dev, unitKey));
  if (unitState && unitState.prevAtMs >= anchorAt) return true;
  for (const other of sessions.values()) {
    if (other.uid !== uid || other.fileKey === fileKey || other.dev !== dev) continue;
    if (unitKeyFor(resolveTid(other.tid), other, other.fileKey) !== unitKey) continue;
    if (other.prevAtMs >= anchorAt) return true;
  }
  return false;
}

function onWatchProgress(uid, fileKey, old, next, tracks, meta = {}) {
  const cutoff = Math.max(anchorsAfter.get(uid) ?? -Infinity, cutoffs.get(uid) ?? -Infinity);
  if (!canRecord(uid) || next.a <= cutoff) return;
  const magnetId = fileKey.split("|")[0];
  const tid = meta.tid || identify({ magnetId, cid: next.cid });
  const titleId = resolveTid(tid);
  const hasEpisode = Object.hasOwn(meta, "s") || Object.hasOwn(meta, "e");
  const episode = hasEpisode ? { s: meta.s ?? null, e: meta.e ?? null } : episodeOf(fileKey);
  const unitKey = unitKeyFor(titleId, episode, fileKey);
  const dev = normalizeDevice(meta.dev);
  const receivedAt = next.c ?? Date.now();
  const posSec = Math.floor((next.playbackPos ?? next.p) / 1000);
  const durSec = next.l > 0 ? Math.floor(next.l / 1000) : null;
  const key = deviceKey(uid, dev, fileKey);
  let session = sessions.get(key);
  if (meta.noCredit) {
    // A rejected tick from a different playback instance must not close another source's session.
    if (session && session.playId && meta.playId && session.playId !== meta.playId) return;
    if (session && next.a >= session.prevAtMs) {
      saveSession(session);
      sessions.delete(key);
    }
    return;
  }
  if (session && next.a < session.prevAtMs) return;
  if (session && next.a === session.prevAtMs && meta.seq != null && session.lastSeq != null && meta.seq <= session.lastSeq) return;
  const subState = normalizeSubState(meta.subState);
  const hasSubState = subState !== null;
  const mirrored = next.mirrored || isMirroredProgress(uid, fileKey, tid, episode, next, receivedAt, dev);
  if (mirrored) {
    if (session && next.a > session.prevAtMs) {
      saveSession(session);
      sessions.delete(key);
    }
    return;
  }
  if (next.anchor) {
    let maxPosBeforeSeek;
    if (session) {
      const wallSec = (next.a - session.prevAtMs) / 1000;
      const recentlyReceived = receivedAt - session.receivedAt < 900_000;
      const sameMsSeek = Boolean(next.seek) && wallSec === 0 && (
        meta.seq != null && session.lastSeq != null ? meta.seq > session.lastSeq : posSec !== session.maxPosSec
      );
      if ((wallSec <= 0 && !sameMsSeek) || (recentlyReceived && !isFreshAnchor(session) && !next.seek)) return;
      const delta = posSec - session.maxPosSec;
      // Older clients do not distinguish a seek from another opening anchor.
      const continuous = delta > 0 && delta <= wallSec * WATCH_MAX_RATE + WATCH_DRIFT_SEC;
      if (recentlyReceived && wallSec < 900 && !next.seek && continuous) return;
      const preservedMax = isFreshAnchor(session) ? session.lastProgress.maxPosBeforeSeek : undefined;
      if ((next.seek || preservedMax !== undefined) && recentlyReceived && wallSec <= 1800 && resolveTid(session.tid) === titleId) {
        // Keep the playback maximum across seeks, including subsequent anchors before the next watch sample.
        maxPosBeforeSeek = isFreshAnchor(session) ? preservedMax : session.maxPosSec;
      }
      saveSession(session);
    }
    closeOtherUnitSessions(uid, fileKey, titleId, episode, next.a, dev, null);
    const maxPosSec = Math.max(posSec, maxPosBeforeSeek ?? posSec);
    const cont = { startTs: next.a, totalWatchedSec: 0, maxPosSec };
    sessions.set(key, {
      type: "watch", uid, fileKey, tid, ...episode,
      ts: next.a, endTs: next.a, prevAtMs: next.a, receivedAt,
      lastProgress: { p: next.p, l: next.l, playbackPos: next.playbackPos, maxPosBeforeSeek },
      watchedSec: 0, maxPosSec, durSec, isAnchor: true,
      subConfirmed: hasSubState, cont,
      ...(meta.seq != null ? { lastSeq: meta.seq } : {}),
      ...(meta.playId ? { playId: meta.playId } : {}),
      ...trackMeta(tracks, fileKey, magnetId, subState), dev, tz: normalizeTz(meta.tz)
    });
    recordUnitProgress(uid, dev, unitKey, next.a, maxPosSec, receivedAt);
    return;
  }
  if (session && (next.a - session.prevAtMs > 1800_000 || resolveTid(session.tid) !== titleId
    || receivedAt - session.receivedAt >= (isFreshAnchor(session) ? 1800_000 : 900_000))) {
    recordUnitProgress(uid, dev, unitKeyFor(resolveTid(session.tid), session, fileKey), session.prevAtMs, session.maxPosSec, session.receivedAt);
    saveSession(session);
    session = null;
  }
  if (closeOtherUnitSessions(uid, fileKey, titleId, episode, next.a, dev, session) && session) {
    saveSession(session);
    sessions.delete(key);
    session = null;
  }
  if (!session) {
    const unitState = lastUnitProgress.get(deviceKey(uid, dev, unitKey));
    const oldDev = normalizeDevice(old?.dev);
    const validOld = old && !old.mirrored && (oldDev === null || oldDev === dev) && old.a > cutoff
      && next.a > old.a && next.a - old.a <= 1800_000 ? old : null;
    const validUnit = unitState && unitState.prevAtMs > cutoff
      && receivedAt - unitState.receivedAt < 900_000 && next.a > unitState.prevAtMs && next.a - unitState.prevAtMs <= 1800_000
      ? { a: unitState.prevAtMs, p: unitState.maxPosSec * 1000 } : null;
    const anchor = validUnit && (!validOld || validUnit.a > validOld.a) ? validUnit : (validOld || next);
    const initialMax = Math.floor((anchor.playbackPos ?? anchor.p) / 1000);
    const cont = { startTs: anchor.a, totalWatchedSec: 0, maxPosSec: initialMax };
    session = {
      type: "watch", uid, fileKey, tid, ...episode,
      ts: anchor.a, endTs: anchor.a, prevAtMs: anchor.a,
      watchedSec: 0, maxPosSec: initialMax, durSec: null,
      subConfirmed: false, cont,
      ...(meta.playId ? { playId: meta.playId } : {})
    };
    sessions.set(key, session);
  }
  const cont = session.cont ||= { startTs: session.ts, totalWatchedSec: session.watchedSec, maxPosSec: session.maxPosSec };
  const nextMeta = trackMeta(tracks, fileKey, magnetId, subState);
  // Preserve last confirmed subtitle state when telemetry is temporarily absent inside an active session.
  const effectiveSub = hasSubState ? nextMeta.sub : (session.subConfirmed ? session.sub : nextMeta.sub);
  if (meta.subBoundary && next.a === session.prevAtMs && (!hasSubState || effectiveSub === session.sub)) return;

  const delta = posSec - cont.maxPosSec;
  const wallDeltaSec = (next.a - session.prevAtMs) / 1000;
  if (delta > 0) {
    const maxDelta = Math.floor(wallDeltaSec * WATCH_MAX_RATE + WATCH_DRIFT_SEC);
    // Older players mark completion up to 15 seconds before the actual end.
    const snappedEnd = next.playbackPos == null && next.l > 0 && next.p === next.l
      && delta - COMPLETION_SNAP_SEC <= maxDelta;
    if (wallDeltaSec > 0 && (delta <= maxDelta || snappedEnd)) {
      const totalWallSec = Math.max(0, (next.a - cont.startTs) / 1000);
      const maxTotalWatched = Math.floor(totalWallSec * WATCH_MAX_RATE + WATCH_DRIFT_SEC);
      const nextTotalWatched = Math.min(cont.totalWatchedSec + Math.min(delta, maxDelta), maxTotalWatched);
      const credit = Math.max(0, nextTotalWatched - cont.totalWatchedSec);
      cont.totalWatchedSec = nextTotalWatched;
      session.watchedSec += credit;
    }
    cont.maxPosSec = posSec;
  }
  // Credit the interval up to next.a under the segment's existing subtitle state first.
  const prevSub = session.sub;
  const hadConfirmedSub = session.subConfirmed;
  const keepSegmentSub = hasSubState && !isFreshAnchor(session) && session.watchedSec > 0 && effectiveSub !== prevSub;
  Object.assign(session, {
    audio: nextMeta.audio,
    qual: nextMeta.qual,
    sub: keepSegmentSub ? prevSub : effectiveSub,
    subConfirmed: keepSegmentSub ? hadConfirmedSub : (hasSubState || session.subConfirmed),
    prevAtMs: next.a, endTs: next.a, receivedAt, isAnchor: false,
    maxPosSec: cont.maxPosSec,
    ...(meta.seq != null ? { lastSeq: meta.seq } : {}),
    ...(meta.playId ? { playId: meta.playId } : {}),
    lastProgress: { p: next.p, l: next.l, playbackPos: next.playbackPos },
    durSec: durSec ?? session.durSec, dev,
    tz: normalizeTz(meta.tz)
  });
  recordUnitProgress(uid, dev, unitKey, next.a, cont.maxPosSec, receivedAt);
  // After crediting up to next.a, close the previous segment and start the new one with the SAME cont cap.
  if (keepSegmentSub) {
    saveSession(session);
    sessions.set(key, {
      type: "watch", uid, fileKey, tid, ...episode,
      ts: next.a, endTs: next.a, prevAtMs: next.a, receivedAt,
      lastProgress: session.lastProgress,
      watchedSec: 0, maxPosSec: cont.maxPosSec, durSec: session.durSec, isAnchor: false,
      sub: effectiveSub, subConfirmed: true, cont,
      audio: nextMeta.audio, qual: nextMeta.qual,
      ...(meta.seq != null ? { lastSeq: meta.seq } : {}),
      ...(meta.playId ? { playId: meta.playId } : {}),
      dev, tz: normalizeTz(meta.tz)
    });
  }
}

function onPartySegment(event) {
  if (enabled && event.members.filter(m => m.coPlayingSec >= 180).length >= 2) {
    enqueue({ type: "party_segment", ...event });
  }
}

function onPartyPick(room, mode, winner, votes = new Map(), ts = Date.now()) {
  if (!enabled) return;
  const { identifyRoomFile } = require("./watch-titles");
  const candidateTid = c => identifyRoomFile(c);
  const candidates = new Map(room.candidates.map(c => [c.key, c]));
  const participants = new Set([...room.watchers.values(), ...room.members.values()].map(m => m.id));
  for (const c of room.candidates) participants.add(c.by);
  const recordedVotes = {};
  for (const [uid, key] of votes) {
    participants.add(uid);
    if (canRecord(uid) && candidates.has(key)) recordedVotes[uid] = candidateTid(candidates.get(key));
  }
  const proposedBy = canRecord(winner.by) ? winner.by : null;
  if ([...participants].some(canRecord)) {
    enqueue({
      type: "party_pick", ts, roomId: room.id, mode, winnerTid: candidateTid(winner),
      proposedBy, participantsCount: [...participants].filter(isOwner).length, votes: recordedVotes
    });
  }
}

function setRoomHooks(hooks) {
  roomHooks = hooks;
}

function expireSessions(now = Date.now()) {
  for (const [key, session] of sessions) {
    if (now - session.receivedAt < (isFreshAnchor(session) ? 1800_000 : 900_000)) continue;
    saveSession(session);
    sessions.delete(key);
  }
  for (const [key, state] of lastUnitProgress) {
    if (now - state.receivedAt >= 1800_000) lastUnitProgress.delete(key);
  }
}

function writeError(err) {
  counters.stats_write_errors++;
  console.error("[stats] Не удалось сохранить журнал:", err.message);
}

async function restorePlain(file) {
  if (fs.existsSync(file) || !fs.existsSync(file + ".gz")) return;
  const tmp = file + ".restore.tmp";
  try {
    await pipeline(fs.createReadStream(file + ".gz"), zlib.createGunzip(), fs.createWriteStream(tmp, { mode: 0o600 }));
    await fs.promises.rename(tmp, file);
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
}

// A process may have stopped halfway through a JSONL line. Keep that line recoverable
// for diagnostics and put the next complete event on a fresh line.
function appendState(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const byte = Buffer.alloc(1);
    if (size) fs.readSync(fd, byte, 0, 1, size - 1);
    return { size, separator: size && byte[0] !== 10 ? "\n" : "" };
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return { size: 0, separator: "" };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function acknowledgePartialAppend(file, lines, count, { size, separator }) {
  let written = appendState(file).size - size - separator.length;
  let complete = 0;
  while (complete < count) {
    written -= Buffer.byteLength(lines[complete]);
    if (written < 0) break;
    complete++;
  }
  lines.splice(0, complete);
}

function flushJournal() {
  if (drain || stopping || !queue.size) return drain;
  drain = (async () => {
    await fs.promises.mkdir(config.STATS_DIR, { recursive: true });
    for (const [name, lines] of queue) {
      if (stopping) break;
      const file = path.join(config.STATS_DIR, name);
      const count = lines.length;
      await restorePlain(file);
      const state = appendState(file);
      try {
        await fs.promises.appendFile(file, state.separator + lines.slice(0, count).join(""), { mode: 0o600 });
      } catch (err) {
        acknowledgePartialAppend(file, lines, count, state);
        if (!lines.length) queue.delete(name);
        throw err;
      }
      lines.splice(0, count);
      if (!lines.length) queue.delete(name);
    }
  })().catch(writeError).finally(() => { drain = null; });
  return drain;
}

function flushStatsSync() {
  if (!enabled) return;
  roomHooks.flush();
  for (const session of sessions.values()) saveSession(session);
  sessions.clear();
  lastUnitProgress.clear();
  if (!queue.size) return;
  try {
    fs.mkdirSync(config.STATS_DIR, { recursive: true });
    for (const [name, lines] of queue) {
      const file = path.join(config.STATS_DIR, name);
      if (!fs.existsSync(file) && fs.existsSync(file + ".gz")) {
        const tmp = file + ".restore.tmp";
        fs.writeFileSync(tmp, zlib.gunzipSync(fs.readFileSync(file + ".gz")), { mode: 0o600 });
        fs.renameSync(tmp, file);
      }
      const state = appendState(file);
      fs.appendFileSync(file, state.separator + lines.join(""), { mode: 0o600 });
      queue.delete(name);
    }
  } catch (err) {
    writeError(err);
  }
}

if (enabled) setInterval(() => {
  expireSessions();
  void flushJournal();
}, 5000).unref();

function skipped(name, line) {
  counters.stats_parse_skipped_lines++;
  const hour = Math.floor(Date.now() / 3600_000);
  if (hour !== parseHour) {
    parseHour = hour;
    skippedThisHour = 0;
  }
  if (++skippedThisHour === 101) console.error("[stats][ALERT] Более 100 повреждённых строк за час");
  console.warn(`[stats] Повреждённая строка ${name}:${line}`);
}

function validEvent(event) {
  const time = eventTime(event);
  if (!Number.isFinite(time) || !Number.isFinite(new Date(time).getTime())) return false;
  switch (event.type) {
    case "watch":
      return isOwner(event.uid) && Number.isFinite(event.ts) && Number.isFinite(event.endTs)
        && Math.abs(event.endTs) <= 8.64e15 && typeof event.fileKey === "string"
        && typeof event.tid === "string" && Number.isFinite(event.watchedSec);
    case "action":
      return isOwner(event.uid) && Number.isFinite(event.ts) && ACTIONS.has(event.act);
    case "party_segment":
      return Number.isFinite(event.startedAt) && Array.isArray(event.members)
        && event.members.every(m => m && isOwner(m.uid) && Number.isFinite(m.fromTs)
          && Number.isFinite(m.toTs) && Number.isFinite(m.coPlayingSec));
    case "party_pick":
      return Number.isFinite(event.ts) && ["poll", "roulette"].includes(event.mode);
    case "forget_user":
      return isOwner(event.uid) && Number.isFinite(event.beforeTs);
    default:
      return false;
  }
}

async function* readEvents(name) {
  const input = fs.createReadStream(path.join(config.STATS_DIR, name));
  const gzip = name.endsWith(".gz") ? zlib.createGunzip() : null;
  const stream = gzip || input;
  let failure;
  const onError = err => { failure ??= err; };
  stream.on("error", onError);
  if (gzip) {
    input.on("error", err => gzip.destroy(err));
    input.pipe(gzip);
  }
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let number = 0;
  try {
    for await (const line of lines) {
      number++;
      try {
        const event = JSON.parse(line);
        if (event?.v > CURRENT_VERSION) {
          console.warn(`[stats] Неизвестная версия события ${name}:${number}`);
          continue;
        }
        const migrate = Number.isInteger(event?.v) && Object.hasOwn(MIGRATE_EVENT, event.v) && MIGRATE_EVENT[event.v];
        const migrated = migrate && migrate(event);
        if (!migrated || !validEvent(migrated)) throw new Error("invalid event");
        if (migrated.type === "watch" || Object.hasOwn(migrated, "tz")) {
          migrated.tz = normalizeTz(migrated.tz);
        }
        yield migrated;
      } catch {
        skipped(name, number);
      }
    }
    if (failure) throw failure;
  } finally {
    lines.close();
    input.destroy();
    gzip?.destroy();
  }
}

async function eventFiles() {
  const files = new Map();
  const names = await fs.promises.readdir(config.STATS_DIR).catch(err => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const name of names) {
    const match = FILE_RE.exec(name);
    if (!match) continue;
    const year = Number(match[1]);
    if (!files.has(year) || !name.endsWith(".gz")) files.set(year, name);
  }
  return files;
}

async function filesSignature(year) {
  const files = {};
  for (const y of [year - 1, year, year + 1]) {
    const plain = `events-${y}.jsonl`;
    for (const name of [plain, plain + ".gz"]) {
      const stat = await fs.promises.stat(path.join(config.STATS_DIR, name)).catch(err => {
        if (err.code !== "ENOENT") throw err;
      });
      if (!stat) continue;
      files[name] = { size: stat.size, mtimeMs: stat.mtimeMs };
      break;
    }
  }
  return files;
}

function loadCutoffs() {
  loadingCutoffs ??= (async () => {
    for (const name of (await eventFiles()).values()) {
      for await (const event of readEvents(name)) {
        if (event.type === "forget_user" && isOwner(event.uid)) {
          cutoffs.set(event.uid, Math.max(event.beforeTs, cutoffs.get(event.uid) ?? -Infinity));
        }
      }
    }
  })().catch(err => {
    loadingCutoffs = null;
    throw err;
  });
  return loadingCutoffs;
}

function dropSessions(uid) {
  for (const [key, session] of sessions) if (session.uid === uid) sessions.delete(key);
  const prefix = uid + "|";
  for (const key of lastUnitProgress.keys()) if (key.startsWith(prefix)) lastUnitProgress.delete(key);
}

async function forgetUser(uid, beforeTs = Date.now()) {
  if (!enabled || !isOwner(uid)) return false;
  anchorsAfter.set(uid, beforeTs);
  dropSessions(uid);
  await flushJournal();
  const event = { type: "forget_user", uid, beforeTs };
  const name = `events-${new Date(beforeTs).getUTCFullYear()}.jsonl`;
  const line = JSON.stringify({ v: CURRENT_VERSION, ...event }) + "\n";
  enqueue(event);
  await flushJournal();
  if (queue.get(name)?.includes(line)) throw new Error("Не удалось сохранить удаление истории.");
  cutoffs.set(uid, Math.max(beforeTs, cutoffs.get(uid) ?? -Infinity));
  return true;
}

async function optOut(uid, value, now = Date.now()) {
  if (getUser(uid)?.recap_opt_out === value) return setRecapOptOut(uid, value);
  roomHooks.privacy(uid, now);
  const saved = setRecapOptOut(uid, value);
  roomHooks.privacy(uid, now);
  anchorsAfter.set(uid, now);
  // Сохранённые до отключения просмотры остаются в истории.
  for (const session of sessions.values()) if (session.uid === uid) saveSession(session);
  dropSessions(uid);
  return saved;
}

function cutoffFor(uid) {
  return Math.max(anchorsAfter.get(uid) ?? -Infinity, cutoffs.get(uid) ?? -Infinity);
}

function health() {
  return { enabled, activeWatchSessions: sessions.size, activeRoomSegments: roomHooks.count(), counters: { ...counters } };
}

module.exports = {
  enabled, isOwner, canRecord, validateTz, requestMeta, normalizeDevice, rawTid, resolveTid, identify, linkAlias,
  upsertTitleFromTmdb, clockConflict, cutoffFor, onWatchProgress, onAction, onPartySegment, onPartyPick, setRoomHooks,
  flushStatsSync, flushJournal, expireSessions, forgetUser, optOut, health, counters, titles,
  readEvents, eventFiles, eventTime, filesSignature, loadCutoffs, cutoffs,
  classifySubtitleLang, normalizeSubState,
  WATCH_MAX_RATE, WATCH_DRIFT_SEC
};

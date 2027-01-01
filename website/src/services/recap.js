"use strict";

const fs = require("node:fs");
const path = require("node:path");
const config = require("../config");
const stats = require("./stats");
const { makeJsonWriter, readJsonFile } = require("../utils/json-writer");
const { localParts, recapWindow } = require("../utils/recap-session");
const { all: ratingsOf } = require("./ratings");
const { getUser } = require("./users");

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const CACHE_VERSION = 10;
const MAX_RECAPS_PER_USER = 4;
const MAX_RECAPS_PER_YEAR = 1024;
const MAX_BUILD_ATTEMPTS = 3;
const caches = new Map();
const inflight = new Map();
const sum = (items, select) => items.reduce((total, item) => total + select(item), 0);
const sorted = events => [...events].sort((a, b) => a.ts - b.ts || b.endTs - a.endTs || String(a.fileKey).localeCompare(String(b.fileKey)));

function inRecap(slot, year) {
  return slot.year === year && (slot.month < 12 || slot.day < 16);
}

function localOffset(ts, parts) {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
    - Math.floor(ts / 1000) * 1000;
}

function distribute(event, fallbackTz, visit, year) {
  const tz = event.tz || fallbackTz;
  const zone = tz || "UTC";
  const length = event.endTs - event.ts;
  if (length <= 0) {
    const parts = localParts(event.ts, zone);
    if (year === undefined || inRecap(parts, year)) visit(parts, event.watchedSec, Boolean(tz));
    return;
  }
  for (let ts = event.ts; ts < event.endTs;) {
    const parts = localParts(ts, zone);
    const offset = localOffset(ts, parts);
    const nextHour = Math.floor((ts + offset) / HOUR) * HOUR + HOUR - offset;
    let end = Math.min(nextHour, event.endTs);
    if (localOffset(end, localParts(end, zone)) !== offset) {
      // Some zones change offset on a half hour. Locate the transition before splitting the next slot.
      let lo = Math.floor(ts / 1000), hi = Math.ceil(end / 1000);
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (localOffset(mid * 1000, localParts(mid * 1000, zone)) === offset) lo = mid;
        else hi = mid;
      }
      end = Math.min(end, hi * 1000);
    }
    if (year === undefined || inRecap(parts, year)) {
      visit(parts, event.watchedSec * (end - ts) / length, Boolean(tz));
    }
    ts = end;
  }
}

function dateKey(parts) {
  return parts.year * 10000 + parts.month * 100 + parts.day;
}

function clipToRecap(event, fallbackTz, year) {
  const zone = event.tz || fallbackTz || "UTC";
  const startTs = event.ts;
  const endTs = Math.max(event.ts, event.endTs);
  const length = endTs - startTs;
  if (length <= 0) return inRecap(localParts(startTs, zone), year) ? event : null;

  const startKey = dateKey(localParts(startTs, zone));
  const endKey = dateKey(localParts(endTs - 1, zone));
  const winStart = year * 10000 + 101;
  const winEnd = year * 10000 + 1216;
  if (endKey < winStart || startKey >= winEnd) return null;
  if (startKey >= winStart && endKey < winEnd) return event;

  let clipStart = null;
  let clipEnd = null;
  for (let ts = startTs; ts < endTs;) {
    const parts = localParts(ts, zone);
    const offset = localOffset(ts, parts);
    const nextHour = Math.floor((ts + offset) / HOUR) * HOUR + HOUR - offset;
    let end = Math.min(nextHour, endTs);
    if (localOffset(end, localParts(end, zone)) !== offset) {
      let lo = Math.floor(ts / 1000), hi = Math.ceil(end / 1000);
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (localOffset(mid * 1000, localParts(mid * 1000, zone)) === offset) lo = mid;
        else hi = mid;
      }
      end = Math.min(end, hi * 1000);
    }
    if (inRecap(parts, year)) {
      if (clipStart === null) clipStart = ts;
      clipEnd = end;
    }
    ts = end;
  }
  if (clipStart === null || clipEnd <= clipStart) return null;
  if (clipStart === startTs && clipEnd === endTs) return event;
  return {
    ...event,
    ts: clipStart,
    endTs: clipEnd,
    watchedSec: event.watchedSec * (clipEnd - clipStart) / length
  };
}

function mergeIntervals(events, global = false) {
  if (global) return dedupeUnitIntervals(events);
  const merged = [];
  let group;
  for (const event of sorted(events)) {
    const end = Math.max(event.ts, event.endTs);
    if (!group || event.ts >= group.endTs) {
      group = { ts: event.ts, endTs: end, sum: 0, max: 0, slices: [] };
      merged.push(group);
    }
    const last = group.slices.at(-1);
    const from = last ? Math.max(last.endTs, event.ts) : event.ts;
    if (!last || end > from) group.slices.push({ ts: from, endTs: end, tz: event.tz });
    group.endTs = Math.max(group.endTs, end);
    group.sum += event.watchedSec;
    group.max = Math.max(group.max, event.watchedSec);
  }
  return merged.flatMap(group => {
    const wall = (group.endTs - group.ts) / 1000;
    const watched = Math.min(group.sum, Math.max(group.max, wall));
    return group.slices.map(slice => ({
      ...slice, watchedSec: wall > 0 ? watched * (slice.endTs - slice.ts) / (wall * 1000) : watched
    }));
  });
}

function completion(events, kind) {
  let completedClusters = 0;
  let cluster = [];
  let lastEnd = -Infinity;
  function finish() {
    if (!cluster.length) return;
    let duration = 0;
    let maxPos = 0;
    for (const event of cluster) {
      duration = Math.max(duration, event.durSec || 0);
      maxPos = Math.max(maxPos, event.maxPosSec || 0);
    }
    const endReached = duration < 300 ? maxPos >= duration * 0.9
      : kind === "tv" ? maxPos >= duration * 0.85 || duration - maxPos <= 120
        : maxPos >= duration * 0.88 || duration - maxPos <= 300;
    if (duration > 0 && endReached && sum(dedupeUnitIntervals(cluster), e => e.watchedSec) >= Math.min(duration * 0.35, 3600)) {
      completedClusters++;
    }
  }
  for (const event of sorted(events)) {
    if (event.ts - lastEnd >= config.REWATCH_GAP_DAYS * DAY) {
      finish();
      cluster = [];
      lastEnd = -Infinity;
    }
    cluster.push(event);
    lastEnd = Math.max(lastEnd, event.endTs);
  }
  finish();
  return { completed: completedClusters > 0, rewatchCount: Math.max(0, completedClusters - 1) };
}

function add(buckets, key, value) {
  buckets.set(key, (buckets.get(key) || 0) + value);
}

function shares(buckets, limit = Infinity, total = sum([...buckets.values()], n => n)) {
  return [...buckets].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit).map(([key, watchedSec]) => ({ key, watchedSec, share: watchedSec / total }));
}

function longestStreak(days) {
  let previous = -Infinity;
  let current = 0;
  let max = 0;
  for (const [day, sec] of [...days].sort((a, b) => a[0] - b[0])) {
    if (sec + 1e-8 < config.STREAK_MIN_SEC) continue;
    current = day - previous === DAY ? current + 1 : 1;
    previous = day;
    max = Math.max(max, current);
  }
  return max;
}

function dayBadge(hours) {
  const total = sum(hours, n => n);
  if (!total) return null;
  if (sum([...hours.slice(22), ...hours.slice(0, 6)], n => n) >= total * 0.4) return "Ночной зритель";
  return ["Утренний", "Дневной", "Вечерний"]
    .map((label, i) => ({ label, secs: sum(hours.slice(6 + i * 6, 12 + i * 6), n => n) }))
    .sort((a, b) => b.secs - a.secs)[0].label;
}

function unitKeyFor(event) {
  const tid = stats.resolveTid(event.tid);
  const metadata = stats.titles.items[tid];
  const kind = metadata?.kind ?? (/^(?:tmdb:tv:|cid:s:)/.test(tid) || event.e != null ? "tv" : "movie");
  const unit = event.e == null && tid.startsWith("magnet:")
    ? `${tid}#file:${event.fileKey}`
    : kind === "movie" ? tid : event.e != null
      ? `${tid}#S${event.s ?? 1}E${event.e}` : `${tid}#file:${event.fileKey}`;
  return { tid, metadata, kind, unit };
}

function dedupeUnitWatches(watches) {
  const groups = new Map();
  for (const event of watches) {
    const { unit } = unitKeyFor(event);
    if (!groups.has(unit)) groups.set(unit, []);
    groups.get(unit).push(event);
  }
  return [...groups.values()].flatMap(dedupeUnitIntervals);
}

function dedupeUnitIntervals(group) {
  const result = [];
  const boundaries = [];
  const points = new Map();
  for (const event of group) {
    const length = event.endTs - event.ts;
    if (length <= 0) {
      const previous = points.get(event.ts);
      if (!previous || event.watchedSec > previous.watchedSec) points.set(event.ts, event);
      continue;
    }
    const sample = { event, rate: event.watchedSec / length };
    boundaries.push({ ts: event.ts, sample, start: true }, { ts: event.endTs, sample, start: false });
  }
  for (const ts of points.keys()) boundaries.push({ ts });
  boundaries.sort((a, b) => a.ts - b.ts);

  // Attribute each overlap to the sample with the most playback per second.
  const prefer = (sample, best) => !best || sample.rate > best.rate || (sample.rate === best.rate
    && String(sample.event.fileKey).localeCompare(String(best.event.fileKey)) < 0);
  const active = new Set();
  let previousTs;
  for (const { ts, sample, start } of boundaries) {
    if (ts > previousTs) {
      let best;
      let withZone;
      for (const current of active) {
        if (prefer(current, best)) best = current;
        if (current.event.tz && prefer(current, withZone)) withZone = current;
      }
      if (best) {
        const { event, rate } = best;
        const tz = !event.tz && withZone ? withZone.event.tz : event.tz;
        const whole = previousTs === event.ts && ts === event.endTs;
        result.push(whole && tz === event.tz ? event : {
          ...event, tz, ts: previousTs, endTs: ts, watchedSec: whole ? event.watchedSec : rate * (ts - previousTs)
        });
        points.delete(previousTs);
      }
    }
    if (start) active.add(sample);
    else if (sample) active.delete(sample);
    previousTs = ts;
  }
  result.push(...points.values());
  return result;
}

function contentStats(watches, favorites, watchedByUnit) {
  const titles = new Map();
  for (const event of sorted(watches)) {
    const { tid, metadata, kind, unit } = unitKeyFor(event);
    if (!titles.has(tid)) titles.set(tid, { metadata, kind, events: [], units: new Map() });
    const title = titles.get(tid);
    title.events.push(event);
    if (!title.units.has(unit)) title.units.set(unit, []);
    title.units.get(unit).push(event);
  }

  return [...titles].map(([tid, { metadata, kind, events, units }]) => {
    const entries = [...units].map(([key, group]) => ({
      key, watchedSec: watchedByUnit.get(key) || 0, ...completion(group, kind)
    }));
    const watchedSec = sum(entries, e => e.watchedSec);
    const completedUnits = entries.filter(e => e.completed).length;
    const rewatchCount = entries.reduce((max, entry) => Math.max(max, entry.rewatchCount), 0);
    const rewatchScore = sum(entries, e => e.rewatchCount) / Math.max(1, completedUnits);
    const isFavoriteYear = Number(favorites.has(tid));
    const baseSec = kind === "tv" ? 7200 * Math.log2(1 + watchedSec / 7200) : watchedSec;
    const score = baseSec * (1 + 0.45 * Math.min(rewatchScore, 3) + 0.25 * isFavoriteYear)
      * (completedUnits ? 1 : 0.6);
    const lengths = events.map(e => e.durSec).filter(n => n > 0).sort((a, b) => a - b);
    const mid = Math.floor(lengths.length / 2);
    const runtime = lengths.length ? (lengths[mid] + lengths[Math.floor((lengths.length - 1) / 2)]) / 120 : null;
    const runtimeKey = kind === "tv" ? "episodeRuntimeMin" : "runtimeMin";
    return {
      ...metadata, tid, kind, title: metadata?.title || events[0].fileKey?.split("|").at(-1) || tid,
      [runtimeKey]: metadata?.[runtimeKey] ?? runtime,
      watchedSec, completedUnits, completed: completedUnits > 0, rewatchCount,
      ...(kind === "tv" ? { seriesRewatchScore: rewatchScore } : {}), isFavoriteYear, score, units: entries
    };
  }).sort((a, b) => b.score - a.score || a.tid.localeCompare(b.tid));
}

function aggregate(events, uid, year, fallbackTz = null, cutoff = -Infinity) {
  for (const event of events) {
    if (event.type === "forget_user" && event.uid === uid) cutoff = Math.max(cutoff, event.beforeTs);
  }
  const watches = [];
  const favorites = new Set();
  const actions = {};
  const peers = new Map();
  const hosted = new Set();
  let togetherSec = 0;
  let rouletteHits = 0;
  let pollMatches = 0;

  for (const event of events) {
    const ts = stats.eventTime(event);
    if (event.type === "forget_user") continue;
    if (event.type === "watch") {
      if (ts > cutoff && event.uid === uid && event.tid && event.watchedSec > 0) {
        const watch = !event.tz && fallbackTz ? { ...event, tz: fallbackTz } : event;
        const clipped = clipToRecap(watch, fallbackTz, year);
        if (clipped) watches.push(clipped);
      }
      continue;
    }
    if (!inRecap(localParts(ts, event.tz || fallbackTz || "UTC"), year)) continue;
    if (event.type === "party_segment") {
      const member = event.members?.find(m => m.uid === uid);
      if (!member) continue;
      const from = Math.max(member.fromTs, cutoff);
      if (from >= member.toTs) continue;
      const ratio = (member.toTs - from) / (member.toTs - member.fromTs);
      const sec = member.coPlayingSec * ratio;
      if (from > member.fromTs && sec < 180) continue;
      togetherSec += sec;
      for (const [peer, value] of Object.entries(member.peersSec || {})) add(peers, peer, value * ratio);
      if (member.host) hosted.add(event.roomId);
    } else if (ts > cutoff) {
      if (event.type === "action" && event.uid === uid) {
        if (event.act === "favorite") favorites.add(stats.resolveTid(event.tid));
        if (["add_magnet", "favorite", "custom_audio", "ai_discovery", "recap_share"].includes(event.act)) {
          actions[event.act] = (actions[event.act] || 0) + 1;
        }
      }
      if (event.type === "party_pick") {
        if (event.mode === "roulette" && event.proposedBy === uid) rouletteHits++;
        if (event.mode === "poll" && event.votes?.[uid]
          && stats.resolveTid(event.votes[uid]) === stats.resolveTid(event.winnerTid)) pollMatches++;
      }
    }
  }

  const dedupedWatches = dedupeUnitWatches(watches);
  const watchedByUnit = new Map();
  for (const event of dedupedWatches) add(watchedByUnit, unitKeyFor(event).unit, event.watchedSec);
  const titles = contentStats(watches, favorites, watchedByUnit);
  const merged = mergeIntervals(dedupedWatches, true);
  const totalWatchedSec = sum(merged, e => e.watchedSec);
  const months = Array(12).fill(0);
  const hours = Array(24).fill(0);
  const days = new Map();
  for (const e of merged) {
    distribute(e, fallbackTz, (slot, sec, knownZone) => {
      months[slot.month - 1] += sec;
      if (knownZone) {
        add(days, Date.UTC(slot.year, slot.month - 1, slot.day), sec);
        hours[slot.hour] += sec;
      }
    }, year);
  }

  const genres = new Map();
  const devices = new Map();
  const audio = new Map();
  const quality = new Map();
  const subtitles = new Map();
  let subtitleSec = 0;
  const watchSec = sum(dedupedWatches, e => e.watchedSec);
  for (const event of dedupedWatches) {
    const sec = event.watchedSec;
    const tags = stats.titles.items[stats.resolveTid(event.tid)]?.genres || [];
    for (const genre of tags) add(genres, genre, sec / tags.length);
    if (event.dev) add(devices, event.dev, sec);
    if (event.audio) add(audio, event.audio, sec);
    if (event.qual) add(quality, event.qual, sec);
    if (event.sub) {
      subtitleSec += sec;
      add(subtitles, event.sub, sec);
    }
  }

  return {
    year, eligible: totalWatchedSec >= 7200 && titles.filter(t => t.watchedSec >= 600).length >= 3,
    totalWatchedSec, totalHours: totalWatchedSec / 3600, totalDays: totalWatchedSec / 86400,
    movies: sum(titles, t => t.kind === "movie" ? t.completedUnits : 0),
    episodes: sum(titles, t => t.kind === "tv" ? t.completedUnits : 0),
    months, streak: longestStreak(days),
    devices: watchSec && sum([...devices.values()], n => n) >= watchSec * 0.7 ? shares(devices, Infinity, watchSec) : null,
    genres: shares(genres, 4), hours, dayBadge: dayBadge(hours), audio: shares(audio), quality: shares(quality),
    subtitles: shares(subtitles),
    subtitleShare: watchSec ? subtitleSec / watchSec : 0,
    togetherSec, togetherHours: togetherSec / 3600,
    displayTogetherHours: Math.min(togetherSec, totalWatchedSec) / 3600,
    peers: shares(peers, 3).map(({ key, watchedSec }) => ({ uid: key, watchedSec })),
    hostedRooms: hosted.size, rouletteHits, pollMatches, actions, titles, topTitles: titles.slice(0, 3)
  };
}

function trimRecaps(recaps) {
  const counts = new Map();
  const keys = Object.keys(recaps);
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i];
    const uid = key.split("|", 1)[0];
    const count = counts.get(uid) || 0;
    if (count >= MAX_RECAPS_PER_USER) delete recaps[key];
    else counts.set(uid, count + 1);
  }
  const retained = Object.keys(recaps);
  for (const key of retained.slice(0, Math.max(0, retained.length - MAX_RECAPS_PER_YEAR))) delete recaps[key];
}

function cacheFor(year) {
  if (caches.has(year)) return caches.get(year);
  const file = path.join(config.STATS_DIR, `recap-cache-${year}.json`);
  const entry = { data: readJsonFile(file) };
  entry.write = makeJsonWriter(file, () => entry.data);
  if (entry.data?.recaps) {
    const count = Object.keys(entry.data.recaps).length;
    trimRecaps(entry.data.recaps);
    if (Object.keys(entry.data.recaps).length !== count) entry.write();
  }
  caches.set(year, entry);
  return entry;
}

async function readUserEvents(uid, name, signature, scans) {
  const previous = scans?.get(name);
  if (previous?.size === signature.size && previous.mtimeMs === signature.mtimeMs) return previous.events;

  const events = [];
  for await (const event of stats.readEvents(name)) {
    if (event.uid === uid || event.proposedBy === uid || event.votes?.[uid]
      || (event.type === "party_segment" && event.members?.some(m => m.uid === uid))) events.push(event);
  }
  scans?.set(name, { ...signature, events });
  return events;
}

async function build(uid, year, tz, scans = new Map(), attempt = 1) {
  const signature = await stats.filesSignature(year);
  if (!Object.keys(signature).length) return aggregate([], uid, year, tz);
  await stats.loadCutoffs();
  const signatureKey = JSON.stringify(signature);
  const titlesUpdatedAt = stats.titles.metaUpdatedAt;
  const cutoff = stats.cutoffs.get(uid) ?? null;
  const key = uid + "|" + (tz || "");
  const entry = cacheFor(year);
  const now = Date.now();
  const matches = data => data?.version === CACHE_VERSION && data.titlesUpdatedAt === titlesUpdatedAt
    && JSON.stringify(data.filesSignature) === signatureKey && now - data.generatedAt < DAY;
  const hit = matches(entry.data) && entry.data.recaps?.[key];
  if (hit && hit.cutoff === cutoff && now - hit.generatedAt < DAY) return hit.recap;
  const events = [];
  const start = Date.UTC(year - 1, 11, 30);
  const end = Date.UTC(year + 1, 0, 2);
  for (const [name, fileSignature] of Object.entries(signature)) {
    for (const event of await readUserEvents(uid, name, fileSignature, scans)) {
      const ts = stats.eventTime(event);
      const eventEnd = event.type === "watch" && Number.isFinite(event.endTs) ? Math.max(ts, event.endTs) : ts;
      if (eventEnd >= start && ts <= end) events.push(event);
    }
  }
  // An append, alias update or history deletion during streaming invalidates this snapshot.
  if (stats.titles.metaUpdatedAt !== titlesUpdatedAt || (stats.cutoffs.get(uid) ?? null) !== cutoff
    || JSON.stringify(await stats.filesSignature(year)) !== signatureKey
    || (stats.cutoffs.get(uid) ?? null) !== cutoff || stats.titles.metaUpdatedAt !== titlesUpdatedAt) {
    if (attempt < MAX_BUILD_ATTEMPTS) return build(uid, year, tz, scans, attempt + 1);
    throw Object.assign(new Error("История обновляется. Повторите запрос чуть позже."), { status: 503 });
  }

  const recap = aggregate(events, uid, year, tz, cutoff ?? -Infinity);
  if (!matches(entry.data)) {
    entry.data = { version: CACHE_VERSION, generatedAt: now, titlesUpdatedAt, filesSignature: signature, recaps: {} };
  }
  delete entry.data.recaps[key];
  entry.data.recaps[key] = { cutoff, generatedAt: now, recap };
  trimRecaps(entry.data.recaps);
  entry.write();
  return recap;
}

function cachedRecap(uid, year, tz, scans) {
  const key = JSON.stringify([uid, year, tz]);
  if (!inflight.has(key)) inflight.set(key, build(uid, year, tz, scans).finally(() => inflight.delete(key)));
  return inflight.get(key);
}

async function getRecap(uid, year, tz = null) {
  const recap = await cachedRecap(uid, year, tz);
  const scores = [...ratingsOf(uid).values()].filter(rating =>
    Number.isFinite(rating.ua) && inRecap(localParts(rating.ua, tz || "UTC"), year)
  );
  return {
    ...recap,
    ratingsSummary: {
      count: scores.length,
      average: scores.length ? Math.round(scores.reduce((sum, rating) => sum + rating.s, 0) * 10 / scores.length) / 10 : null
    },
    peers: recap.peers.map(({ uid: peerId, watchedSec }) => {
      const peer = getUser(peerId);
      return peer?.recap_opt_out
        ? { uid: null, name: "Скрытый зритель", avatar: null, watchedSec }
        : { uid: peerId, name: peer?.name || "Зритель", avatar: peer?.avatar || null, watchedSec };
    })
  };
}

async function getYears(uid, tz, maxYear = recapWindow(Date.now(), tz).maxYear) {
  const candidates = new Set();
  const limit = Math.min(maxYear, 9999);
  for (const year of (await stats.eventFiles()).keys()) {
    for (const value of [year - 1, year, year + 1]) if (value >= 1000 && value <= limit) candidates.add(value);
  }
  const years = [];
  const scans = new Map();
  for (const year of [...candidates].sort((a, b) => b - a)) {
    if ((await cachedRecap(uid, year, tz, scans)).eligible) years.push(year);
    // Lower years can only reference files up to this UTC year.
    for (const name of scans.keys()) {
      if (Number(name.slice(7, 11)) > year) scans.delete(name);
    }
  }
  return years;
}

async function invalidateUser(uid) {
  const files = await fs.promises.readdir(config.STATS_DIR).catch(err => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  for (const name of files || []) {
    const match = /^recap-cache-(\d{4})\.json$/.exec(name);
    if (match) cacheFor(Number(match[1]));
  }
  for (const entry of caches.values()) {
    let changed = false;
    for (const key of Object.keys(entry.data?.recaps || {})) {
      if (key.startsWith(uid + "|")) {
        delete entry.data.recaps[key];
        changed = true;
      }
    }
    if (changed && files) {
      entry.write();
      await entry.write.flushAsync();
    }
  }
}

module.exports = { aggregate, completion, mergeIntervals, distribute, getYears, getRecap, invalidateUser };

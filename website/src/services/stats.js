"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const { createHash } = require("node:crypto");
const config = require("../config");
const { makeJsonWriter, readJsonFile, pendingWriters } = require("../utils/json-writer");
const { getUser, setRecapOptOut } = require("./users");
const { posterQueryVariants } = require("../../poster-query");

const OWNER_RE = /^u_\d{1,25}$/;
const DAY = 86_400_000;
const CURRENT_VERSION = 1;
const MIGRATE_EVENT = { 1: event => event };
const TIME_ZONES = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
const TZ_CACHE_LIMIT = 512;
const tzCache = new Map();
const DEVICES = new Set(["desktop-qt", "android", "android-tv", "tizen", "web", "discord"]);
const ACTIONS = new Set(["add_magnet", "favorite", "custom_audio", "ai_discovery", "recap_share"]);
const FILE_RE = /^events-(\d{4})\.jsonl(?:\.gz)?$/;
const TID_RE = /^(?:tmdb:(?:movie|tv):\d+|cid:.{1,200}|magnet:\d{1,20}|raw:[a-f0-9]{12})$/;
const VARIANT_TIMESTAMP_TOLERANCE_MS = 20;
const sessions = new Map();
const anchorsAfter = new Map();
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
const titlesPath = path.join(config.STATS_DIR, "titles.json");
const saved = enabled ? readJsonFile(titlesPath) : null;
const titles = {
  metaUpdatedAt: Number(saved?.metaUpdatedAt) || 0,
  items: Object.assign(Object.create(null), saved?.items),
  aliases: Object.assign(Object.create(null), saved?.aliases)
};
if (enabled) pendingWriters.unshift({
  prepareFlush() {
    stopping = true;
    return drain;
  },
  flush: flushStatsSync
});
const titlesWriter = enabled ? makeJsonWriter(titlesPath, () => titles) : null;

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
  try {
    const zone = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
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

function requestMeta(req) {
  return { dev: deviceOf(req), tz: validateTz(req.get("X-Suslik-Tz")) };
}

function rawTid(name) {
  if (typeof name !== "string" || !name.trim()) return null;
  const query = name.trim().slice(0, 160);
  const variant = posterQueryVariants(query)[1] || query;
  const words = variant.normalize("NFKC").replace(/\.(?:mkv|mp4|avi|mov|webm|m4v|m2ts|ts|iso)$/i, "")
    .replace(/[._]+/g, " ");
  // Match the cleanup used by escapeTitle() before the web client requests a poster.
  const title = words
    .replace(/\b(?:2160p|1080p|720p|480p|4k|8k|web[- ]?dl|web[- ]?rip|blu[- ]?ray|bdrip|bdremux|remux|hdr10?\+?|dv|dovi|hevc|h[ .]?26[45]|x26[45]|aac|dts|ddp?5?[ .]?1|proper|repack|extended|limited|internal|amzn|nf|dsnp|hmax|yts|rarbg)\b.*$/i, "")
    .replace(/[\[\](){}]/g, " ")
    .replace(/^(.+?\S)\s+\b(?:19|20)\d{2}\b.*$/, "$1")
    .replace(/[\s-]+$/, "").trim();
  const clean = (title || words).toLowerCase().replace(/\s+/g, " ").trim();
  return "raw:" + createHash("sha1").update(clean).digest("hex").slice(0, 12);
}

function resolveTid(tid) {
  const visited = [];
  for (let i = 0; i < 4; i++) {
    visited.push(tid);
    const next = titles.aliases[tid];
    if (!next) break;
    const cycle = visited.indexOf(next);
    if (cycle !== -1) return visited.slice(cycle).sort()[0];
    tid = next;
  }
  return tid;
}

function touchTitles(now) {
  titles.metaUpdatedAt = Math.max(now, titles.metaUpdatedAt + 1);
  titlesWriter();
}

const rank = tid => ({ raw: 0, magnet: 1, cid: 2, tmdb: 3 })[tid.split(":")[0]];

function linkAlias(from, to, now = Date.now()) {
  if (!enabled || !from || !to || !TID_RE.test(from) || !TID_RE.test(to)) return;
  const left = resolveTid(from);
  const right = resolveTid(to);
  const leftRank = rank(left);
  const rightRank = rank(right);
  if (leftRank === rightRank) return;
  const [alias, target] = leftRank > rightRank ? [right, left] : [left, right];
  // Refuse to extend a malformed chain loaded from disk.
  if (titles.aliases[target] || titles.aliases[alias]) return;
  titles.aliases[alias] = target;
  touchTitles(now);
}

function identify({ magnetId, cid, name, tmdbId, kind } = {}) {
  const magnet = /^\d{1,20}$/.test(String(magnetId)) ? "magnet:" + magnetId : null;
  const canonical = typeof cid === "string" && cid.trim() && TID_RE.test("cid:" + cid) ? "cid:" + cid : null;
  const raw = rawTid(name);
  const tmdb = (kind === "movie" || kind === "tv") && /^\d+$/.test(String(tmdbId)) ? `tmdb:${kind}:${tmdbId}` : null;
  const tid = tmdb || canonical || magnet || raw;
  for (const id of [magnet, canonical, raw]) if (id !== tid) linkAlias(id, tid);
  return tid;
}

function upsertTitleFromTmdb(query, match, body, ref, context = {}, now = Date.now()) {
  if (!enabled || !ref) return;
  const kind = ref.media_type;
  const tid = identify({ ...context, name: query, kind, tmdbId: ref.id });
  if (!tid?.startsWith("tmdb:")) return;
  const previous = titles.items[tid];
  const durationKey = kind === "tv" ? "episodeRuntimeMin" : "runtimeMin";
  const runtime = Number(body.runtime) || null;
  const genres = previous?.[durationKey] && !runtime ? previous.genres : body.genres || [];
  const enriched = (genres.length && String(genres) !== String(previous?.genres))
    || (runtime && !previous?.[durationKey]);
  if (previous && now - previous.updatedAt < 30 * DAY) {
    if (enriched) {
      if (genres.length) previous.genres = genres;
      if (runtime && !previous[durationKey]) previous[durationKey] = runtime;
      previous.lastSeenAt = Math.max(now, previous.lastSeenAt);
      touchTitles(now);
    } else if (now - previous.lastSeenAt >= DAY) {
      previous.lastSeenAt = now;
      titlesWriter();
    }
    return;
  }
  titles.items[tid] = {
    title: body.title || previous?.title || match?.title || match?.name || query,
    origTitle: body.original || previous?.origTitle || null,
    kind,
    year: Number(body.year) || previous?.year || null,
    tmdbId: Number(ref.id),
    genres: genres.length ? genres : previous?.genres || [],
    [durationKey]: runtime || previous?.[durationKey] || null,
    posterPath: body.poster?.split("/").pop() || previous?.posterPath || null,
    rating: body.rating ?? previous?.rating ?? null,
    firstSeenAt: previous?.firstSeenAt ?? now,
    lastSeenAt: now,
    updatedAt: now
  };
  touchTitles(now);
}

function trackMeta(tracks, fileKey, magnetId) {
  const { parseResolution, parseVideoTech, store } = require("./mediatags");
  const au = tracks?.audio || "";
  const sp = tracks?.spu;
  const path = fileKey.slice(fileKey.indexOf("|") + 1);
  const external = au && require("./custom-audio").isCustomTrack(magnetId, path, au);
  const audio = tracks?.sidecar || /^(?:custom:|внешняя озвучка)/i.test(au)
    || external
    ? "custom" : /дубляж|\bdub\b/i.test(au) ? "dub"
      : /оригинал|\borig\b/i.test(au) ? "orig"
        : /многоголос|двухголос|одноголос|hdrezka|lostfilm|jaskier|кубик|tvshows|red\s*head|newstudio|anilibria|studio\s*band/i.test(au)
          ? "voiceover" : au ? "other" : null;
  const sub = !sp || sp === "__off__" ? null
    : /\b(?:ru|rus)|(?:^|[^\p{L}])рус/iu.test(sp) ? "ru"
      : /\b(?:en|eng)|(?:^|[^\p{L}])англ/iu.test(sp) ? "en" : "other";
  const profile = store.get(magnetId);
  const dimensions = profile?.meta;
  const streams = dimensions?.w > 0 && dimensions?.h > 0
    ? [{ codec_type: "video", width: dimensions.w, height: dimensions.h }] : [];
  const resolution = parseResolution(tracks?.quality) || parseResolution(path, streams);
  const trackTech = parseVideoTech(tracks?.quality);
  const tech = /\bSDR\b/i.test(tracks?.quality || "") || trackTech !== "SDR" ? trackTech
    : parseVideoTech(path, [], profile?.t || []);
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
  if (canRecord(uid) && ACTIONS.has(act)) enqueue({ type: "action", uid, ts, act, tid });
}

function episodeOf(fileKey) {
  const path = fileKey.slice(fileKey.indexOf("|") + 1);
  const episode = require("./custom-audio").videoEpisode(path);
  return { s: episode?.season ?? null, e: episode?.episode ?? null };
}

function saveSession(session) {
  const { prevAtMs, receivedAt, lastProgress, ...event } = session;
  if (event.watchedSec > 0) enqueue(event);
}

function isMirroredProgress(uid, fileKey, tid, episode, next, receivedAt, dev) {
  const titleId = resolveTid(tid);
  const knownMovie = episode.e === null && /^(?:tmdb:movie:|cid:m:)/.test(titleId);
  if (!knownMovie && (episode.s === null || episode.e === null)) return false;

  // Android reuses the timestamp. Desktop can stamp the two copies separately.
  const tolerance = dev === "desktop-qt" ? VARIANT_TIMESTAMP_TOLERANCE_MS : 0;
  for (const other of sessions.values()) {
    if (other.uid === uid && other.fileKey !== fileKey && other.dev === dev
      && other.s === episode.s && other.e === episode.e
      && Math.abs(other.prevAtMs - next.a) <= tolerance
      && Math.abs(other.receivedAt - receivedAt) < 900_000
      && other.lastProgress.p === next.p && other.lastProgress.l === next.l
      && resolveTid(other.tid) === titleId) return true;
  }
  return false;
}

function onWatchProgress(uid, fileKey, old, next, tracks, meta = {}) {
  const cutoff = Math.max(anchorsAfter.get(uid) ?? -Infinity, cutoffs.get(uid) ?? -Infinity);
  if (!canRecord(uid) || next.a <= cutoff) return;
  const magnetId = fileKey.split("|")[0];
  const tid = identify({ magnetId, cid: next.cid });
  const episode = episodeOf(fileKey);
  const dev = DEVICES.has(meta.dev) ? meta.dev : null;
  const receivedAt = next.c ?? Date.now();
  const posSec = Math.floor(next.p / 1000);
  const durSec = next.l > 0 ? Math.floor(next.l / 1000) : null;
  const key = uid + ":" + fileKey;
  let session = sessions.get(key);
  if (session && next.a < session.prevAtMs) return;
  if (isMirroredProgress(uid, fileKey, tid, episode, next, receivedAt, dev)) return;
  if (session && (next.a - session.prevAtMs > 1800_000 || resolveTid(session.tid) !== resolveTid(tid)
    || receivedAt - session.receivedAt >= 900_000)) {
    saveSession(session);
    session = null;
  }
  if (!session) {
    const anchor = old && old.a > cutoff
      && next.a > old.a && next.a - old.a <= 1800_000 ? old : next;
    session = {
      type: "watch", uid, fileKey, tid, ...episode,
      ts: anchor.a, endTs: anchor.a, prevAtMs: anchor.a,
      watchedSec: 0, maxPosSec: Math.floor(anchor.p / 1000), durSec: null
    };
    sessions.set(key, session);
  }
  const delta = posSec - session.maxPosSec;
  const wallDeltaSec = (next.a - session.prevAtMs) / 1000;
  if (delta > 0) {
    if (wallDeltaSec > 0 && delta <= wallDeltaSec * 2.2 + 15) session.watchedSec += delta;
    session.maxPosSec = posSec;
  }
  Object.assign(session, trackMeta(tracks, fileKey, magnetId), {
    prevAtMs: next.a, endTs: next.a, receivedAt,
    lastProgress: { p: next.p, l: next.l },
    durSec: durSec ?? session.durSec, dev,
    tz: normalizeTz(meta.tz)
  });
}

function onPartySegment(event) {
  if (enabled && event.members.filter(m => m.coPlayingSec >= 180).length >= 2) {
    enqueue({ type: "party_segment", ...event });
  }
}

function onPartyPick(room, mode, winner, votes = new Map(), ts = Date.now()) {
  if (!enabled) return;
  const candidateTid = c => identify({ magnetId: c.ad_id, cid: c.canonical_id, name: c.name });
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
    if (now - session.receivedAt < 900_000) continue;
    saveSession(session);
    sessions.delete(key);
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

function health() {
  return { enabled, activeWatchSessions: sessions.size, activeRoomSegments: roomHooks.count(), counters: { ...counters } };
}

module.exports = {
  enabled, isOwner, canRecord, validateTz, requestMeta, rawTid, resolveTid, identify, linkAlias,
  upsertTitleFromTmdb, onWatchProgress, onAction, onPartySegment, onPartyPick, setRoomHooks,
  flushStatsSync, flushJournal, expireSessions, forgetUser, optOut, health, counters, titles,
  readEvents, eventFiles, eventTime, filesSignature, loadCutoffs, cutoffs
};

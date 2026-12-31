"use strict";

const path = require("node:path");
const { createHash } = require("node:crypto");
const config = require("../config");
const { makeJsonWriter, readJsonFile, readVersionedJsonFile } = require("../utils/json-writer");
const { parseMediaName, stripEdition, decimalVersionFallback, latinToCyrillic } = require("./title-parser");

const DAY = 86_400_000;
const MAX_TITLES = 250_000;
const MAX_ALIASES = 250_000;
const TID_RE = /^(?:tmdb:(?:movie|tv):[0-9]{1,16}|cid:[^\p{C}]{1,200}|magnet:[0-9]{1,20}|raw:[a-f0-9]{12})$/u;
const listeners = new Set();
const VERSION = 1;
const titlesPath = path.join(config.DATA_DIR, "titles.json");
const current = readVersionedJsonFile(titlesPath, VERSION);
const stored = current ?? readJsonFile(path.join(config.STATS_DIR, "titles.json"));
const migrations = new Map([[0, data => ({ ...data, v: 1 })]]);
let saved = stored;
while (saved && migrations.has(saved.v ?? 0)) saved = migrations.get(saved.v ?? 0)(saved);
if (saved?.v !== VERSION) saved = null;
const titles = {
  v: VERSION,
  metaUpdatedAt: Number(saved?.metaUpdatedAt) || 0,
  items: Object.assign(Object.create(null), saved?.items),
  aliases: Object.assign(Object.create(null), saved?.aliases)
};
const titlesWriter = makeJsonWriter(titlesPath, () => titles);
if (saved && saved !== current) titlesWriter.flush(true);
let itemCount = Object.keys(titles.items).length;
let aliasCount = Object.keys(titles.aliases).length;
let aliasRevision = 0;

function trim(store, count, limit, provisional = () => true) {
  if (count <= limit) return count;
  const keep = limit - Math.floor(limit / 100);
  const keys = Object.keys(store);
  for (const key of keys) {
    if (!provisional(key)) continue;
    delete store[key];
    if (--count <= keep) return count;
  }
  for (const key of keys) {
    if (!Object.hasOwn(store, key)) continue;
    delete store[key];
    if (--count <= keep) break;
  }
  return count;
}

function storeTitle(tid, item) {
  if (!Object.hasOwn(titles.items, tid)) itemCount++;
  titles.items[tid] = item;
  itemCount = trim(titles.items, itemCount, MAX_TITLES, key => !titles.items[key].updatedAt);
}

const maxReleaseYear = () => new Date().getUTCFullYear() + 2;

// The original normalization is part of the persisted raw:* key format.
function legacyPosterVariant(query) {
  const clean = query
    .replace(/^(?:\[[^\]]*\]\s*)+/, "")
    .replace(/^[\w.]+-raws?\b[\s-]*/i, "").replace(/^[^\s]*-\s+(?:RAWS?\s+)?/i, "")
    .replace(/\b(?:TrueHD|Atmos|DTS(?:-HD)?|DDP?\d?(?:\.\d)?|AAC|AC3|FLAC|HDR10?\+?|Dolby|Vision|REMUX|10bit|8bit)\b/gi, " ")
    .replace(/\s[-~]\s*\d{1,3}\s*[-~]\s*\d{1,3}\b.*$/, "")
    .replace(/\bS\d{1,2}(?:\s*[-–]\s*S?\d{1,2})?\b.*$/i, "")
    .replace(/\b(?:Season|Seasons|Сезон)\s*\d+.*$/i, "")
    .replace(/\b\d{1,2}(?:\s*[-–]\s*\d{1,2})?\s*(?:-?й\s*)?(?:сезон\p{L}*|season\p{L}*).*$/iu, "")
    .replace(/\s+[-–]\s*$/, "").replace(/\s+/g, " ").trim();
  if (clean.length >= 2 && clean !== query) return clean;
  const nodash = (clean || query).replace(/[-–_:]+/g, " ").replace(/\s+/g, " ").trim();
  return nodash.length >= 2 && nodash !== query ? nodash : query;
}

function cleanReleaseTitle(query, keepYear = false) {
  const variant = legacyPosterVariant(query);
  const words = variant.normalize("NFKC").replace(/\.(?:mkv|mp4|avi|mov|webm|m4v|m2ts|ts|iso)$/i, "")
    .replace(/[._]+/g, " ");
  // Match the cleanup used by escapeTitle() before the web client requests a poster.
  let title = words
    .replace(/\b(?:S\d{1,2}\s*E\d{1,3}|\d{1,2}x\d{1,3}|2160p|1080p|720p|480p|4k|8k|web[- ]?dl|web[- ]?rip|blu[- ]?ray|bdrip|bdremux|remux|hdr10?\+?|dv|dovi|hevc|h[ .]?26[45]|x26[45]|aac|dts|ddp?5?[ .]?1|proper|repack|extended|limited|internal|amzn|nf|dsnp|hmax|yts|rarbg)\b.*$/i, "")
    .replace(/[\[\](){}]/g, " ");
  if (!keepYear) {
    const maxYear = maxReleaseYear();
    const yearMatch = [...title.matchAll(/(?<=\S)\s+\b((?:19|20)\d{2})\b/g)].find(m => Number(m[1]) <= maxYear);
    if (yearMatch) title = title.slice(0, yearMatch.index);
  }
  title = title.replace(/[\s-]+$/, "").trim();
  return (title || words).replace(/\s+/g, " ").trim();
}

function rawTid(name, keepYear = false) {
  if (typeof name !== "string" || !name.trim()) return null;
  const clean = cleanReleaseTitle(name.trim().slice(0, 160), keepYear).toLowerCase();
  return "raw:" + createHash("sha1").update(clean).digest("hex").slice(0, 12);
}

function fallbackTitle(name) {
  if (typeof name !== "string" || !name.trim()) return null;
  const query = name.trim().slice(0, 300);
  return parseMediaName(query).title || query;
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

function trimAliases() {
  for (const key of Object.keys(titles.aliases)) {
    const target = resolveTid(key);
    if (target === key) {
      delete titles.aliases[key];
      aliasCount--;
    } else {
      titles.aliases[key] = target;
    }
  }
  aliasCount = trim(titles.aliases, aliasCount, MAX_ALIASES, key => key.startsWith("raw:"));
}

function touchTitles(now) {
  titles.metaUpdatedAt = Math.max(now, titles.metaUpdatedAt + 1);
  titlesWriter();
}

const rank = tid => ({ raw: 0, magnet: 1, cid: 2, tmdb: 3 })[tid.split(":")[0]];

function linkAlias(from, to, now = Date.now()) {
  if (!from || !to || !TID_RE.test(from) || !TID_RE.test(to)) return;
  const left = resolveTid(from);
  const right = resolveTid(to);
  const leftRank = rank(left);
  const rightRank = rank(right);
  if (leftRank === rightRank) return;
  const [alias, target] = leftRank > rightRank ? [right, left] : [left, right];
  // Refuse to extend a malformed chain loaded from disk.
  if (titles.aliases[target] || titles.aliases[alias]) return;
  titles.aliases[alias] = target;
  if (++aliasCount > MAX_ALIASES) trimAliases();
  aliasRevision++;
  if (!titles.items[target] && titles.items[alias]) storeTitle(target, titles.items[alias]);
  touchTitles(now);
  for (const fn of listeners) fn(alias, target);
}

function onAliasLinked(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function normTitle(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  return parseMediaName(value).title.toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function tmdbConflictsWithAi(resolved, ai) {
  if (!resolved?.startsWith("tmdb:") || !ai) return false;
  if (ai.kind === "collection") return true;
  const targetKind = kindOf(resolved);
  const aiKind = ai.kind === "series" ? "tv" : ai.kind === "movie" ? "movie" : null;
  if (aiKind && targetKind && aiKind !== targetKind) return true;
  const item = titles.items[resolved];
  if (aiKind === "movie" && ai.year && item?.year && Math.abs(item.year - Number(ai.year)) > 1) return true;
  const existing = [item?.title, item?.title_ru, item?.origTitle].map(normTitle).filter(Boolean);
  const wanted = [ai.base, ai.original].flatMap(value => {
    if (typeof value !== "string" || !value.trim()) return [];
    const stripped = stripEdition(value).title;
    const fallback = ai.year ? (decimalVersionFallback(stripped) || decimalVersionFallback(value)) : null;
    return [value, stripped, fallback];
  }).map(normTitle).filter(Boolean);
  return existing.length > 0 && wanted.length > 0 && !wanted.some(name => existing.includes(name));
}

function unlinkAlias(key, now) {
  if (!titles.aliases[key]) return false;
  delete titles.aliases[key];
  aliasCount--;
  aliasRevision++;
  touchTitles(now);
  return true;
}

function unlinkMagnet(magnetId, ai = null, now = Date.now()) {
  if (!/^\d{1,20}$/.test(String(magnetId))) return false;
  const key = "magnet:" + magnetId;
  const resolved = resolveTid(key);
  if (ai) {
    const aiCid = ai.kind !== "collection" && (ai.canonical_id || require("./aititle").canonicalIdOf(ai));
    const conflictsCid = resolved.startsWith("cid:") && (!aiCid || resolved !== "cid:" + aiCid);
    if (!conflictsCid && !tmdbConflictsWithAi(resolved, ai)) return false;
  }
  return unlinkAlias(key, now);
}

function unlinkRejectedTitle(magnet, cid, kind, mainFile, now = Date.now()) {
  const key = "magnet:" + magnet.id;
  const canonical = "cid:" + cid;
  const target = resolveTid(key);
  if (!titles.aliases[key] || target !== resolveTid(canonical)) return;
  const names = [mainFile, magnet.name].filter(Boolean).map(name => parseMediaName(name));
  const item = target.startsWith("tmdb:") && titles.items[target];
  const year = names.find(name => name.year)?.year;
  if (item && (!kind || kind === kindOf(target))
    && (kindOf(target) !== "movie" || !year || !item.year || Math.abs(year - item.year) <= 1)) {
    const knownNames = [item.title, item.title_ru, item.origTitle].map(normTitle).filter(Boolean);
    const originalLanguage = item.originalLanguage || (/\p{Script=Cyrillic}/u.test(item.origTitle || "") ? "ru" : null);
    if (names.some(name => name.queries.some(query => knownNames.includes(normTitle(query))
      || (originalLanguage === "ru" && knownNames.includes(normTitle(latinToCyrillic(query))))))) {
      // A verified release can still point through the shared AI CID.
      if (titles.aliases[key] !== target) {
        unlinkAlias(key, now);
        linkAlias(key, target, now);
      }
      return;
    }
  }

  unlinkAlias(key, now);
  // Older versions also linked the release's raw title to the accepted CID.
  // Remove that route back to the rejected film, leaving the shared CID intact.
  for (const name of [magnet.name, mainFile]) {
    const raw = rawTid(name);
    if (raw && resolveTid(raw) === target) unlinkAlias(raw, now);
  }
}

function releaseCanonicalId(magnetId, cid) {
  if (typeof cid !== "string" || !cid.trim()) return null;
  const canonical = cid.trim();
  if (!magnetId) return canonical;
  // Progress and room files can outlive the AI decision that assigned this ID.
  return require("./aititle").isRejectedCid(magnetId, canonical) ? null : canonical;
}

function releaseRawTid(magnetId, raw) {
  if (!magnetId || !raw || !titles.aliases[raw]) return raw;
  const target = resolveTid(raw);
  if (!target.startsWith("tmdb:") && !target.startsWith("cid:")) return raw;
  // A legacy alias may use a copy's torrent name, which is absent from the file cache.
  const retired = require("./aititle").retiredCidsFor(magnetId);
  return retired.some(cid => resolveTid("cid:" + cid) === target) ? null : raw;
}

function identify({ magnetId, cid, name, tmdbId, kind, year, trustedYear, skipRaw = false, rawKey } = {}) {
  const magnet = /^\d{1,20}$/.test(String(magnetId)) ? "magnet:" + magnetId : null;
  const supplied = releaseCanonicalId(magnet ? magnetId : null, cid);
  const canonical = supplied && TID_RE.test("cid:" + supplied) ? "cid:" + supplied : null;
  const raw = skipRaw ? null : releaseRawTid(magnetId, rawKey || rawTid(name));
  const tmdb = (kind === "movie" || kind === "tv") && /^\d{1,16}$/.test(String(tmdbId)) ? `tmdb:${kind}:${tmdbId}` : null;
  const tid = tmdb || canonical || magnet || raw;
  const currentYear = releaseYear(name, year);
  if (trustedYear) {
    let unlinked = false;
    for (const id of [magnet, canonical]) {
      if (!id || !titles.aliases[id]) continue;
      const resolved = resolveTid(id);
      const targetYear = resolved.startsWith("tmdb:movie:") ? titles.items[resolved]?.year : null;
      if (targetYear && Math.abs(targetYear - trustedYear) > 1) {
        delete titles.aliases[id];
        aliasCount--;
        aliasRevision++;
        unlinked = true;
      }
    }
    if (unlinked) touchTitles(Date.now());
  }
  for (const id of [magnet, canonical]) if (id !== tid) linkAlias(id, tid);
  const knownRawTid = resolveTid(raw);
  const knownRaw = titles.items[knownRawTid];
  const knownKind = kindOf(knownRawTid);
  // Raw names predate year-aware poster lookup. Keep old aliases, but don't
  // promote a remake's release (or its votes) to the original film's TMDB ID.
  if (raw && raw !== tid && (!kind || !knownKind || kind === knownKind)
    && (kind === "tv" || !knownRaw?.year || (currentYear && Math.abs(knownRaw.year - currentYear) <= 1))) {
    linkAlias(raw, tid);
    // The magnet and the supplied CID can start out at different CID roots.
    // Once the raw name promotes the preferred root, promote the other one too.
    if (knownRawTid.startsWith("tmdb:") && resolveTid(tid) === knownRawTid) {
      for (const id of [magnet, canonical]) linkAlias(id, knownRawTid);
    }
  }
  snapshot(tid, { name, kind, year });
  return tid;
}

function upsertTitleFromTmdb(query, match, body, ref, context = {}, now = Date.now()) {
  if (!ref) return;
  const revision = aliasRevision;
  const kind = ref.media_type;
  const tid = identify({ ...context, name: query, kind, tmdbId: ref.id, year: body.year });
  if (!tid?.startsWith("tmdb:")) return null;
  const previous = titles.items[tid];
  const localized = body.title_ru || previous?.title_ru;
  const original = body.original || previous?.origTitle || null;
  const title = body.title || previous?.title || match?.title || match?.name || query;
  const year = Number(body.year) || previous?.year || null;
  const originalLanguage = ref.original_language || previous?.originalLanguage || null;
  const namingChanged = previous?.title_ru !== localized || previous?.title !== title
    || previous?.origTitle !== original || previous?.year !== year;
  const languageChanged = Boolean(originalLanguage && originalLanguage !== previous?.originalLanguage);
  const durationKey = kind === "tv" ? "episodeRuntimeMin" : "runtimeMin";
  const runtime = Number(body.runtime) || null;
  const incomingGenres = previous?.[durationKey] && !runtime ? previous.genres : body.genres;
  const genres = incomingGenres?.length ? incomingGenres : previous?.genres || [];
  const genresChanged = genres.length > 0 && String(genres) !== String(previous?.genres);
  const posterPath = body.poster?.split("/").pop() || previous?.posterPath || null;
  const posterChanged = posterPath !== (previous?.posterPath || null);
  const metadataChanged = namingChanged || languageChanged || genresChanged || posterChanged || revision !== aliasRevision;
  const runtimeAdded = runtime && !previous?.[durationKey];
  if (previous?.updatedAt && !namingChanged && !languageChanged && now - previous.updatedAt < 30 * DAY) {
    if (genresChanged || posterChanged || runtimeAdded) {
      if (genresChanged) previous.genres = genres;
      if (posterChanged) previous.posterPath = posterPath;
      if (runtimeAdded) previous[durationKey] = runtime;
      previous.lastSeenAt = Math.max(now, previous.lastSeenAt);
      touchTitles(now);
    } else if (now - previous.lastSeenAt >= DAY) {
      previous.lastSeenAt = now;
      titlesWriter();
    }
    if (metadataChanged) invalidateLibraryMetadata();
    return tid;
  }
  storeTitle(tid, {
    title,
    ...(localized ? { title_ru: localized } : {}),
    origTitle: original,
    ...(originalLanguage ? { originalLanguage } : {}),
    kind,
    year,
    tmdbId: Number(ref.id),
    genres,
    [durationKey]: runtime || previous?.[durationKey] || null,
    posterPath,
    rating: body.rating ?? previous?.rating ?? null,
    firstSeenAt: previous?.firstSeenAt ?? now,
    lastSeenAt: now,
    updatedAt: now
  });
  touchTitles(now);
  if (metadataChanged) invalidateLibraryMetadata();
  return tid;
}

function invalidateLibraryMetadata() {
  // Avoid loading the library service during standalone metadata maintenance.
  const library = require.cache[require.resolve("./library")]?.exports;
  library?.libraryChanged?.({ metadataOnly: true });
}

function kindOf(tid) {
  if (!tid) return null;
  if (/^(?:tmdb:tv:|cid:s:)/.test(tid)) return "tv";
  if (/^(?:tmdb:movie:|cid:m:)/.test(tid)) return "movie";
  return titles.items[tid]?.kind || null;
}

function releaseYear(name, year) {
  return Number(year) || parseMediaName(name).year;
}

function snapshot(tid, { name, kind, year } = {}) {
  if (!tid || typeof name !== "string" || !name.trim()) return;
  const target = resolveTid(tid);
  const old = titles.items[target];
  if (old?.updatedAt) return;
  const basename = name.trim().slice(0, 300);
  const fallback = {
    title: fallbackTitle(old?.title) || fallbackTitle(basename),
    kind: (/^(?:tmdb:|cid:[ms]:)/.test(target) ? kindOf(target) : null) || kind || old?.kind || null,
    year: old?.year || releaseYear(basename, year),
    updatedAt: 0
  };
  if (old?.kind === fallback.kind && old?.year === fallback.year && old?.title === fallback.title) return;
  storeTitle(target, fallback);
  touchTitles(Date.now());
}

module.exports = {
  TID_RE, titles, rawTid, resolveTid, identify, linkAlias, unlinkMagnet, unlinkRejectedTitle, releaseCanonicalId, releaseRawTid, onAliasLinked, upsertTitleFromTmdb, kindOf, releaseYear, snapshot, fallbackTitle,
  aliasVersion: () => aliasRevision
};

if (itemCount > MAX_TITLES || aliasCount > MAX_ALIASES) {
  itemCount = trim(titles.items, itemCount, MAX_TITLES, key => !titles.items[key].updatedAt);
  if (aliasCount > MAX_ALIASES) trimAliases();
  touchTitles(Date.now());
}

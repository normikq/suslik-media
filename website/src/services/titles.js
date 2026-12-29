"use strict";

const path = require("node:path");
const { createHash } = require("node:crypto");
const config = require("../config");
const { makeJsonWriter, readJsonFile, readVersionedJsonFile } = require("../utils/json-writer");
const { posterQueryVariants } = require("../../poster-query");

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

function cleanReleaseTitle(query, keepYear = false) {
  const variant = posterQueryVariants(query)[1] || query;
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

function fallbackTitle(name, keepYear = false) {
  if (typeof name !== "string" || !name.trim()) return null;
  const query = name.trim().slice(0, 300);
  return cleanReleaseTitle(query, keepYear).replace(/(?:\s+dub)+$/i, "") || query;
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

function identify({ magnetId, cid, name, tmdbId, kind, year, trustedYear, skipRaw = false, rawKey } = {}) {
  const magnet = /^\d{1,20}$/.test(String(magnetId)) ? "magnet:" + magnetId : null;
  const canonical = typeof cid === "string" && cid.trim() && TID_RE.test("cid:" + cid) ? "cid:" + cid : null;
  const raw = skipRaw ? null : rawKey || rawTid(name);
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
  const kind = ref.media_type;
  const tid = identify({ ...context, name: query, kind, tmdbId: ref.id, year: body.year });
  if (!tid?.startsWith("tmdb:")) return null;
  const previous = titles.items[tid];
  const durationKey = kind === "tv" ? "episodeRuntimeMin" : "runtimeMin";
  const runtime = Number(body.runtime) || null;
  const genres = previous?.[durationKey] && !runtime ? previous.genres : body.genres || [];
  const enriched = (genres.length && String(genres) !== String(previous?.genres))
    || (runtime && !previous?.[durationKey]);
  if (previous?.updatedAt && now - previous.updatedAt < 30 * DAY) {
    if (enriched) {
      if (genres.length) previous.genres = genres;
      if (runtime && !previous[durationKey]) previous[durationKey] = runtime;
      previous.lastSeenAt = Math.max(now, previous.lastSeenAt);
      touchTitles(now);
    } else if (now - previous.lastSeenAt >= DAY) {
      previous.lastSeenAt = now;
      titlesWriter();
    }
    return tid;
  }
  storeTitle(tid, {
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
  });
  touchTitles(now);
  return tid;
}


function kindOf(tid) {
  if (!tid) return null;
  if (/^(?:tmdb:tv:|cid:s:)/.test(tid)) return "tv";
  if (/^(?:tmdb:movie:|cid:m:)/.test(tid)) return "movie";
  return titles.items[tid]?.kind || null;
}

function releaseYear(name, year) {
  if (Number(year)) return Number(year);
  const maxYear = maxReleaseYear();
  const valid = match => Number(match[1]) <= maxYear;
  const text = String(name || "").trim();
  const bracketed = [...text.matchAll(/[\[(]((?:19|20)\d{2})[\])]/g)].filter(valid).at(-1);
  if (bracketed) return Number(bracketed[1]);
  // A number at the start of the title can be the name itself (2012, 1917),
  // and future numbers (Blade Runner 2049/2099) are part of the title, not release years.
  const candidates = [...text.matchAll(/(?<=[ ._-])((?:19|20)\d{2})(?!\d)/g)].filter(valid);
  return Number(candidates.at(-1)?.[1]) || null;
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
  TID_RE, titles, rawTid, resolveTid, identify, linkAlias, onAliasLinked, upsertTitleFromTmdb, kindOf, releaseYear, snapshot, fallbackTitle,
  aliasVersion: () => aliasRevision
};

if (itemCount > MAX_TITLES || aliasCount > MAX_ALIASES) {
  itemCount = trim(titles.items, itemCount, MAX_TITLES, key => !titles.items[key].updatedAt);
  if (aliasCount > MAX_ALIASES) trimAliases();
  touchTitles(Date.now());
}

"use strict";

const { identify, rawTid, resolveTid, kindOf, releaseYear, aliasVersion, TID_RE, titles, releaseCanonicalId, releaseRawTid } = require("./titles");

const { parseMediaName, stripEdition, decimalVersionFallback, withQueryYear } = require("./title-parser");
const VIDEO = /\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|webm|wmv|mpg|mpeg|flv|vob|m2v)$/i;
const EXTRA = /(?:^|[\/\\._ -])(?:sample|trailers?|bonus|extras?|featurettes?|behind[ ._-]?the[ ._-]?scenes)(?:$|[\/\\._ -])|(?:^|[/\\])(?:доп[^/\\]*|бонус[^/\\]*|допы)(?:[/\\]|$)/iu;
const BLURAY_DIR = /(?:^|[/\\])(?:BDMV|STREAM|VIDEO_TS)(?:[/\\]|$)/i;
const SERIES_HINT = /(?<![\p{L}\p{N}])(?:сезон\p{L}*|season\p{L}*|серии|серия|series|episodes?|эпизод\p{L}*|s\d{1,2}|ova|ona)(?![\p{L}\p{N}])/iu;
const COLLECTION_STRONG = /(?<![\p{L}\p{N}])(?:(?:кино)?(?:трилоги[яи]|дилоги[яи]|тетралоги[яи]|квадр[ио]логи[яи]|пенталоги[яи]|гексалоги[яи]|франшиз[аеы])|киносаг[аеиы]|trilogy|duology|dilogy|tetralogy|quadrilogy|franchise|\d{1,2}\s*[-–—]?\s*(?:в|in)\s*1|все\s+части|все\s+фильмы|\d{1,2}\s+фильм(?:а|ов))(?![\p{L}\p{N}])/iu;
const COLLECTION_WEAK = /(?<![\p{L}\p{N}])(?:коллекци[яи]|сборник|антологи[яи]|саг[аеиы]|boxset|box[- ]set|collection|anthology|saga)(?![\p{L}\p{N}])/iu;
const YEAR_IN_NAME = /(?<!\d)(?:19|20)\d{2}(?!\d)/;
const NUM_NOISE = /(?:2160|1080|720|480|576)[pi]|[xh][ .]?26[45]|\d+(?:[.,]\d+)?\s?(?:fps|kbps|mbps|bit|gb|mb)|(?<!\d)(?:19|20)\d{2}(?!\d)|(?<!\d)[1-9]\.[01](?!\d)/gi;
const NUM = /(?<!\d)\d{1,3}(?!\d)/g;
const MIN_FILM_BYTES = 300 * 1024 * 1024;
const basename = path => path.split(/[/\\]/).at(-1);

function videoFiles(files) {
  return (files || []).filter(file => typeof file.path === "string" && VIDEO.test(file.path) && !EXTRA.test(file.path));
}

function fileYearOf(path) {
  const parts = String(path || "").split(/[/\\]/).filter(Boolean);
  for (let i = parts.length - 1; i >= Math.max(0, parts.length - 2); i--) {
    const match = YEAR_IN_NAME.exec(parts[i]);
    if (match) return match[0];
  }
  return null;
}

function filmsByYear(files) {
  const years = files.map(file => fileYearOf(file.path));
  return years.every(Boolean) && new Set(years).size >= 2;
}

function namedCollection(magnet, files) {
  const name = String(magnet?.name || "");
  return !SERIES_HINT.test(name) && (COLLECTION_STRONG.test(name) || (COLLECTION_WEAK.test(name) && filmsByYear(files)));
}

function numberedEpisodesOf(magnet, videos) {
  if (videos.length < 2 || videos.some(file => BLURAY_DIR.test(file.path))) return false;
  if (namedCollection(magnet, videos)) return false;
  const parsed = videos.map(file => {
    const base = basename(file.path).replace(VIDEO, "").replace(/[._]+/g, " ").replace(NUM_NOISE, " ");
    return { base, nums: [...base.matchAll(NUM)] };
  });
  const slots = Math.min(...parsed.map(entry => entry.nums.length));
  const hasHint = SERIES_HINT.test(String(magnet?.name || ""));
  for (let slot = 0; slot < slots; slot++) {
    const nums = parsed.map(entry => Number(entry.nums[slot][0]));
    if (new Set(nums).size !== nums.length) continue;
    const templates = new Set(parsed.map(entry => {
      const m = entry.nums[slot];
      return entry.base.slice(0, m.index) + "#" + entry.base.slice(m.index + m[0].length);
    }));
    if (templates.size !== 1) continue;
    const sorted = [...nums].sort((a, b) => a - b);
    const consecutive = sorted.every((v, i) => i === 0 || v - sorted[i - 1] === 1);
    const sizes = videos.map(file => Number(file.size || 0));
    const maxSize = Math.max(...sizes);
    const minSize = Math.min(...sizes);
    const similar = maxSize === 0 || (minSize > 0 && maxSize <= minSize * 2);
    if (hasHint || (videos.length >= 5 && consecutive && similar)) return true;
  }
  return false;
}

function featureVideos(videos) {
  if (videos.length < 2 || videos.some(file => BLURAY_DIR.test(file.path))) return [];
  const largest = Math.max(...videos.map(file => Number(file.size || 0)));
  if (largest <= 0) return videos;
  return videos.filter(file => Number(file.size || 0) >= MIN_FILM_BYTES && Number(file.size || 0) >= largest / 4);
}

const EXPLICIT_EPISODE = /(?<![a-z0-9])s\d{1,2}[ ._-]?e\d{1,3}(?![0-9])|(?<![0-9])\d{1,2}x\d{2,3}(?![0-9])|(?:^|[ ._\-\[(])(?:ep?|серия|episode|эпизод)[ ._-]*\d{1,3}(?![0-9])|\s[-–—]\s*\d{1,3}(?=$|[ ._\-\[(])/iu;
const SEASON_DIR_PATH = /(?:^|[/\\])(?:season|сезон|s)[ ._-]*\d{1,2}(?:[/\\]|$)/iu;
const LEADING_NUM_MOVIE_TITLE = /^\d{1,3}(?:[ ._]+[\p{L}]|[ ._]+(?:\(\s*)?(?:19|20)\d{2}(?:\s*\))?(?:$|[ ._\-\[(]))/u;

function looksLikeNumberedMovie(filePath) {
  if (SEASON_DIR_PATH.test(filePath)) return false;
  const base = basename(filePath).replace(VIDEO, "");
  if (EXPLICIT_EPISODE.test(base)) return false;
  if (!YEAR_IN_NAME.test(base)) return false;
  return LEADING_NUM_MOVIE_TITLE.test(base);
}

function episodeOf(path, knownSeries = false) {
  const parsed = parseMediaName(path);
  if (parsed.episode !== null && parsed.season !== null) return { season: parsed.season, episode: parsed.episode };
  if (knownSeries || !looksLikeNumberedMovie(path)) {
    const ep = require("./custom-audio").videoEpisode(path);
    if (ep) return ep;
  }
  if (parsed.episode !== null) return { season: parsed.season, episode: parsed.episode };
  const number = /^(\d{1,3})(?:v\d)?\.[a-z0-9]+$/i.exec(basename(path));
  if (!number) return null;
  const season = /(?:^|[/\\])(?:season|сезон|s)[ ._-]*(\d{1,2})(?:[/\\]|$)/iu.exec(path);
  return { season: season ? Number(season[1]) : null, episode: Number(number[1]) };
}

function releaseEpisode(path, result, linkedKind) {
  const ai = result?.status === "accepted" ? result : null;
  const episode = episodeOf(path, ai?.kind === "series" || linkedKind === "tv");
  return episode && { ...episode, season: episode.season ?? ai?.season ?? null };
}

function linkedReleaseKind(magnetId, cid) {
  const release = magnetId ? resolveTid("magnet:" + magnetId) : null;
  const canonical = cid ? resolveTid("cid:" + cid) : null;
  if (release && !release.startsWith("magnet:")) return kindOf(release) || kindOf(canonical);
  return kindOf(canonical) || kindOf(release);
}

function roomFileEpisode(key, cid, tid) {
  const split = key.indexOf("|");
  const magnetId = split >= 0 ? key.slice(0, split) : "";
  const magnet = magnetId ? require("./library").watchMagnet(magnetId) : null;
  const result = magnetId ? require("./aititle").resultFor(magnetId, { link: false }) : null;
  const ai = result?.status === "accepted" ? result : null;
  if (collectionOf(magnet, ai)) return null;
  const kind = kindOf(resolveTid(tid)) || linkedReleaseKind(magnetId, releaseCanonicalId(magnetId, cid));
  return releaseEpisode(key.slice(split + 1), result, kind);
}

function collectionVideos(magnet, ai) {
  const videos = videoFiles(magnet?.files);
  if (ai?.status === "accepted" && ai.kind) return ai.kind === "collection" ? videos : [];
  if (videos.length < 2 || videos.some(file => BLURAY_DIR.test(file.path))) return [];
  const parsed = parseMediaName(magnet?.name);
  if (parsed.season !== null || parsed.episode !== null) return [];
  if (numberedEpisodesOf(magnet, videos)) return [];
  const films = featureVideos(videos);
  if (films.length < 2) return [];
  if (namedCollection(magnet, films)) return films;
  if (!SERIES_HINT.test(String(magnet?.name || "")) && filmsByYear(films)) return films;
  return films.every(file => !episodeOf(file.path))
    && new Set(films.map(file => rawTid(basename(file.path), true))).size > 1 ? films : [];
}

function collectionOf(magnet, ai) {
  if (ai?.status === "accepted" && ai.kind) return ai.kind === "collection";
  return collectionVideos(magnet, ai).length >= 2;
}

function collectionPartTitle(name, fullPath = name) {
  const { title, year, queries } = parseMediaName(fullPath, { collectionPart: true });
  const keyName = withQueryYear(title, year);
  return { name, title, year, queries, keyName, rawKey: rawTid(keyName, true) };
}

function collectionPart(path) {
  return collectionPartTitle(basename(path), path);
}

function legacyCollectionPartIds(part) {
  // The earlier year-aware key dropped everything after the year, including subtitles.
  const dated = part.year && [...part.name.normalize("NFKC").matchAll(/(?<![\p{L}\p{N}])(?:19|20)\d{2}(?![\p{L}\p{N}])/gu)]
    .findLast(match => Number(match[0]) === part.year);
  const clipped = dated && part.name.normalize("NFKC").slice(0, dated.index + dated[0].length);
  return [rawTid(part.name), rawTid(part.name, true), clipped && rawTid(clipped, true)].filter(Boolean);
}

function legacyCollectionHistory(fileKey, tid) {
  const split = fileKey?.indexOf("|") ?? -1;
  if (typeof tid !== "string" || !tid.startsWith("raw:") || split < 1
    || !/^\d{1,20}$/.test(fileKey.slice(0, split)) || !fileKey.slice(split + 1)) return null;
  const part = collectionPart(fileKey.slice(split + 1));
  if (!part.rawKey || tid === part.rawKey || !legacyCollectionPartIds(part).includes(tid)) return null;
  return { tid: resolveTid(collectionPartKey(fileKey.slice(0, split), part.rawKey)), title: part.title, year: part.year };
}

function scopedCollectionPartKey(magnetId, rawKey) {
  return magnetId && rawKey ? rawTid("collection " + magnetId + " " + rawKey, true) : rawKey;
}

function collectionPartKey(magnetId, rawKey) {
  const scoped = scopedCollectionPartKey(magnetId, rawKey);
  return titles.aliases[scoped] ? scoped : rawKey;
}

function identifyCollectionPart(path, magnetId) {
  const { title, year, rawKey } = collectionPart(path);
  return identify({ name: title, year, rawKey: collectionPartKey(magnetId, rawKey), kind: "movie" });
}

function releaseKind(magnet, ai) {
  if (ai?.status === "accepted" && ai.kind) return ai.kind === "series" ? "tv" : "movie";
  const parsed = parseMediaName(magnet.name);
  if (parsed.season !== null || parsed.episode !== null) return "tv";
  const files = videoFiles(magnet.files);
  if (files.length === 1) {
    const file = parseMediaName(files[0].path);
    const episode = episodeOf(files[0].path);
    return file.season !== null || file.episode !== null || episode?.season != null ? "tv" : "movie";
  }
  if (numberedEpisodesOf(magnet, files)) return "tv";
  return files.length ? files.some(file => episodeOf(file.path)) ? "tv" : "movie" : null;
}

function watchIdentity(fileKey, cid) {
  const split = fileKey.indexOf("|");
  const magnetId = fileKey.slice(0, split);
  const path = fileKey.slice(split + 1);
  const { watchMagnet } = require("./library");
  const magnet = watchMagnet(magnetId);
  const result = require("./aititle").resultFor(magnetId);
  const ai = result?.status === "accepted" ? result : null;
  const collection = collectionOf(magnet, ai);
  const releaseCid = releaseCanonicalId(magnetId, cid) || ai?.canonical_id;
  const linkedKind = linkedReleaseKind(magnetId, releaseCid);
  const episode = releaseEpisode(path, ai, linkedKind);
  const kind = collection || ai?.kind === "movie" ? "movie"
    : ai?.kind === "series" || episode ? "tv" : linkedKind || "movie";
  const file = basename(path);
  const episodeName = episode ? file.replace(/[ ._-]+(?:S[0-9]+E[0-9]+|[0-9]+x[0-9]+|E[0-9]+)[ ._-].*$/i, "") : file;
  const name = collection ? file : magnet?.name || episodeName;
  const tid = collection
    ? identifyCollectionPart(path, magnetId)
    : identify({ magnetId, cid: releaseCid, name, kind, skipRaw: Boolean(ai) });
  const finalKind = kindOf(resolveTid(tid)) || kind || "movie";
  const isMovie = collection || finalKind === "movie";
  return {
    tid,
    collection,
    kind: finalKind,
    s: isMovie ? null : episode?.season ?? ai?.season ?? null,
    e: isMovie ? null : episode?.episode ?? null
  };
}

function identifyRoomFile(file) {
  if (!file) return null;
  const key = typeof file.key === "string" ? file.key : "";
  const split = key.indexOf("|");
  const keyMagnet = split > 0 && /^\d{1,20}$/.test(key.slice(0, split)) ? key.slice(0, split) : null;
  const magnetId = file.ad_id != null && /^\d{1,20}$/.test(String(file.ad_id)) ? String(file.ad_id) : keyMagnet;
  const magnet = magnetId ? require("./library").watchMagnet(magnetId) : null;
  const result = magnetId ? require("./aititle").resultFor(magnetId) : null;
  const ai = result?.status === "accepted" ? result : null;
  if (collectionOf(magnet, ai)) {
    const filePath = split >= 0 ? key.slice(split + 1) : file.name || "";
    return identifyCollectionPart(filePath, magnetId);
  }
  const releaseCid = releaseCanonicalId(magnetId, file.canonical_id) || ai?.canonical_id;
  const path = split >= 0 ? key.slice(split + 1) : "";
  const linkedKind = linkedReleaseKind(magnetId, releaseCid);
  const episode = path ? releaseEpisode(path, ai, linkedKind) : null;
  const kind = ai?.kind === "movie" ? "movie"
    : ai?.kind === "series" || episode ? "tv" : linkedKind;
  return identify({ magnetId, cid: releaseCid, name: file.name || (path ? basename(path) : null), kind, skipRaw: Boolean(ai) });
}

function isCollectionRoomFile(file) {
  if (!file) return false;
  const magnetId = file.ad_id || file.key?.split("|")[0];
  const magnet = magnetId ? require("./library").watchMagnet(magnetId) : null;
  const result = magnetId ? require("./aititle").resultFor(magnetId, { link: false }) : null;
  const ai = result?.status === "accepted" ? result : null;
  return collectionOf(magnet, ai);
}

function collectionPartTid(magnetId, filePath) {
  const part = collectionPart(filePath || "");
  return resolveTid(collectionPartKey(magnetId, part.rawKey));
}

function roomFileTid(file, { useName = true } = {}) {
  if (!file) return null;
  const magnetId = file.ad_id || file.key?.split("|")[0];
  const magnet = require("./library").watchMagnet(magnetId);
  const result = require("./aititle").resultFor(magnetId);
  const ai = result?.status === "accepted" ? result : null;
  if (collectionOf(magnet, ai)) {
    const separator = file.key?.indexOf("|") ?? -1;
    const partPath = separator >= 0 ? file.key.slice(separator + 1) : file.name || "";
    const partTid = collectionPartTid(magnetId, partPath);
    if (partTid && /^(?:tmdb:(?:movie|tv):[0-9]{1,16}|cid:)/.test(partTid)) return partTid;
    const partCanonical = file.canonical_id && file.canonical_id !== ai?.canonical_id
      ? releaseCanonicalId(null, file.canonical_id)
      : null;
    if (partCanonical && /^tmdb:movie:[0-9]{1,16}$/.test(partCanonical)) return resolveTid(partCanonical);
    return partTid;
  }
  const suppliedRaw = releaseCanonicalId(magnetId, file.canonical_id) || ai?.canonical_id || "";
  const supplied = /^tmdb:(?:movie|tv):[0-9]{1,16}$/.test(suppliedRaw) ? suppliedRaw : "cid:" + suppliedRaw;
  const cid = TID_RE.test(supplied) ? resolveTid(supplied) : null;
  const release = /^\d{1,20}$/.test(String(magnetId)) ? resolveTid("magnet:" + magnetId) : null;
  const name = useName ? resolveTid(releaseRawTid(magnetId, rawTid(file.name))) : null;
  return [release, cid, name].find(tid => tid?.startsWith("tmdb:")) || cid || release || name;
}

function posterIdentity(query, opts) {
  const { watchMagnet } = require("./library");
  const magnet = watchMagnet(opts.magnetId);
  if (!magnet) return { skipRaw: true };
  const result = require("./aititle").resultFor(magnet.id, { link: false });
  const ai = result?.status === "accepted" ? result : null;
  const files = videoFiles(magnet?.files);
  const precise = rawTid(query, true);
  if (!precise) return { skipRaw: true };
  if (!collectionOf(magnet, ai)) {
    const primary = files.reduce((best, file) => !best || Number(file.size || 0) > Number(best.size || 0) ? file : best, null);
    const releaseTid = resolveTid("magnet:" + magnet.id);
    const known = releaseTid?.startsWith("tmdb:") ? titles.items[releaseTid] : null;
    const names = [primary && basename(primary.path), magnet.name, ai?.base, ai?.original,
      known?.title_ru, known?.title, known?.origTitle].filter(Boolean);
    const expectedYear = releaseYear(null, ai?.year) || known?.year || names.map(name => releaseYear(name)).find(Boolean);
    const queryYear = releaseYear(query);
    const keys = name => {
      const stripped = stripEdition(name).title;
      const variants = [name, stripped];
      if (expectedYear) {
        const fb = decimalVersionFallback(stripped) || decimalVersionFallback(name);
        if (fb) variants.push(fb);
      }
      return [...new Set(variants.filter(Boolean).flatMap(title => parseMediaName(title).queries.map(q => rawTid(q, true))).filter(Boolean))];
    };
    const titleKeys = new Set(names.flatMap(keys).filter(Boolean));
    const queryMatches = keys(query).some(key => titleKeys.has(key));
    if ((!queryMatches && !names.some(name => rawTid(name, true) === precise))
      || (queryYear && (!expectedYear || Math.abs(expectedYear - queryYear) > 1))) return { skipRaw: true };
    const expectedKind = releaseKind(magnet, ai);
    const releaseNames = expectedKind === "tv"
      ? [magnet.name, primary && basename(primary.path)].filter(Boolean)
      : [];
    return {
      magnetId: magnet.id, cid: ai?.canonical_id, expectedYear, expectedKind, releaseNames,
      titleKeys, accepted: ai, releaseName: magnet.name, skipRaw: true
    };
  }
  const { year: queryYear, queries, rawKey } = collectionPartTitle(query);
  const queryKeys = new Set(queries.map(name => rawTid(name, true)));
  const entries = files.map(file => ({ file, part: collectionPart(file.path) }));
  const matches = entries.filter(({ part }) => part.queries.some(name => queryKeys.has(rawTid(name, true))));
  const exact = matches.find(({ part }) => part.rawKey === rawKey);
  const sameYear = queryYear && matches.filter(({ part }) => part.year === queryYear);
  const nearYear = queryYear && matches.filter(({ part }) => part.year && Math.abs(part.year - queryYear) <= 1);
  const byFile = entries.find(({ file }) => file.path === query || file.name === query || basename(file.path) === query);
  const matched = exact || (sameYear?.length === 1 ? sameYear[0] : null)
    || (nearYear?.length === 1 ? nearYear[0] : null)
    || (!queryYear && matches.length === 1 ? matches[0] : null)
    || byFile;
  if (!matched) return { skipRaw: true, releaseName: magnet.name, collection: true };
  const { file, part } = matched;
  const partTitleKeys = new Set(part.queries.flatMap(name => {
    const stripped = stripEdition(name).title;
    const variants = [name, stripped];
    if (part.year) {
      const fb = decimalVersionFallback(stripped) || decimalVersionFallback(name);
      if (fb) variants.push(fb);
    }
    return variants.filter(Boolean).flatMap(title => parseMediaName(title).queries.map(q => rawTid(q, true)));
  }).filter(Boolean));
  return { fileName: part.keyName, filePath: file.path, releaseName: magnet.name, rawKey: part.rawKey, expectedYear: part.year, expectedKind: "movie", titleKeys: partTitleKeys, collection: true, collectionMagnetId: magnet.id };
}

let locationCache;

async function libraryLocations() {
  let data;
  try {
    ({ data } = await require("./library").getCachedLibrary());
  } catch {
    // Metadata remains available while AllDebrid is offline.
  }
  const revision = aliasVersion();
  if (locationCache && locationCache.data === data && locationCache.revision === revision) return locationCache.locate;
  const byTid = new Map();
  const byId = new Map();
  function add(tid, location, paths, ai) {
    if (!tid) return;
    tid = resolveTid(tid);
    if (!byTid.has(tid)) byTid.set(tid, []);
    byTid.get(tid).push({ location, paths, ai });
  }
  for (const magnet of data?.magnets || []) {
    if (Number(magnet.statusCode) !== 4) continue;
    const videos = videoFiles(magnet.files);
    const ai = require("./aititle").resultFor(magnet.id);
    const location = { inLibrary: true, magnetId: magnet.id, targetPath: videos[0]?.path || null };
    const paths = new Set(videos.map(file => file.path));
    byId.set(String(magnet.id), { location, paths });
    add(magnet.tid || "magnet:" + magnet.id, location, paths, ai);
    if (collectionOf(magnet, ai)) {
      for (const { path } of videos) {
        add(collectionPartKey(magnet.id, collectionPart(path).rawKey), { ...location, targetPath: path }, new Set([path]));
      }
    }
  }
  const locate = (tid, fileKey, season, episode) => {
    const split = fileKey?.indexOf("|") ?? -1;
    const exact = split >= 0 ? byId.get(fileKey.slice(0, split)) : null;
    const path = split >= 0 ? fileKey.slice(split + 1) : null;
    if (exact?.paths.has(path)) return { ...exact.location, targetPath: path };
    const resolved = resolveTid(tid);
    // Older history entries can still carry the title key that discarded the year.
    const part = path && collectionPart(path);
    const datedPart = part && legacyCollectionPartIds(part).some(id => resolveTid(id) === resolved)
      ? byTid.get(resolveTid(collectionPartKey(fileKey.slice(0, split), part.rawKey))) : null;
    const matches = datedPart || byTid.get(resolved) || (path === "" && exact ? [exact] : []);
    if (!matches.length) return { inLibrary: false, magnetId: null, targetPath: null };
    const previous = path ? roomFileEpisode(fileKey, null, resolved) : null;
    const e = episode ?? previous?.episode;
    const s = season ?? previous?.season ?? 1;
    const kind = kindOf(resolved);
    if (e != null) for (const match of matches) {
      for (const candidate of match.paths) {
        const parsed = releaseEpisode(candidate, match.ai, kind);
        if (parsed?.episode === e && (parsed.season ?? 1) === s)
          return { ...match.location, targetPath: candidate };
      }
    }
    return matches[0].location;
  };
  if (data) locationCache = { data, revision: aliasVersion(), locate };
  return locate;
}

module.exports = { scopedCollectionPartKey, videoFiles, collectionVideos, episodeOf, collectionOf, releaseKind, watchIdentity, legacyCollectionHistory, posterIdentity, libraryLocations, identifyRoomFile, isCollectionRoomFile, collectionPartTid, roomFileTid, roomFileEpisode };

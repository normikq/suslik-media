"use strict";

const { identify, rawTid, resolveTid, kindOf, releaseYear, aliasVersion, TID_RE, titles, releaseCanonicalId, releaseRawTid } = require("./titles");

const { parseMediaName } = require("./title-parser");
const VIDEO = /\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|webm|wmv|mpg|mpeg|flv|vob|m2v)$/i;
const EXTRA = /(?:^|[\/\\._ -])(?:sample|trailers?|bonus|extras?|featurettes?|behind[ ._-]?the[ ._-]?scenes)(?:$|[\/\\._ -])|(?:^|[/\\])(?:доп[^/\\]*|бонус[^/\\]*|допы)(?:[/\\]|$)/iu;
const BLURAY_DIR = /(?:^|[/\\])(?:BDMV|STREAM|VIDEO_TS)(?:[/\\]|$)/i;
const SERIES_HINT = /(?<![\p{L}\p{N}])(?:сезон\p{L}*|season\p{L}*|серии|серия|series|episodes?|эпизод\p{L}*|s\d{1,2}|ova|ona)(?![\p{L}\p{N}])/iu;
const COLLECTION_STRONG = /(?<![\p{L}\p{N}])(?:трилоги[яи]|дилоги[яи]|тетралоги[яи]|квадр[ио]логи[яи]|пенталоги[яи]|гексалоги[яи]|франшиз[аеы]|киносаг[аеиы]|trilogy|duology|dilogy|tetralogy|quadrilogy|franchise|\d{1,2}\s*[-–—]?\s*(?:в|in)\s*1|все\s+части|все\s+фильмы|\d{1,2}\s+фильм(?:а|ов))(?![\p{L}\p{N}])/iu;
const COLLECTION_WEAK = /(?<![\p{L}\p{N}])(?:коллекци[яи]|сборник|антологи[яи]|саг[аеиы]|boxset|box[- ]set|collection|anthology|saga)(?![\p{L}\p{N}])/iu;
const YEAR_IN_NAME = /(?<!\d)(?:19|20)\d{2}(?!\d)/;
const NUM_NOISE = /(?:2160|1080|720|480|576)[pi]|[xh][ .]?26[45]|\d+(?:[.,]\d+)?\s?(?:fps|kbps|mbps|bit|gb|mb)|(?<!\d)(?:19|20)\d{2}(?!\d)|(?<!\d)[1-9]\.[01](?!\d)/gi;
const NUM = /(?<!\d)\d{1,3}(?!\d)/g;
const MIN_FILM_BYTES = 300 * 1024 * 1024;
const basename = path => path.split(/[/\\]/).at(-1);

function videoFiles(files) {
  return (files || []).filter(file => typeof file.path === "string" && VIDEO.test(file.path) && !EXTRA.test(file.path));
}

function filmsByYear(files) {
  const years = files.map(file => YEAR_IN_NAME.exec(basename(file.path))?.[0] || null);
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

function episodeOf(path) {
  const parsed = parseMediaName(path);
  if (parsed.episode !== null && parsed.season !== null) return { season: parsed.season, episode: parsed.episode };
  const ep = require("./custom-audio").videoEpisode(path);
  if (ep) return ep;
  if (parsed.episode !== null) return { season: parsed.season, episode: parsed.episode };
  const number = /^(\d{1,3})(?:v\d)?\.[a-z0-9]+$/i.exec(basename(path));
  if (!number) return null;
  const season = /(?:^|[/\\])(?:season|сезон|s)[ ._-]*(\d{1,2})(?:[/\\]|$)/iu.exec(path);
  return { season: season ? Number(season[1]) : null, episode: Number(number[1]) };
}

function releaseEpisode(path, ai) {
  const episode = episodeOf(path);
  return episode && { ...episode, season: episode.season ?? (ai?.status === "accepted" ? ai.season : null) ?? null };
}

function roomFileEpisode(key) {
  const split = key.indexOf("|");
  const result = require("./aititle").resultFor(key.slice(0, split), { link: false });
  return releaseEpisode(key.slice(split + 1), result);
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
  return films.every(file => !episodeOf(file.path))
    && new Set(films.map(file => rawTid(basename(file.path), true))).size > 1 ? films : [];
}

function collectionOf(magnet, ai) {
  if (ai?.status === "accepted" && ai.kind) return ai.kind === "collection";
  return collectionVideos(magnet, ai).length >= 2;
}

function collectionPart(path) {
  const name = basename(path);
  const normalized = name.normalize("NFKC");
  const { year } = parseMediaName(normalized, { collectionPart: true });
  const date = year && [...normalized.matchAll(/(?<![\p{L}\p{N}])(?:19|20)\d{2}(?![\p{L}\p{N}])/gu)]
    .findLast(match => Number(match[0]) === year);
  // Keep the release year, while ignoring everything after it in a release filename.
  const keyName = date ? normalized.slice(0, date.index + date[0].length) : normalized;
  return { name, year, keyName, rawKey: rawTid(keyName, true) };
}

function legacyCollectionHistoryTid(fileKey, tid) {
  const split = fileKey?.indexOf("|") ?? -1;
  if (typeof tid !== "string" || !tid.startsWith("raw:") || split < 1
    || !/^\d{1,20}$/.test(fileKey.slice(0, split)) || !fileKey.slice(split + 1)) return null;
  const part = collectionPart(fileKey.slice(split + 1));
  // Older watch progress only used these raw keys for collection files, so the
  // saved file key is enough even if its torrent has since been replaced.
  if (!part.rawKey || tid === part.rawKey || (tid !== rawTid(part.name) && tid !== rawTid(part.name, true))) return null;
  return resolveTid(part.rawKey);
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
  const episode = releaseEpisode(path, ai);
  const collection = collectionOf(magnet, ai);
  const releaseCid = releaseCanonicalId(magnetId, cid) || ai?.canonical_id;
  const kind = collection || ai?.kind === "movie" ? "movie"
    : ai?.kind === "series" || episode ? "tv" : kindOf(resolveTid("magnet:" + magnetId)) || "movie";
  const file = basename(path);
  const episodeName = episode ? file.replace(/[ ._-]+(?:S[0-9]+E[0-9]+|[0-9]+x[0-9]+|E[0-9]+)[ ._-].*$/i, "") : file;
  const name = collection ? file : magnet?.name || episodeName;
  const tid = collection
    ? identify({ ...collectionPart(path), kind: "movie" })
    : identify({ magnetId, cid: releaseCid, name, kind, skipRaw: Boolean(ai) });
  return { tid, collection, kind: kindOf(resolveTid(tid)) || kind || "movie", s: collection ? null : episode?.season ?? ai?.season ?? null, e: collection ? null : episode?.episode ?? null };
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
    return identify({ ...collectionPart(filePath), kind: "movie" });
  }
  const releaseCid = releaseCanonicalId(magnetId, file.canonical_id) || ai?.canonical_id;
  const path = split >= 0 ? key.slice(split + 1) : "";
  const episode = path ? releaseEpisode(path, ai) : null;
  const kind = ai?.kind === "movie" ? "movie"
    : ai?.kind === "series" || episode ? "tv" : (magnetId ? kindOf(resolveTid("magnet:" + magnetId)) : null);
  return identify({ magnetId, cid: releaseCid, name: file.name || (path ? basename(path) : null), kind, skipRaw: Boolean(ai) });
}

function roomFileTid(file) {
  if (!file) return null;
  const magnetId = file.ad_id || file.key?.split("|")[0];
  const magnet = require("./library").watchMagnet(magnetId);
  const result = require("./aititle").resultFor(magnetId);
  const ai = result?.status === "accepted" ? result : null;
  if (collectionOf(magnet, ai)) {
    const separator = file.key?.indexOf("|") ?? -1;
    return resolveTid(collectionPart(separator >= 0 ? file.key.slice(separator + 1) : file.name || "").rawKey);
  }
  const supplied = "cid:" + (releaseCanonicalId(magnetId, file.canonical_id) || ai?.canonical_id || "");
  const cid = TID_RE.test(supplied) ? resolveTid(supplied) : null;
  const release = /^\d{1,20}$/.test(String(magnetId)) ? resolveTid("magnet:" + magnetId) : null;
  const name = resolveTid(releaseRawTid(magnetId, rawTid(file.name)));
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
    const keys = name => parseMediaName(name).queries.map(title => rawTid(title, true));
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
  const { year: queryYear, queries } = parseMediaName(query, { collectionPart: true });
  const queryKeys = new Set([rawTid(query), ...queries.map(name => rawTid(name))].filter(Boolean));
  const matches = files.filter(file => {
    const base = basename(file.path);
    if (queryKeys.has(rawTid(base))) return true;
    return parseMediaName(file.path, { collectionPart: true }).queries.some(name => queryKeys.has(rawTid(name)));
  });
  const exact = matches.find(file => rawTid(basename(file.path), true) === precise);
  const sameYear = queryYear && matches.filter(file => collectionPart(file.path).year === queryYear);
  const nearYear = queryYear && matches.filter(file => {
    const fileYear = collectionPart(file.path).year;
    return fileYear && Math.abs(fileYear - queryYear) <= 1;
  });
  const file = exact || (sameYear?.length === 1 ? sameYear[0] : null)
    || (nearYear?.length === 1 ? nearYear[0] : null)
    || (!queryYear && matches.length === 1 ? matches[0] : null);
  if (!file) return { skipRaw: true };
  const part = collectionPart(file.path);
  return { fileName: part.keyName, rawKey: part.rawKey, expectedYear: part.year, expectedKind: "movie" };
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
        add(collectionPart(path).rawKey, { ...location, targetPath: path }, new Set([path]));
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
    const legacyPart = path && (resolved === resolveTid(rawTid(basename(path)))
      || resolved === resolveTid(rawTid(basename(path), true)));
    const datedPart = legacyPart ? byTid.get(resolveTid(collectionPart(path).rawKey)) : null;
    const matches = datedPart || byTid.get(resolved) || (path === "" && exact ? [exact] : []);
    if (!matches.length) return { inLibrary: false, magnetId: null, targetPath: null };
    const previous = path ? roomFileEpisode(fileKey) : null;
    const e = episode ?? previous?.episode;
    const s = season ?? previous?.season ?? 1;
    if (e != null) for (const match of matches) {
      for (const candidate of match.paths) {
        const parsed = releaseEpisode(candidate, match.ai);
        if (parsed?.episode === e && (parsed.season ?? 1) === s)
          return { ...match.location, targetPath: candidate };
      }
    }
    return matches[0].location;
  };
  if (data) locationCache = { data, revision: aliasVersion(), locate };
  return locate;
}

module.exports = { videoFiles, collectionVideos, episodeOf, collectionOf, releaseKind, watchIdentity, legacyCollectionHistoryTid, posterIdentity, libraryLocations, identifyRoomFile, roomFileTid, roomFileEpisode };

"use strict";

const VIDEO_EXT = /\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|webm|wmv|mpg|mpeg|flv|vob|m2v|iso)$/i;
const TECH = /(?<![\p{L}\p{N}])(?:\d{3,5}\s*[x×]\s*\d{3,5}|\d{3,4}[pi]|[248]k|(?:\d{1,3}[.,]\d{1,3}|\d+)\s*(?:[km]bps|fps)|web[ ._-]?(?:dl(?:rip)?|rip)|blu[ ._-]?ray|uhd|dvd(?:rip)?|hd(?:tv|rip)|bd(?:rip|remux)|remux|[hx][ ._-]?26[45]|hevc|avc|av1|xvid|hdr(?:10\+?)?|dovi|dv|dolby[ ._-]+vision|dts(?:[ ._-]?hd)?|truehd|atmos|ddp?(?:[ ._-]?[257](?:\.1|[ ._-]1)?)?|aac|ac3|flac|\d+[ ._-]?bit|dub|mvo|dvo|lvo|avo|lostfilm|hdrezka|subs?|repack|amzn|nf|dsnp|hmax|yts|rarbg)(?![\p{L}\p{N}])/iu;
const POST_YEAR_SCENE = /(?<=(?:19|20)\d{2}[\s._\])-]+)(?:proper|repack|limited|internal)(?![\p{L}\p{N}]).*$/iu;
const COLLECTION = /(?<!\p{L})(?:collection|trilogy|quadrilogy|anthology|дилогия|трилогия|тетралогия|пенталогия|антология|коллекция|сборник)(?!\p{L})/iu;
const EDITIONS = [
  ["directors_cut", /director(?:['’]?s)?[ ._-]+cut|режисс[её]рская[ ._-]+версия/iu],
  ["extended", /extended(?:[ ._-]+(?:cut|edition))?|расширенная[ ._-]+версия/iu],
  ["theatrical", /theatrical(?:[ ._-]+(?:cut|edition))?|театральная[ ._-]+версия/iu],
  ["unrated", /unrated/iu],
  ["remastered", /remaster(?:ed)?/iu]
].map(([key, token]) => [key, new RegExp(`(?<![\\p{L}\\p{N}])(?:${token.source})(?![\\p{L}\\p{N}])`, "giu")]);

function parseEdition(name) {
  const text = String(name || "").normalize("NFKC");
  return EDITIONS.find(([, pattern]) => text.search(pattern) >= 0)?.[0] || "default";
}

function mediaBasename(raw) {
  // A spaced slash separates translated titles. Other slashes separate path components.
  const pair = raw.split("/");
  if (pair.length === 2 && !VIDEO_EXT.test(raw)
    && pair.some(part => /\p{Script=Cyrillic}/u.test(part))
    && pair.some(part => /^\s*[\p{Script=Latin}]/u.test(part))) return raw;
  return raw.split(/\\|(?<!\s)\/|\/(?!\s)/).at(-1).trim();
}

function cleanTitle(text) {
  return text.replace(/[._]+/g, " ")
    .replace(/[\[\](){}]/g, " ").replace(/^[\s:;,|/–—-]+|[\s:;,|/–—-]+$/g, "")
    .replace(/\s+/g, " ").trim();
}

function bilingualTitles(title) {
  const cyrillic = /\p{Script=Cyrillic}/u;
  const latin = /\p{Script=Latin}/u;
  const halves = title.split(/\s*\/\s*/).filter(Boolean);
  if (halves.length > 1) {
    const ruTitle = halves.find(part => cyrillic.test(part));
    const enTitle = halves.find(part => latin.test(part) && !cyrillic.test(part));
    if (ruTitle && (enTitle || halves.some(part => /^[\d -]+$/.test(part)))) {
      return { title: ruTitle, ruTitle, enTitle: enTitle || null, alternatives: halves };
    }
  }
  // Require two Latin words and a clean script transition. A colon or dash can
  // introduce an untranslated subtitle, and a single Latin token can be a sequel.
  const mixed = /^([^\p{Script=Latin}]*\p{Script=Cyrillic}(?:\s+\d+)?)\s+((?:\p{Script=Latin}[^\s]*\s+)+\p{Script=Latin}[^\p{Script=Cyrillic}]*)$/u.exec(title);
  if (mixed && !cyrillic.test(mixed[2])) {
    let [, ruTitle, enTitle] = mixed;
    const sequel = /^([IVXLCDM]+) (.+ \1)$/u.exec(enTitle);
    if (sequel) {
      ruTitle += " " + sequel[1];
      enTitle = sequel[2];
    }
    return { title: ruTitle, ruTitle, enTitle, alternatives: [title] };
  }
  return { title, ruTitle: cyrillic.test(title) ? title : null, enTitle: !cyrillic.test(title) && latin.test(title) ? title : null };
}

function parseMediaName(raw, { collectionPart = false, currentYear = new Date().getUTCFullYear() } = {}) {
  const input = String(raw || "").normalize("NFKC").replace(/([km])bit\/s\b/gi, "$1bps").trim();
  let name = mediaBasename(input).replace(VIDEO_EXT, "");
  name = name.replace(/^(?:\[[^\]]+\][ ._-]*)+/, "")
    .replace(/^[\w.]+-raws?\b[\s-]*/i, "");
  const prefix = collectionPart
    ? /^(?:(?<label>фильм|film|part|часть)[ ._-]+)?(?<number>\d{1,2})(?<separator>\s*[._–—-]\s*|\s+)(?=[\p{L}\p{N}])/iu.exec(name)
    : null;
  // A separator without an explicit label can also belong to a numeric film title.
  const part = prefix?.groups;
  const spacedDash = part && /(?:\s+[–—-]\s*|\s*[–—-]\s+)/.test(part.separator);
  const numbered = part && (part.label || spacedDash || /^0\d$/.test(part.number)
    || /[._]\s+$/.test(part.separator));
  const partNumber = numbered && !/^\d{1,2}[ ._-]+(?:19|20)\d{2}$/.test(name) ? Number(part.number) : null;
  if (partNumber !== null) name = name.slice(prefix[0].length).replace(/^\d{1,2}\s*[._–—-]\s*(?=\p{L})/u, "");

  const edition = parseEdition(name);
  const collectionHint = COLLECTION.test(name.replace(/\[[^\]]*\]/g, " "));
  // RuTracker topic titles put credits before the release metadata block.
  const metadata = /\s*\[\s*((?:19|20)\d{2})(?=[,;–—-])[^\]]*\]/u.exec(name);
  const metadataYear = Number(metadata?.[1]) || null;
  if (metadata) {
    name = name.slice(0, metadata.index).trimEnd();
    // Discard the final credits group, including nested parentheses in names.
    if (name.endsWith(")")) {
      let depth = 1;
      let start = name.length - 1;
      while (start > 0 && depth) {
        const char = name[--start];
        if (char === ")") depth++;
        if (char === "(") depth--;
      }
      if (!depth && start > 0 && !/^\(\d+\)$/.test(name.slice(start))) name = name.slice(0, start);
    }
  }
  name = name.split(/\s+\/\s+/).map(segment => {
    const tech = segment.search(TECH);
    const trimmed = tech > 0 && /[\p{L}\p{N}]/u.test(segment.slice(0, tech)) ? segment.slice(0, tech).replace(/(?<![\p{L}\p{N}])\d+\s*[xх]\s*$/iu, "") : segment;
    return trimmed.replace(POST_YEAR_SCENE, "").trimEnd();
  }).join(" / ");
  // Episode markers are read before removing them from the display name.
  const se = /(?<![\p{L}\p{N}])[sс](\d{1,2})[ ._-]*e(\d{1,3})(?!\d)|(?<![\p{L}\p{N}])(\d{1,2})x(\d{2,3})(?![\p{L}\p{N}])/iu.exec(name);
  const seasonMark = /(?<![\p{L}\p{N}])(?:[sс]|seasons?|сезон)[ ._:-]*(\d{1,2})(?![\p{L}\p{N}])(?:[ .]*[-–][ .]*[sс]?\d{1,2})?|(?<!\d)(\d{1,2})(?:\s*[-–]\s*\d{1,2})?[ ._-]*(?:й[ ._-]*)?(?:сезон|season)(?!\p{L})/iu.exec(name);
  const folderSeason = /(?:^|[/\\])(?:season|сезон|s)[ ._-]*(\d{1,2})(?=[/\\])/iu.exec(input);
  const epExplicit = /(?<![\p{L}\p{N}])(?:e|episodes?|серия|серии|эпизод)[ ._:-]*(\d{1,3})(?![\p{L}\p{N}])/iu.exec(name);
  const epDashRaw = !epExplicit && !(metadataYear && !seasonMark && !folderSeason)
    ? /\s(?:~\s*(\d{1,3})|[-–]\s*(0\d|\d{2,3}|\d(?=v\d|\s*[-–~]\s*\d{1,3})))(?:v\d)?(?=[\s\[\]()_-]|$)/iu.exec(name)
    : null;
  const epDashTail = epDashRaw ? name.slice(epDashRaw.index + epDashRaw[0].length) : "";
  const epDash = epDashRaw && !/^\s*(?:\/|[\[(]?\s*(?:19|20)\d{2}(?!\d))/.test(epDashTail) ? epDashRaw : null;
  const ep = epExplicit || epDash;
  const special = /(?<![\p{L}\p{N}])(?:specials?|спецвыпуск(?:и)?|ova|oad|ona)(?!\p{L})[ ._-]*(\d{1,3})?(?=\s*(?:[\[\])]|$))/iu.exec(name);
  const numberedFile = folderSeason && /^(\d{1,3})(?:v\d)?$/i.exec(cleanTitle(name));
  const season = se ? Number(se[1] || se[3]) : seasonMark ? Number(seasonMark[1] || seasonMark[2]) : special ? 0 : folderSeason ? Number(folderSeason[1]) : null;
  const episode = se ? Number(se[2] || se[4]) : ep ? Number(ep[1] || ep[2]) : special?.[1] ? Number(special[1]) : numberedFile ? Number(numberedFile[1]) : null;
  const marks = [se, seasonMark, ep, special].filter(Boolean).map(match => match.index);
  let trailingYear = null;
  if (marks.length) {
    const start = Math.min(...marks);
    trailingYear = Number(/\(\s*((?:19|20)\d{2})\s*\)\s*$/.exec(name.slice(start))?.[1]) || null;
    name = name.slice(0, start);
  }
  for (const [, pattern] of EDITIONS) name = name.replace(pattern, " ");

  const years = [...name.matchAll(/[\[(]\s*((?:19|20)\d{2})\s*[\])]|(?<![\p{L}\p{N}])((?:19|20)\d{2})(?![\p{L}\p{N}])/gu)]
    .filter(match => Number(match[1] || match[2]) <= currentYear + 2
      && /[\p{L}\p{N}]/u.test(name.slice(0, match.index))
      && (match[1] || /^[\s._,;:[\](){}–—-]*(?:\/|$)/u.test(name.slice(match.index + match[0].length))));
  const yearMatch = years.findLast(match => match[1]) || years.at(-1);
  const year = [metadataYear, yearMatch && Number(yearMatch[1] || yearMatch[2]), trailingYear]
    .find(value => value && value <= currentYear + 2) || null;
  if (yearMatch) {
    const matches = years.filter(match => Number(match[1] || match[2]) === year);
    for (const match of matches.reverse()) name = name.slice(0, match.index) + " " + name.slice(match.index + match[0].length);
  }

  const { alternatives = [], ...titles } = bilingualTitles(cleanTitle(name) || cleanTitle(mediaBasename(input).replace(VIDEO_EXT, "")));
  const queries = [...new Set([titles.enTitle, titles.ruTitle, titles.title, ...alternatives].filter(Boolean))];
  return { ...titles, year, season, episode, partNumber, edition, collectionHint, queries };
}

function withQueryYear(title, year) {
  return year ? `${title} (${year})` : title;
}

module.exports = { parseMediaName, parseEdition, withQueryYear };

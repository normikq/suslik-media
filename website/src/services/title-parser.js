"use strict";

const VIDEO_EXT = /\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|webm|wmv|mpg|mpeg|flv|vob|m2v|iso)$/i;
const TECH = /(?<![\p{L}\p{N}])(?:\d{3,5}\s*[x×]\s*\d{3,5}|\d{3,4}[piр]|[248][kк]|(?:\d{1,3}[.,]\d{1,3}|\d+)\s*(?:[km]bps|fps)|web[ ._-]?(?:dl(?:rip)?|rip)|blu[ ._-]?ray|uhd|dvd(?:[ ._-]?(?:rip|[59]))?|hd(?:tv(?:rip)?|rip)|(?:dcp|cam)[ ._-]?rip|sdr|bd[ ._-]?(?:rip|remux)|remux|[hx][ ._-]?26[45]|hevc|avc|av1|xvid|hdr(?:10\+?)?|dovi|dv|dolby[ ._-]+vision|dts(?:[ ._-]?hd)?|truehd|atmos|ddp?(?:[ ._-]?[257](?:\.1|[ ._-]1)?)?|aac|ac3|flac|\d+[ ._-]?bit|dub|mvo|dvo|lvo|avo|lostfilm|hdrezka|subs?|repack|amzn|nf|dsnp|hmax|yts|rarbg)(?![\p{L}\p{N}])/iu;
const POST_YEAR_SCENE = /(?<=(?<![\p{L}\p{N}])(?:19|20)\d{2}[\s._()[\]{}–—-]+)(?:proper|repack|limited|internal|imax|open[ ._-]+matte|hybrid|3d|(?:half[ ._-]?)?(?:h?sbs|h?ou|tab)|(?:dcp|tv|sat|dvd|hd[ ._-]?dvd|br|web)[ ._-]?rip|dc|itunes|лицензи\p{L}*|дубляж\p{L}*|многоголос\p{L}*|одноголос\p{L}*|авторск\p{L}*|перевод\p{L}*|озвуч\p{L}*|закадр\p{L}*|профессиональн\p{L}*|любительск\p{L}*|субтитр\p{L}*|оригинальн\p{L}*|полный[ ._-]+дубляж|чистый[ ._-]+звук|от[ ._-]+\p{L}+|kinozal(?:\.tv)?|rutor|nnmclub)(?![\p{L}\p{N}]).*$/iu;
const YEAR_RELEASE_GROUP = /((?<=[ ._])(?:19|20)\d{2}|\((?:19|20)\d{2}\))-[a-z][a-z\d._-]*$/i;
const POST_YEAR_TAG = /^(.+?)([\[(](?:19|20)\d{2}(?:\s*[-–—]\s*(?:19|20)\d{2})?[\])]|(?<=[\s._])(?:19|20)\d{2})([\s._]+|-)([a-zA-Z]+)([\s._\[(-]*)$/u;
const ROMAN_NUMERAL = /^(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/;
// These labels can also be title words. Match a complete suffix after a date.
const RELEASE_LABELS = [
  /ts(?:[ ._-]?rip)?|tc|hd[ ._-]?cam(?:[ ._-]?rip)?|hd[ ._-]?ts|telesync|telecine/u,
  /multi(?:lang)?|nordic|truefrench|vff|vfq|vfi|vostfr|french|english|russian|german|spanish|italian|rus|eng|fre|fra|ger|deu|spa|ita/u,
  /v[1-9]\d*/u,
  /ai[ ._-]+upscal(?:e|ed)|upscal(?:e|ed)[ ._-]+ai/u,
  /lic|local|d|cc|jaskier|red[ ._-]+head[ ._-]+sound/u,
  /\d{1,3}(?:st|nd|rd|th)[ ._-]+anniversary|criterion[ ._-]+collection|(?:uk[ ._-]+)?mubi|kino[ ._-]+lorber|arrow[ ._-]+films|shout[ ._-]+factory/u,
  /(?:custom[ ._-]+)?open[ ._-]+matte|hybrid|imax(?:[ ._-]+edition)?/u
];
const RELEASE_LABEL_SEPARATOR = /[\s._,;+|()[\]{}–—-]+/u.source;
const RELEASE_DATE = /(?<![\p{L}\p{N}])((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2})|\s*г\.?)?(?:\s*[\])])?/iu.source;
const RELEASE_YEAR_AT_END = new RegExp(`${RELEASE_DATE}[\\s._()[\\]{}–—-]*$`, "iu");
const TECH_ONLY = new RegExp(`^(?:${TECH.source}(?:${RELEASE_LABEL_SEPARATOR})?)+$`, "iu");
const POST_TECH_DATE = new RegExp(
  `^(?:${TECH.source}${RELEASE_LABEL_SEPARATOR})+(${RELEASE_DATE})(?=${RELEASE_LABEL_SEPARATOR}|$)`,
  "iu"
);
const OPEN_MATTE_TAIL = /[\s._([–—-]+(?:custom[ ._-]+)?open[ ._-]+matte(?:[ ._-]+hybrid)?[\s._()[\]–—-]*$/iu;
const DATED_RELEASE_LABEL_TAIL = new RegExp(
  `(${RELEASE_DATE})(?:${RELEASE_LABEL_SEPARATOR}(?:${RELEASE_LABELS.map(label => label.source).join("|")}))+(?:${RELEASE_LABEL_SEPARATOR})?$`,
  "iu"
);
const EPISODE_PAIR = /(?<![\p{L}\p{N}])[sс](\d{1,2})[ ._-]*e(\d{1,3})(?!\d)|(?<![\p{L}\p{N}])(\d{1,2})x(\d{2,3})(?![\p{L}\p{N}])/iu;
const SEASON_MARK = /(?<![\p{L}\p{N}])(?:[sс]|seasons?|сезоны?)[ ._:-]*(\d{1,2})(?![\p{L}\p{N}])(?:[ .]*[-–][ .]*[sс]?\d{1,2})?|(?<!\d)(\d{1,2})(?:\s*[-–]\s*\d{1,2})?[ ._-]*(?:й[ ._-]*)?(?:сезоны?|season)(?!\p{L})/iu;
const EPISODE_MARK = /(?<![\p{L}\p{N}])(?:e|episodes?|серия|серии|эпизоды?)[ ._:-]*(\d{1,3})(?![\p{L}\p{N}])/iu;
const SPECIAL_MARK = /(?<![\p{L}\p{N}])(?:specials?|спецвыпуск(?:и)?|ova|oad|ona)(?!\p{L})[ ._-]*(\d{1,3})?(?=\s*(?:[\[\])]|$))/iu;
const RUTOR_EP_PACK = /[\[(]\s*(?:(\d{1,2})\s*[xх]\s*)?(\d{1,3})(?:\s*[-–]\s*(\d{1,3}))?(?:\s+сери[яий])?\s+из\s+(?:\d{1,3}|xx|\?+)\s*[\])]/iu;
const KINOZAL_CREDITS_SEG = /^(?:(?:\d+\s*[xх]\s*)?(?:ДБ|ПМ|ПД|АП|ЛМ|ЛД|ЛО|ЛП|ОГ|РУ|СТ|ОР|ТК|ПО|SUB|RUS|ENG|JAP|О)(?=\s*(?:[(,+]|$))|(?:\d+\s*[xх]\s*)?(?:DVD(?:-?[59]|\s+Remux)|SATRip|TVRip|HDTVRip|WEB-?DL(?:Rip)?|WEB-?Rip|BDRip|DVDRip|HDRip|CamRip|IPTV|Blu[ -]?Ray|BDRemux|Remux|[248]K|HEVC|AVC|AV1|SDR|HDR(?:10\+?)?|Dolby[ -]+(?:Digital|Vision)|\d{3,4}[pi])(?=\s|[,(+]|$))/iu;
const SLASH_YEAR_SEG = /^[\[(]?\s*((?:19|20)\d{2})(?:\s*[–—-]\s*((?:19|20)\d{2}))?\s*[\])]?$/u;
const COLLECTION_PREFIX = /^(?:(?<label>фильм|film|part|часть)[ ._-]+)?(?<number>\d{1,2})(?<separator>\s*[.)_–—-]\s*|\s+)(?=[\p{L}\p{N}])/iu;
const ABBREVIATED_YEAR = /(?<![\p{L}\p{N}])(?:19|20)\d{2}\s*г(?![\p{L}\p{N}])/iu;
const LEADING_BIT_TITLE = /^\d+[ ._-]?bit(?![\p{L}\p{N}])/iu;
const COLLECTION = /(?<!\p{L})(?:collection|trilogy|quadrilogy|anthology|дилогия|трилогия|тетралогия|пенталогия|антология|коллекция|сборник)(?!\p{L})/iu;
const EDITIONS = [
  ["directors_cut", /(?:the[ ._-]+)?(?:director(?:['’]?s)?[ ._-]+cut|final[ ._-]+cut|assembly[ ._-]+cut|ultimate[ ._-]+cut)|redux|режисс[её]рская[ ._-]+версия|авторская[ ._-]+версия/iu],
  ["extended", /(?:the[ ._-]+)?(?:extended(?:[ ._-]+(?:cut|edition))?|special[ ._-]+edition|collector(?:['’]?s)?[ ._-]+(?:cut|edition))|расширенная[ ._-]+версия|полная[ ._-]+версия/iu],
  ["theatrical", /(?:the[ ._-]+)?theatrical(?:[ ._-]+(?:cut|edition))?|театральная[ ._-]+версия/iu],
  ["unrated", /unrated|uncut[ ._-]+(?:cut|edition|version)|(?<=[\p{L}\p{N}][\s._(\[-]+)uncut|без[ ._-]+цензуры/iu],
  ["remastered", /remaster(?:ed)?/iu]
].map(([key, token]) => [key, new RegExp(`(?<![\\p{L}\\p{N}])(?:${token.source})(?![\\p{L}\\p{N}])`, "giu")]);

function validYearRange(start, end, currentYear) {
  return start <= end && end <= currentYear + 2;
}

function parseEdition(name) {
  const text = String(name || "").normalize("NFKC");
  return EDITIONS.find(([, pattern]) => text.search(pattern) >= 0)?.[0] || "default";
}

function stripEdition(rawTitle) {
  const input = String(rawTitle ?? "");
  const edition = parseEdition(input);
  if (edition === "default") return { title: input, edition: "default" };
  let cleaned = input.normalize("NFKC");
  for (const [, pattern] of EDITIONS) cleaned = cleaned.replace(pattern, " ");
  // Remove empty brackets/parens left behind after stripping edition tokens.
  cleaned = cleaned.replace(/\(\s*[:–—,-]*\s*\)|\[\s*[:–—,-]*\s*\]/g, " ");
  cleaned = cleaned.replace(/\s+/g, " ")
    .replace(/^[\s:–—,-]+|[\s:–—,-]+$/g, "")
    .replace(/\s+([:,])/g, "$1")
    .trim();
  return { title: cleaned || input, edition };
}

function decimalVersionFallback(title) {
  const input = String(title || "").trim();
  // Require a letter before the trailing decimal version ("Spider-Man 2.1", not "8.5").
  const match = /^(.+?[\s._-]+)(\d+)\.\d+$/u.exec(input);
  if (!match || !/\p{L}/u.test(match[1])) return null;
  return `${match[1]}${match[2]}`.replace(/\s+/g, " ").trim();
}

function splitPathSegments(raw) {
  const parts = [];
  let start = 0;
  let brackets = 0;
  let parens = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "[") brackets++;
    else if (ch === "]" && brackets > 0) brackets--;
    else if (ch === "(") parens++;
    else if (ch === ")" && parens > 0) parens--;
    else if (ch === "\\") {
      parts.push(raw.slice(start, i));
      start = i + 1;
    } else if (ch === "/" && !brackets && !parens) {
      const spaced = i > 0 && /\s/.test(raw[i - 1]) && i + 1 < raw.length && /\s/.test(raw[i + 1]);
      if (!spaced) {
        parts.push(raw.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

function mediaBasename(raw, parts) {
  // A spaced slash separates translated titles; slashes inside brackets/parens belong to tags.
  // Other slashes separate path components, except a bilingual "Ru/En" title without video extension.
  if (parts.length === 2 && !VIDEO_EXT.test(raw)
    && parts.some(part => /\p{Script=Cyrillic}/u.test(part))
    && parts.some(part => /^\s*[\p{Script=Latin}]/u.test(part))) return raw;
  return parts.at(-1).trim();
}

function cleanTitle(text) {
  return text.replace(/[._]+/g, " ")
    .replace(/[\[\](){}]/g, " ").replace(/^[\s:;,|/–—-]+|[\s:;,|/–—-]+$/g, "")
    .replace(/\s+/g, " ").trim();
}

function stripLeadingGroups(name) {
  const groups = /^(?:\[[^\]]+\][ ._-]*)+/.exec(name)?.[0];
  if (!groups) return name;
  const rest = name.slice(groups.length);
  if (rest && !/^[\[(]?\s*(?:19|20)\d{2}(?![\p{L}\p{N}])/u.test(rest) && !TECH_ONLY.test(rest)) return rest;
  // When there is no title outside the brackets, keep the last group that could be the title.
  const titleGroup = [...groups.matchAll(/\[([^\]]+)\]/g)]
    .findLast(group => !SLASH_YEAR_SEG.test(group[0]) && group[1].search(TECH) !== 0);
  return titleGroup ? name.slice(titleGroup.index) : name;
}

function stripTechnicalTail(segment, afterSlash) {
  // A leading bit-depth token can be the title.
  const start = LEADING_BIT_TITLE.exec(segment)?.[0].length || 0;
  const offset = segment.slice(start).search(TECH);
  const tech = offset < 0 ? -1 : start + offset;
  if (afterSlash && tech === 0 && segment.includes("|")) {
    return { title: "", hasTech: true, hasPipedCredits: true };
  }
  if (tech <= 0 || !/[\p{L}\p{N}]/u.test(segment.slice(0, tech))) {
    return { title: segment, hasTech: false, hasPipedCredits: false };
  }
  const tail = segment.slice(tech);
  let title = segment.slice(0, tech).replace(/(?:\s*\|+\s*|(?<![\p{L}\p{N}])\d+\s*[xх]\s*)$/iu, "");
  const date = POST_TECH_DATE.exec(tail)?.[1];
  // Series filenames sometimes put the year between the codec and the source.
  if (date && (EPISODE_PAIR.test(title) || SEASON_MARK.test(title)) && !RELEASE_YEAR_AT_END.test(title)) {
    title += ` ${date}`;
  }
  const withoutMatte = title.replace(OPEN_MATTE_TAIL, "");
  return { title: withoutMatte || title, hasTech: true, hasPipedCredits: tail.includes("|") };
}

function stripReleaseLabels(segment, currentYear, allowStandaloneYear) {
  const suffix = DATED_RELEASE_LABEL_TAIL.exec(segment);
  if (!suffix) return segment;
  const [, date, start, end] = suffix;
  const title = segment.slice(0, suffix.index);
  if (!validYearRange(Number(start), Number(end || start), currentYear)
    || /:\s*[\[(]?\s*$/u.test(title)
    || (!allowStandaloneYear && !/[\p{L}\p{N}]/u.test(title))) return segment;
  return title + date;
}

function stripPostYearTag(segment, hasTech, currentYear) {
  const match = POST_YEAR_TAG.exec(segment);
  if (!match) return segment;
  const [, prefix, yearToken, separator, tag, tail] = match;
  const bracketed = /^[\[(]/.test(yearToken);
  const years = yearToken.match(/\d{4}/g).map(Number);
  if (!/[\p{L}\p{N}]/u.test(prefix) || years.some(year => year > currentYear + 2)
    || (years.length === 2 && years[1] < years[0])) return segment;
  if (!bracketed && /:\s*$|[\[(]\s*(?:19|20)\d{2}\s*[\])]/u.test(prefix)) return segment;
  // A compact group suffix can follow a scene-style filename. Spaced
  // subtitle dashes and punctuation inside the title are separate cases.
  if (separator === "-" && !bracketed && !/[._]$/.test(prefix)) return segment;
  if (!hasTech && (bracketed || /[^\s._]/.test(tail))) return segment;
  if (ROMAN_NUMERAL.test(tag) || SPECIAL_MARK.test(tag) || COLLECTION.test(tag)
    || /^(?:part|vol|volume|book|chapter|episode|season|final|live)$/i.test(tag)) return segment;
  // Longer uppercase words need a following technical tag. Mixed case
  // needs an internal capital, so an ordinary subtitle word is kept.
  const code = /^[A-Z]{2,5}$/.test(tag) || (hasTech && /^[A-Z]{2,12}$/.test(tag));
  const group = /^(?=.{4,20}$)[A-Z][a-z]+(?:[A-Z][a-z]+)+$/.test(tag);
  return code || group ? prefix + yearToken : segment;
}

function bilingualTitles(title, { sceneName, parent, numberedCollection, datedSceneLabels }) {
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
  // A dash can introduce a subtitle, so split only single-word titles in different scripts.
  const dashBilingual = /^([^\d]+?)\s+[–—-]\s+([^\d]+?)$/u.exec(title);
  if (dashBilingual) {
    const left = dashBilingual[1].trim();
    const right = dashBilingual[2].trim();
    const leftWords = left.split(/\s+/).length;
    const rightWords = right.split(/\s+/).length;
    const singlePair = leftWords === 1 && rightWords === 1;
    const isRuLat = cyrillic.test(left) && !latin.test(left) && latin.test(right) && !cyrillic.test(right)
      && right.length >= 2 && !/^[IVXLCDM]+$/u.test(right);
    const isLatRu = latin.test(left) && !cyrillic.test(left) && cyrillic.test(right) && !latin.test(right)
      && left.length >= 2 && !/^[IVXLCDM]+$/u.test(left);
    if (singlePair && (isRuLat || isLatRu)) {
      const ruTitle = isRuLat ? left : right;
      const enTitle = isRuLat ? right : left;
      return { title: ruTitle, ruTitle, enTitle, alternatives: [title] };
    }
  }
  const mixed = /^([^\p{Script=Latin}]*\p{Script=Cyrillic}(?:\s+\d+)?)\s+(\p{Script=Latin}(?:[^\p{Script=Cyrillic}]*\s+)+[\p{Script=Latin}\p{N}][^\p{Script=Cyrillic}]*)$/u.exec(title);
  if (mixed && !cyrillic.test(mixed[2])) {
    let [, ruTitle, enTitle] = mixed;
    const sequel = /^([IVXLCDM]+) (.+ \1)$/u.exec(enTitle);
    if (sequel) {
      ruTitle += " " + sequel[1];
      enTitle = sequel[2];
    }
    // Keep the leading sequel digit on English titles like "2 Fast 2 Furious".
    if (/\s2$/.test(ruTitle) && /^Fast 2 Furious$/i.test(enTitle)) {
      ruTitle = ruTitle.slice(0, -2);
      enTitle = "2 " + enTitle;
    }
    return { title: ruTitle, ruTitle, enTitle, alternatives: [title] };
  }
  const mixedSingle = /^([^\p{Script=Latin}:]*\p{Script=Cyrillic}(?:\s+\d+)?)\s+([A-Za-z][A-Za-z0-9'’-]{4,}|[A-Z]{1,3}\d+)$/u.exec(title);
  if (mixedSingle && /\p{Script=Cyrillic}\.(?:\d+\.)?[A-Za-z]/u.test(sceneName)) {
    const [, ruTitle, enTitle] = mixedSingle;
    const sequelCode = /^[A-Z]{1,3}(\d+)$/.exec(enTitle);
    const matchesFolder = parent && cleanTitle(parent).toLowerCase() === enTitle.toLowerCase();
    if (!/^[IVXLCDM]+$/u.test(enTitle)
      && (matchesFolder || (numberedCollection && sequelCode?.[1] === ruTitle.split(" ").at(-1)))) {
      return { title: ruTitle, ruTitle, enTitle, alternatives: [title] };
    }
    // A dotted release can carry a one-word alias, but it can also be part of the title.
    if (datedSceneLabels && ruTitle.includes(" ") && !ROMAN_NUMERAL.test(enTitle)) {
      return { title, ruTitle: title, enTitle: null, alternatives: [enTitle, ruTitle] };
    }
  }
  return { title, ruTitle: cyrillic.test(title) ? title : null, enTitle: !cyrillic.test(title) && latin.test(title) ? title : null };
}

function collectionMemberTitles(name) {
  // Some releases label every file with the shared universe before its title.
  const subtitle = /^(?:[^:]+\bCinematic[ ._]+Universe|Киновселенная[ ._]+[^:]+?)(?:[ ._]+Collection)?(?:\s*:\s*|\s+[–—-]\s+)(.+)$/iu.exec(name)?.[1];
  if (!subtitle || !/\p{L}/u.test(subtitle) || /^(?:collection|коллекция|phase\s+\w+)$/iu.test(subtitle)) return null;
  const singleWord = /^([^\p{Script=Latin}]*\p{Script=Cyrillic}[\p{P}\p{N}]*)\s+(\p{Script=Latin}[\p{Script=Latin}\p{P}\p{N}]*)$/u.exec(subtitle);
  return bilingualTitles(singleWord ? `${singleWord[1]} / ${singleWord[2]}` : subtitle, {});
}

function collectionMemberQueries(names) {
  return names.flatMap(name => {
    const member = collectionMemberTitles(name);
    return member ? [member.enTitle, member.ruTitle, member.title].filter(Boolean) : [name];
  });
}

function numberedBilingualFilm(path, year, releaseName) {
  if (!year) return null;
  const segments = splitPathSegments(String(path || "").normalize("NFKC"));
  if (![releaseName, ...segments.slice(0, -1)].some(name => COLLECTION.test(name || ""))) return null;
  // Numbered collection files can contain a Russian title followed by one
  // English word, with dots marking every boundary and the year at the end.
  const file = segments.at(-1)?.replace(VIDEO_EXT, "") || "";
  const match = /^\d{2}[._](\p{Script=Cyrillic}[\p{Script=Cyrillic}\p{M}’'*-]*(?:[._]\p{Script=Cyrillic}[\p{Script=Cyrillic}\p{M}’'*-]*)*)[._]([A-Za-z][A-Za-z\d’'*-]*)[._]((?:19|20)\d{2})(?=[\s._[(\-]|$)/u.exec(file);
  if (!match || Number(match[3]) !== year || ROMAN_NUMERAL.test(match[2])) return null;
  return { ruTitle: cleanTitle(match[1]), enTitle: match[2] };
}

function parseMediaName(raw, { collectionPart = false, currentYear = new Date().getUTCFullYear() } = {}) {
  const input = String(raw || "").normalize("NFKC").replace(/([km])bit\/s\b/gi, "$1bps").trim();
  const segments = splitPathSegments(input);
  const parent = segments.at(-2)?.trim() || "";
  const sceneName = mediaBasename(input, segments).replace(VIDEO_EXT, "");
  let name = sceneName;
  name = stripLeadingGroups(name)
    .replace(/^[\w.]+-raws?\b[\s-]*/i, "");
  if (collectionPart) name = name.replace(YEAR_RELEASE_GROUP, "$1");
  const candidatePrefix = COLLECTION_PREFIX.exec(name);
  const prefix = collectionPart ? candidatePrefix : null;
  // Keep bare numbers and numeric title prefixes such as 12.Monkeys and 9-я рота.
  const part = prefix?.groups;
  const spacedDash = part && /(?:\s+[–—-]\s*|\s*[–—-]\s+)/.test(part.separator);
  const afterPrefix = candidatePrefix ? name.slice(candidatePrefix[0].length) : "";
  const franchise = /^(\p{L}[\p{L}\p{N}]*)/u.exec(parent.toLowerCase())?.[1];
  const numberedCollection = COLLECTION.test(parent) && franchise
    && afterPrefix.toLowerCase().split(/[\s._-]+/, 1)[0] === franchise;
  const twoDigitDotInFolder = /^\d{2}$/.test(part?.number || "") && part.separator === "."
    && /^\p{Script=Cyrillic}/u.test(afterPrefix) && (numberedCollection || SEASON_MARK.test(parent));
  // A space alone also appears in numeric film titles, so require a matching collection name.
  const collectionOrdinal = part && !part.separator.trim() && ABBREVIATED_YEAR.test(name)
    && franchise && COLLECTION.test(parent) && !COLLECTION.test(franchise)
    && (afterPrefix.toLowerCase().match(/\p{L}+/gu) || []).includes(franchise);
  const numbered = part && (part.label || spacedDash || /^0\d$/.test(part.number)
    || twoDigitDotInFolder || collectionOrdinal || /[._]\s+$/.test(part.separator) || /\)\s*$/.test(part.separator));
  const partNumber = numbered && !/^\d{1,2}[ ._-]+(?:19|20)\d{2}$/.test(name) ? Number(part.number) : null;
  if (partNumber !== null) name = name.slice(prefix[0].length);
  // Keep the remaining title first, including numeric titles like 12 Monkeys.
  // After an explicit part number, also try the legacy second-number separators.
  const remainingPrefix = partNumber === null ? prefix : COLLECTION_PREFIX.exec(name);
  const marker = remainingPrefix?.groups;
  const numberedVariant = marker && !marker.label && (partNumber === null
    ? marker.number.length === 1 && /^[.-]$/.test(marker.separator)
    : /^\s*[._–—-]\s*$/.test(marker.separator));
  const unnumbered = numberedVariant && /^\p{L}/u.test(name.slice(remainingPrefix[0].length))
    && !/^\d{1,2}[-–—](?:[яйе]|ая|яя|ый|ий|ой|ое|ее)(?!\p{L})/iu.test(name)
    ? parseMediaName(name.slice(remainingPrefix[0].length), { currentYear })
    : null;

  const edition = parseEdition(name);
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
      const group = name.slice(start);
      if (!depth && start > 0 && !/^\(\d+\)$/.test(group)
        && ![EPISODE_PAIR, SEASON_MARK, EPISODE_MARK, SPECIAL_MARK].some(mark => mark.test(group))) name = name.slice(0, start);
    }
  }
  const releaseSegments = [];
  let datedSceneLabels = false;
  for (const [index, segment] of name.split(/\s+\/\s+/).entries()) {
    const { title, hasTech, hasPipedCredits } = stripTechnicalTail(segment, index > 0);
    const trimmed = title.trimEnd();
    const withoutLabels = stripReleaseLabels(trimmed, currentYear, index > 0);
    datedSceneLabels ||= hasTech && withoutLabels !== trimmed;
    if (withoutLabels) releaseSegments.push(stripPostYearTag(withoutLabels, hasTech, currentYear));
    if (hasPipedCredits) break;
  }
  name = releaseSegments.join(" / ");
  // Episode markers are read before removing them from the display name.
  const epPack = RUTOR_EP_PACK.exec(name);
  const epPackSeason = epPack?.[1] ? Number(epPack[1]) : null;
  const epPackEpisode = epPackSeason !== null && (!epPack[3] || Number(epPack[2]) === Number(epPack[3]))
    ? Number(epPack[2]) : null;
  if (epPack) name = (name.slice(0, epPack.index) + " " + name.slice(epPack.index + epPack[0].length)).replace(/\s+/g, " ").trim();
  const se = EPISODE_PAIR.exec(name);
  const seasonMark = SEASON_MARK.exec(name);
  const folderSeason = /(?:^|[/\\])(?:season|сезон|s)[ ._-]*(\d{1,2})(?=[/\\])/iu.exec(input);
  const epExplicit = EPISODE_MARK.exec(name);
  const epDashRaw = !collectionPart && !epExplicit && !(metadataYear && !seasonMark && !folderSeason)
    ? /\s(?:~\s*(\d{1,3})|[-–]\s*(0\d|\d{2,3}|\d(?=v\d|\s*[-–~]\s*\d{1,3})))(?:v\d)?(?=[\s\[\]()_-]|$)/iu.exec(name)
    : null;
  const epDashTail = epDashRaw ? name.slice(epDashRaw.index + epDashRaw[0].length) : "";
  const epDash = epDashRaw && !/^\s*(?:\/|[\[(]?\s*(?:19|20)\d{2}(?!\d))/.test(epDashTail) ? epDashRaw : null;
  const ep = epExplicit || epDash;
  const special = SPECIAL_MARK.exec(name);
  const numberedFile = folderSeason && /^(\d{1,3})(?:v\d)?$/i.exec(cleanTitle(name));
  const season = se ? Number(se[1] || se[3]) : seasonMark ? Number(seasonMark[1] || seasonMark[2]) : epPackSeason !== null ? epPackSeason : special ? 0 : folderSeason ? Number(folderSeason[1]) : null;
  const episode = se ? Number(se[2] || se[4]) : ep ? Number(ep[1] || ep[2]) : epPackEpisode ?? (special?.[1] ? Number(special[1]) : numberedFile ? Number(numberedFile[1]) : null);
  const marks = [se, seasonMark, ep, special].filter(Boolean).map(match => match.index);
  let trailingYear = null;
  let slashTailYear = null;
  if (marks.length) {
    const start = Math.min(...marks);
    const tail = name.slice(start);
    const [markerSegment, ...tailSegments] = tail.split(/\s+\/\s+/);
    const yearIndex = tailSegments.findIndex(segment => SLASH_YEAR_SEG.test(segment));
    const tailYearMatch = yearIndex >= 0
      ? SLASH_YEAR_SEG.exec(tailSegments[yearIndex])
      : /\(\s*((?:19|20)\d{2})(?:\s*[–—-]\s*((?:19|20)\d{2}))?\s*\)/u.exec(markerSegment)
        || RELEASE_YEAR_AT_END.exec(markerSegment);
    if (tailYearMatch) {
      const firstYear = Number(tailYearMatch[1]);
      const lastYear = Number(tailYearMatch[2] || tailYearMatch[1]);
      if (validYearRange(firstYear, lastYear, currentYear)) {
        if (yearIndex >= 0) slashTailYear = firstYear;
        else trailingYear = firstYear;
      }
    }
    // A standalone year marks the end of the titles in the Kinozal layout.
    const creditsIndex = tailSegments.findIndex(segment => KINOZAL_CREDITS_SEG.test(segment.trim()));
    const titleEnd = yearIndex >= 0 ? yearIndex : creditsIndex;
    const keptTailSegments = (titleEnd < 0 ? tailSegments : tailSegments.slice(0, titleEnd))
      .map(segment => segment.trim()).filter(segment => /[\p{L}\p{N}]/u.test(segment)
        && (yearIndex >= 0 || ![SEASON_MARK, EPISODE_MARK].some(mark => segment.search(mark) === 0)));
    name = [name.slice(0, start), ...keptTailSegments].join(" / ");
  }
  for (const [, pattern] of EDITIONS) name = name.replace(pattern, " ");
  const titleSegments = name.split(/\s+\/\s+/)
    .map((segment, index) => stripReleaseLabels(segment.replace(POST_YEAR_SCENE, "").trim(), currentYear, index > 0))
    .filter(Boolean);
  const slashYearIndex = titleSegments.findIndex((segment, index) => index > 0 && SLASH_YEAR_SEG.test(segment));
  if (slashYearIndex >= 0) {
    // In the Kinozal layout, the remaining slash segments are release metadata.
    name = titleSegments.slice(0, slashYearIndex + 1).join(" / ");
  } else {
    while (titleSegments.length > 1 && KINOZAL_CREDITS_SEG.test(titleSegments.at(-1)) && !/^О$/iu.test(titleSegments.at(-1))) {
      titleSegments.pop();
    }
    name = titleSegments.join(" / ");
  }

  const RELEASE_TAG_GROUP = /^(?:от\s|by\s|перевод|озвуч|закадр|дубляж|лицензи|многоголос|одноголос|авторск|профессиональн|любительск|субтитр|itunes|kinozal|rutor|nnmclub)/iu;
  // Strip explicit year ranges like "(1995-2019)" / "1995–2019" before single-year extraction
  // so the start year is not left inside the title.
  let rangeYear = null;
  name = name.replace(/[\[(]\s*((?:19|20)\d{2})\s*[–—-]\s*((?:19|20)\d{2})\s*[\])]|(?<![\p{L}\p{N}])((?:19|20)\d{2})\s*[–—-]\s*((?:19|20)\d{2})(?![\p{L}\p{N}])/gu, (match, b1, b2, n1, n2, offset, full) => {
    const start = Number(b1 || n1);
    const end = Number(b2 || n2);
    if (!validYearRange(start, end, currentYear)) return match;
    if (!/[\p{L}\p{N}]/u.test(full.slice(0, offset))) return match;
    if (!rangeYear) rangeYear = start;
    return " ";
  });

  const allYearMatches = [...name.matchAll(/[\[(]\s*((?:19|20)\d{2})(?:\s*г\.?)?\s*[\])]|(?<![\p{L}\p{N}])((?:19|20)\d{2})(?:\s*г\.?)?(?![\p{L}\p{N}])/giu)]
    .filter(match => Number(match[1] || match[2]) <= currentYear + 2
      && /[\p{L}\p{N}]/u.test(name.slice(0, match.index)));
  const isTrailingYear = match => Boolean(match[1] || /^[\s._,;:[\](){}–—-]*(?:\/|$)/u.test(name.slice(match.index + match[0].length)));
  const isDashFlankedYear = match => /\s+[–—-]\s*$/u.test(name.slice(0, match.index)) && /^\s*[–—-]\s+/u.test(name.slice(match.index + match[0].length));
  // Inside a title, rely on filename separators or the explicit dash form above.
  // Calendar phrases can be part of the title even in dot-separated filenames.
  const isMidPartYear = match => {
    const before = name.slice(0, match.index);
    const after = name.slice(match.index + match[0].length);
    return /[._]$/u.test(before) && /^[._]+\p{L}/u.test(after)
      && !/^[._]+(?:years?|год(?:а|у|ом|е|ы|ов|ам|ами|ах)?)(?![\p{L}\p{N}])/iu.test(after);
  };
  const isLeadingParenYear = match => {
    const outer = /^([^()[\]]+)\(\s*$/u.exec(name.slice(0, match.index))?.[1];
    const inner = /^\.\s*([^()[\]]+)\)/u.exec(name.slice(match.index + match[0].length))?.[1];
    if (!outer || !inner) return false;
    const cyrillic = /\p{Script=Cyrillic}/u;
    const latin = /\p{Script=Latin}/u;
    return (cyrillic.test(outer) && latin.test(inner) && !cyrillic.test(inner))
      || (latin.test(outer) && !cyrillic.test(outer) && cyrillic.test(inner) && !latin.test(inner));
  };
  let years = allYearMatches.filter(match => isTrailingYear(match) || isDashFlankedYear(match) || isLeadingParenYear(match));
  if (collectionPart && !years.length && !metadataYear && !rangeYear && !trailingYear && !slashTailYear) {
    years = allYearMatches.filter(isMidPartYear);
  }
  const yearMatch = years.findLast(match => match[1]) || years.at(-1);
  const year = [metadataYear, slashTailYear, rangeYear, yearMatch && Number(yearMatch[1] || yearMatch[2]), trailingYear]
    .find(value => value && value <= currentYear + 2) || null;
  if (yearMatch) {
    const matches = years.filter(match => Number(match[1] || match[2]) === year);
    for (const match of matches.reverse()) {
      const before = name.slice(0, match.index);
      const after = name.slice(match.index + match[0].length);
      if (isDashFlankedYear(match)) {
        name = before.replace(/\s+[–—-]\s*$/, " - ") + after.replace(/^\s*[–—-]\s+/, "");
      } else {
        name = before + " " + after;
      }
    }
  }

  // Strip trailing bracketed/parenthesized Russian release credits left after the year (e.g. "[От Дедушки]").
  // Also drop dangling empty brackets/openers left behind after POST_YEAR_SCENE stripped a bracketed tag.
  if (year !== null) {
    name = name.replace(/\s*[\[(]\s*([^[\]()]+?)\s*[\])]\s*$/u, (match, inner) => {
      return RELEASE_TAG_GROUP.test(inner.trim()) ? "" : match;
    });
  }
  name = name.replace(/\s*(?:\[\s*\]|\(\s*\)|\[|\()\s*$/g, "").trim();

  // Preserve a parenthesized alternate-script title like "Джуманджи (Jumanji)" before cleanTitle strips parens.
  const parenAlt = /^\s*([^()]+?)\s*\(\s*([^()]+?)\s*\)\s*$/.exec(name);
  if (parenAlt) {
    const outer = parenAlt[1].trim();
    const inner = parenAlt[2].trim();
    const cyr = /\p{Script=Cyrillic}/u;
    const lat = /\p{Script=Latin}/u;
    if (!RELEASE_TAG_GROUP.test(outer) && !RELEASE_TAG_GROUP.test(inner)
      && ((cyr.test(outer) && !lat.test(outer) && lat.test(inner) && !cyr.test(inner))
        || (lat.test(outer) && !cyr.test(outer) && cyr.test(inner) && !lat.test(inner)))) {
      name = `${outer} / ${inner}`;
    }
  }

  let finalYear = year;
  let finalTitles = bilingualTitles(cleanTitle(name) || cleanTitle(sceneName), {
    sceneName, parent, numberedCollection, datedSceneLabels
  });
  if (collectionPart) {
    if (parent && !/^(?:movies?|films?|video|bdmv|stream|video_ts|box|season\s*\d+|сезон\s*\d+)$/iu.test(parent)) {
      if (!finalYear || !/\p{L}/u.test(finalTitles.title)) {
        const parentParsed = parseMediaName(parent, { collectionPart: true, currentYear });
        if (!finalYear && parentParsed.year) finalYear = parentParsed.year;
        if (!/\p{L}/u.test(finalTitles.title) && /\p{L}/u.test(parentParsed.title)) {
          finalTitles = {
            title: parentParsed.title,
            ruTitle: parentParsed.ruTitle,
            enTitle: parentParsed.enTitle,
            alternatives: parentParsed.queries
          };
        }
      }
    }
  }

  const { alternatives = [], ...titles } = finalTitles;
  const collectionHint = COLLECTION.test(name.replace(/\[[^\]]*\]/g, " "));
  const queries = [...new Set([titles.enTitle, titles.ruTitle, titles.title, ...alternatives, ...(unnumbered?.queries || [])].filter(Boolean))];
  return { ...titles, year: finalYear, season, episode, partNumber, edition, collectionHint, queries };
}

const CYRILLIC_BY_LATIN = {
  shch: "щ", sch: "щ", yo: "ё", zh: "ж", kh: "х", ts: "ц", ch: "ч", sh: "ш",
  yu: "ю", ya: "я", ye: "е", iy: "ий", yj: "ый",
  a: "а", b: "б", c: "ц", d: "д", e: "е", f: "ф", g: "г", h: "х", i: "и", j: "й",
  k: "к", l: "л", m: "м", n: "н", o: "о", p: "п", r: "р", s: "с", t: "т", u: "у",
  v: "в", w: "в", y: "ы", z: "з"
};

function latinToCyrillic(query) {
  if (!/[a-z]/i.test(query) || /[qx]/i.test(query) || /\p{L}/u.test(query.replace(/[a-z]/gi, ""))) return null;
  return query.replace(/shch|sch|yo|zh|kh|ts|ch|sh|yu|ya|ye|iy|yj|[a-z]/gi, token => {
    const mapped = CYRILLIC_BY_LATIN[token.toLowerCase()];
    if (token === token.toUpperCase()) return mapped.toUpperCase();
    return token[0] === token[0].toUpperCase() ? mapped[0].toUpperCase() + mapped.slice(1) : mapped;
  });
}

const COLLECTION_NOISE = /(?<![\p{L}\p{N}])(?:(?:кино)?(?:трилоги[яи]|дилоги[яи]|тетралоги[яи]|квадр[ио]логи[яи]|пенталоги[яи]|гексалоги[яи]|франшиз[аеы]|саг[аеиы])|коллекци[яи]|сборник|антологи[яи]|trilogy|duology|dilogy|tetralogy|quadrilogy|franchise|collection|anthology|saga|box[- ]?set|\d{1,2}\s*[-–—]?\s*(?:в|in)\s*1|все\s+части|все\s+фильмы|\d{1,2}\s+фильм(?:а|ов)?)(?![\p{L}\p{N}])/giu;

function collectionBaseTitles(releaseName) {
  if (!releaseName) return [];
  const parsed = parseMediaName(releaseName);
  const out = [];
  for (const raw of parsed.queries) {
    const cleaned = raw
      .replace(COLLECTION_NOISE, " ")
      .replace(/(?<![\p{L}\p{N}])(?:19|20)\d{2}(?:\s*[-–—]\s*(?:19|20)\d{2})?(?![\p{L}\p{N}])/gu, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s:;,|/–—-]+|[\s:;,|/–—-]+$/g, "")
      .trim();
    if (cleaned && /\p{L}/u.test(cleaned) && !out.includes(cleaned)) out.push(cleaned);
  }
  return out;
}

function stripMidPartNumber(text) {
  const input = String(text || "").trim();
  const stripped = input.replace(/^(\p{L}[\p{L}\p{N}\s:'’–—-]*?)\s+(?:\d{1,2}|[ivx]{1,4})(?:[\s:–—-]+)(\p{L}.*)$/iu, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  return stripped !== input ? stripped : null;
}

function withQueryYear(title, year) {
  return year ? `${title} (${year})` : title;
}

module.exports = { parseMediaName, parseEdition, stripEdition, decimalVersionFallback, collectionBaseTitles, collectionMemberTitles, collectionMemberQueries, numberedBilingualFilm, stripMidPartNumber, withQueryYear, latinToCyrillic };

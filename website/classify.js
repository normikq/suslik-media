"use strict";
const { isNonVideo } = require("./public/searchcore");
// Определение типа раздачи: "series" | "movie" | "cartoon" | "other" (игры, софт, музыка, книги, 18+) | "unknown".
// Сначала проверяем общие признаки не-видео, затем категории Torznab/Newznab и видеометки.
const SERIES = [
  /\bS\d{1,2}E\d{1,3}\b/i, /\bS\d{2}\b/i, /\bSeason\s*\d/i, /\bSeasons?\b/i, /\bComplete\s+Series\b/i, /\bEpisodes?\b/i,
  /сезон/i, /сериал/i, /(?:^|[^а-яa-z0-9])сери[яи](?:[^а-яa-z0-9]|$)/i, /(?:^|[^а-яa-z0-9])эпизод/i, /\[TV(?:-\d+)?\]/i, /\b\d+\s*(?:из|of)\s*\d+\b/i
];
const VIDEO = /\b(BDRip|BD-?Rip|BDRemux|BluRay|Blu-?ray|WEB-?DL(?:Rip)?|WEB-?Rip|HDRip|DVDRip|DVD[59]|HDTV(?:Rip)?|TVRip|SATRip|REMUX|CAMRip|HDCAM|HDTS|DVDScr|1080[pi]|720p|2160p|480p|4K|UHD|HDR10?|x26[45]|HEVC|AVC|H\.?26[45]|Dolby\s*Vision|IMAX|HybridRip|Open[ .-]Matte|3D[ -]Video)\b/i;
const CARTOON = /мульт(?!сериал)|анимаци|\bcartoons?\b|\banimation\b|\bPixar\b|\bDreamWorks\b|\bDisney\b/i;
const LEGACY_NON_VIDEO = new RegExp([
  "\\bPC\\b", "\\bR\\.G\\.", "\\bRePack\\b",
  "\\b(?:Portable|Crack|Keygen|Activator|Adobe|Microsoft\\s+Office)\\b",
  "\\bWindows\\s?\\d+", "\\b(?:Linux|Android|macOS)\\b", "\\[(?:P|L|ISO)\\]", "\\bISO\\b"
].join("|"), "i");

function classify(title, cats, forum) {
  const t = String(title || "");
  if (isNonVideo(t, forum)) return "other";
  if (Array.isArray(cats) && cats.length) {
    if (cats.some(c => c >= 6000 && c < 7000)) return "other"; // 18+
    if (cats.some(c => c >= 5000 && c < 6000)) return "series"; // TV (в т.ч. аниме 5070)
    if (cats.some(c => c >= 2000 && c < 3000)) return CARTOON.test(String(title || "")) ? "cartoon" : "movie";
    if (cats.some(c => (c >= 1000 && c < 2000) || (c >= 3000 && c < 5000) || (c >= 6000 && c < 9000))) return "other"; // консоли, аудио, PC, 18+, книги
  }
  const series = SERIES.some(r => r.test(t));
  const video = VIDEO.test(t);
  if (!series && !video && LEGACY_NON_VIDEO.test(t)) return "other";
  if (series) return "series";
  if (video) return CARTOON.test(t) ? "cartoon" : "movie";
  return "unknown";
}
module.exports = { classify };

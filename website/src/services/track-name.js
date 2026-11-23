"use strict";

// Названия озвучек для плеера (master.m3u8, hls.masterPlaylist): в манифесте фильма — имя дорожки как в исходнике,
// плееру — коротко и по-русски. Данные не меняются: правило применяется при выдаче, поэтому сразу ко всем фильмам.
// «Русский (Dub | DD 5.1 @ 640 kbps - Blu-ray EUR)» → «Дубляж», «Русский (AVO | DTS 5.1 @ 1509 kbps - Yu.Serbin)» →
// «Авторский · Yu.Serbin». Кодек, каналы, битрейт и код языка уходят; язык пишется, только если он не русский.
const AUDIO_KINDS = [
  // сокращения трекеров: ПД/D — дубляж, ПМ/ЛМ/P/L — многоголосый, ЛД/L2 — двухголосый, АП/A — авторский, ПО/ЛО/L1 — одноголосый
  [/^(?:dub|dubbing|дубляж|дублированный|полное дублирование|пд|d)$/i, "Дубляж"],
  [/^(?:mvo|многоголосый|многоголосый закадровый|проф\.? многоголосый|пм|лм|p|l)$/i, "Многоголосый"],
  [/^(?:dvo|двухголосый|пд2|лд|l2|p2)$/i, "Двухголосый"],
  [/^(?:avo|авторский|авторский перевод|ап|a)$/i, "Авторский"],
  [/^(?:vo|svo|одноголосый|по|ло|l1|p1)$/i, "Одноголосый"],
  [/^(?:original|orig|оригинал|оригинальная)$/i, "Оригинал"],
  [/^(?:commentary|комментари[ийя]\S*)(?:\s.*)?$/i, "Комментарии"]
];
const AUDIO_TECH = /^(?:dd\+?|ddp\d?(?:\.\d)?|e-?ac-?3|ac-?3|dts(?:-?hd)?|dts-?(?:es|x)|ma|hra|truehd|atmos|aac(?:-?lc)?|flac|l?pcm|opus|mp3|mp2|vorbis|\d\.\d(?:ch)?|\d+(?:[.,]\d+)?\s*k?bps|kbps|@|ch|stereo|mono|surround|hd|hi-?res)$/i;
const AUDIO_SOURCE = /^(?:blu-?ray|bd|bdrip|bdremux|remux|uhd|web(?:-?dl|rip)?|hdtv|dvd|eur|usa|uk|rus|ru|ukr|custom|itunes|netflix|nf|amzn|amazon|hulu|okko|ivi|kion|kinopoisk|кинопоиск|tvrip|satrip|r5|ts|line)$/i;
const LANG_BASE = /^(русский|русская|english|українська|беларуская|қазақша|日本語|한국어|中文|français|deutsch|español|italiano|português|polski|čeština|türkçe|[a-z]{2,3})\s*\((.*)\)$/i;

const LANG_NAME = /^(?:русский|russian|english|українська|беларуская|қазақша|日本語|한국어|中文|français|deutsch|español|italiano|português|polski|čeština|türkçe)$/i;

function audioParts(t) {
  let name = t && typeof t.name === "string" ? t.name.trim() : "";
  const lang = t && typeof t.lang === "string" ? t.lang.trim().toLowerCase() : "";
  let base = "";
  const m = LANG_BASE.exec(name);
  if (m) { base = m[1]; name = m[2]; } else if (LANG_NAME.test(name)) { base = name; name = ""; }
  const russian = /^(?:ru|rus|russian)$/.test(lang) || /^русск/i.test(base) || (!base && !lang);
  let kind = "", author = [], source = [];
  for (const seg of name.split(/\s*[|;\/]\s*|\s+[-–—]\s+|\s*,\s*|\s*@\s*/)) {
    const words = seg.replace(/[()[\]]/g, " ").split(/\s+/).filter(Boolean).filter(w => !AUDIO_TECH.test(w));
    const text = words.join(" ").replace(/\b\d+\s*$/, "").trim();
    if (!text) continue;
    let k = AUDIO_KINDS.find(([re]) => re.test(text));
    let rest = "";
    if (!k) {
      // «MVO LostFilm»: тип первым словом, дальше — студия
      k = AUDIO_KINDS.find(([re]) => re.test(words[0]));
      if (k) rest = words.slice(1).join(" ");
    }
    if (k && !kind) kind = k[1];
    if (k) {
      if (rest) author.push(rest);
      continue;
    }
    if (words.every(w => AUDIO_SOURCE.test(w))) { source.push(text); continue; }
    author.push(text);
  }
  const head = russian ? "" : (base && !/^[a-z]{2,3}$/i.test(base) ? base : (lang ? lang.toUpperCase() : base));
  return { head, base, kind, author: author.join(", "), source: source.join(" "), raw: t && t.name };
}

/** Подписи озвучек списка: коротко, а совпавшие различает источник («Blu-ray EUR») или номер. */

/**
 * Подписи озвучек одного фильма: [{ name, language }] → строки. Совпавшие различает источник («Дубляж (Blu-ray EUR)»),
 * иначе номер («Дубляж 2»). Пустое — исходное имя.
 */
function audioDisplayNames(list) {
  const parts = (list || []).map(x => audioParts({ name: x && x.name, lang: x && x.language }));
  const label = p => [p.head, p.kind, p.author].filter(Boolean).join(" · ");
  const out = parts.map((p, i) => label(p) || p.base || String((list[i] && list[i].name) || "").trim());
  const count = new Map();
  for (const x of out) count.set(x, (count.get(x) || 0) + 1);
  const withSource = out.map((x, i) => (count.get(x) > 1 && parts[i].source ? `${x} (${parts[i].source})` : x));
  const again = new Map();
  for (const x of withSource) again.set(x, (again.get(x) || 0) + 1);
  const seen = new Map();
  return withSource.map(x => {
    if (!x || again.get(x) < 2) return x;
    const n = (seen.get(x) || 0) + 1;
    seen.set(x, n);
    return `${x} ${n}`;
  });
}

module.exports = { audioDisplayNames, audioParts };

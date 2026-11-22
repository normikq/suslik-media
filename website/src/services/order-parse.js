"use strict";
// Разбор запроса заказа без ИИ (docs/AI-ORDER.md §2.2): год, сезон, серии, пожелания озвучки и версии,
// остаток — названия для поиска. Запасной путь, когда ИИ выключен, исчерпал лимит или ответил ошибкой.
// hls.episodeOf сюда не годится: он разбирает имена файлов (S01E02), а не фразы.

const NB = "(?<![\\p{L}\\p{N}])";   // начало слова (кириллица тоже)
const NE = "(?![\\p{L}\\p{N}])";    // конец слова
const DASH = "\\s*[-–—]\\s*";
const LIST = `\\d{1,3}(?:(?:\\s*(?:[-–—]|,)\\s*|\\s+и\\s+)\\d{1,3})*`; // «5-10», «5, 6 и 8»
function rx(src) { return new RegExp(src, "iu"); }

/** Нижний регистр, ё→е, без знаков препинания, схлопнутые пробелы. */
function normTitle(s) {
  return String(s == null ? "" : s).toLowerCase().replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
}

const ORDINALS = { перв: 1, втор: 2, трет: 3, четверт: 4, четвёрт: 4, пят: 5, шест: 6, седьм: 7, восьм: 8, девят: 9, десят: 10 };

/** «5-10, 12 и 14» → [5..10, 12, 14] (не больше 300 серий). */
function expandList(text) {
  const out = [];
  for (const part of String(text).split(/\s*,\s*|\s+и\s+/u)) {
    const m = /^(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?$/.exec(part.trim());
    if (!m) continue;
    const a = +m[1], b = m[2] != null ? +m[2] : a;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    for (let i = lo; i <= hi && out.length < 300; i++) out.push(i);
  }
  return [...new Set(out)].filter(n => n > 0).sort((x, y) => x - y);
}
function range(a, b) { return expandList(`${a}-${b}`); }

// Каждое правило: регулярка и что достать из совпадения. Совпавший кусок вырезается из текста.
const EPISODE_RULES = [
  // s02e05-e10, s2e5, S02E05-10
  { re: rx(`${NB}s(\\d{1,2})\\s*e(\\d{1,3})(?:${DASH}e?(\\d{1,3}))?${NE}`), get: m => ({ season: +m[1], episodes: range(m[2], m[3] || m[2]) }) },
  // «с 5 по 10», «серии с 5-й по 10-ю», «с 5 по 10 серию»
  { re: rx(`${NB}(?:(?:сери\\p{L}*|эпизод\\p{L}*)\\s+)?с\\s+(\\d{1,3})(?:-?(?:й|ой|ю|ей))?\\s+по\\s+(\\d{1,3})(?:-?(?:ю|ую|й|ой|ее))?(?:\\s+(?:сери\\p{L}*|эпизод\\p{L}*))?${NE}`), get: m => ({ episodes: range(m[1], m[2]) }) },
  // «серии 5–10», «серия 3», «эпизоды 1, 2 и 4», «серии: 5-10»
  { re: rx(`${NB}(?:сери[яиюйе]|эпизод(?:ы|ов|а)?)\\s*:?\\s*(${LIST})${NE}`), get: m => ({ episodes: expandList(m[1]) }) },
  // «5-10 серии», «3 серия», «3-я серия», «5 и 6 серии»
  { re: rx(`${NB}(${LIST})(?:-?(?:я|ю|й|ая))?\\s*(?:сери[яиюйе]|эпизод\\p{L}*)${NE}`), get: m => ({ episodes: expandList(m[1]) }) }
];
const SEASON_RULES = [
  { re: rx(`${NB}(?:сезон|season)\\s*(?::|№)?\\s*(\\d{1,2})${NE}`), get: m => +m[1] },
  { re: rx(`${NB}(\\d{1,2})(?:-?(?:й|ой|ый|ий))?\\s*сезон\\p{L}*${NE}`), get: m => +m[1] },
  { re: rx(`${NB}(перв|втор|трет|четв[её]рт|пят|шест|седьм|восьм|девят|десят)\\p{L}*\\s+сезон\\p{L}*${NE}`), get: m => ORDINALS[m[1].toLowerCase().replace("ё", "е")] || ORDINALS[m[1].toLowerCase()] },
  { re: rx(`${NB}s(\\d{1,2})${NE}`), get: m => +m[1] }
];

// Пожелания озвучки. Порядок важен: сначала «с озвучкой <студия>», потом общие слова.
const AUDIO_KIND_WORDS = [
  { re: rx(`${NB}(?:(?:с|в|со)\\s+)?(?:дубляж\\p{L}*|дублированн\\p{L}*(?:\\s+перевод\\p{L}*)?)${NE}`), value: "дубляж" },
  { re: rx(`${NB}(?:(?:с|в|со)\\s+)?многоголос\\p{L}*(?:\\s+(?:перевод\\p{L}*|озвучк\\p{L}*))?${NE}`), value: "многоголосый" },
  { re: rx(`${NB}(?:(?:с|в|со)\\s+)?двухголос\\p{L}*(?:\\s+(?:перевод\\p{L}*|озвучк\\p{L}*))?${NE}`), value: "двухголосый" },
  { re: rx(`${NB}(?:(?:с|в|со)\\s+)?авторск\\p{L}*(?:\\s+(?:перевод\\p{L}*|озвучк\\p{L}*))?${NE}`), value: "авторский" },
  { re: rx(`${NB}(?:(?:с|в|со)\\s+)?субтитр\\p{L}*${NE}`), value: "субтитры" },
  { re: rx(`${NB}(?:(?:в|на)\\s+)?(?:оригинал\\p{L}*|английском|оригинальн\\p{L}*\\s+(?:язык\\p{L}*|озвучк\\p{L}*|звук\\p{L}*))${NE}|${NB}без\\s+перевода${NE}`), value: "оригинал" }
];
const AUDIO_STUDIO = rx(`${NB}(?:(?:с|в|со)\\s+)?(?:озвучк\\p{L}*|перевод\\p{L}*|студи\\p{L}*)\\s+(«[^»]{1,40}»|"[^"]{1,40}"|[\\p{L}\\p{N}][\\p{L}\\p{N}.\\-]*(?:\\s+(?:в|и)\\s+[\\p{L}\\p{N}][\\p{L}\\p{N}.\\-]*)?)`);
const EDITION_RULES = [
  { re: rx(`${NB}(?:режисс[её]рск\\p{L}*(?:\\s+(?:верси\\p{L}*|монтаж\\p{L}*))?|director'?s\\s+cut)${NE}`), value: "режиссёрская" },
  { re: rx(`${NB}(?:расширенн\\p{L}*(?:\\s+(?:верси\\p{L}*|издани\\p{L}*))?|extended(?:\\s+(?:cut|edition))?)${NE}`), value: "расширенная" },
  { re: rx(`${NB}(?:театральн\\p{L}*(?:\\s+(?:верси\\p{L}*|прокат\\p{L}*))?|theatrical(?:\\s+cut)?)${NE}`), value: "театральная" }
];
const SERIES_WORD = rx(`${NB}(?:сериал\\p{L}*|мультсериал\\p{L}*)${NE}`);
const MOVIE_WORD = rx(`${NB}(?:фильм\\p{L}*|мультфильм\\p{L}*|кино)${NE}`);
const STOP_WORDS = new RegExp(`${NB}(?:фильм\\p{L}*|сериал\\p{L}*|мультфильм\\p{L}*|мультсериал\\p{L}*|мульт|мультик\\p{L}*|аниме|дорам\\p{L}*|кино|хочу|хотим|посмотреть|смотреть|глянуть|найди|найдите|закажи|закажите|заказать|скачать|пожалуйста|плиз|please|в\\s+хорошем\\s+качестве)${NE}`, "giu");
// Качество, формат релиза и язык: к названию не относятся («Интерстеллар 1080p», «Аватар 2009 BDRip», «Джокер rus»)
const TECH_WORDS = new RegExp(`${NB}(?:(?:в|на)\\s+)?(?:\\d{3,4}\\s*[pрi]|[248]\\s*[kк]|uhd|ultra\\s*hd|full\\s*hd|fullhd|hd|sdr|hdr(?:10\\+?)?|dolby\\s*vision|dv|imax\\s*enhanced|` +
  `(?:480|576|720|1080|1440|2160)|bd\\s*-?\\s*rip|blu\\s*-?\\s*ray|bdremux|remux|web\\s*-?\\s*dl|web\\s*-?\\s*rip|hd\\s*-?\\s*rip|dvd\\s*-?\\s*rip|hdtv|hevc|avc|[hx]\\s*\\.?\\s*26[45]|` +
  `rus|russian|eng|english|ukr|на\\s+русском|по\\s*-?\\s*русски|(?:в\\s+)?(?:хорошем|лучшем|отличном|высоком|максимальном)\\s+качеств\\p{L}*|качеств\\p{L}*)${NE}`, "giu");
// Студия без слова «озвучка» («Дом Дракона 1 сезон HDRezka»): только узнаваемые имена — «Гоблин», «Netflix» бывают в названиях
const BARE_STUDIOS = [
  ["LostFilm", "lost\\s*film"], ["HDRezka", "hd\\s*rezka(?:\\s+studio)?"], ["OnWave", "on\\s*wave"], ["Кубик в Кубе", "кубик\\s+в\\s+кубе"],
  ["NewStudio", "new\\s*studio"], ["Jaskier", "jaskier"], ["AlexFilm", "alex\\s*film"], ["Amedia", "amedia"],
  ["Кураж-Бамбей", "кураж[\\s-]*бамбей"], ["TVShows", "tv\\s*shows"], ["Red Head Sound", "red\\s*head\\s*sound"],
  ["BaibaKo", "baibako"], ["ColdFilm", "cold\\s*film"], ["IdeaFilm", "idea\\s*film"], ["Novamedia", "novamedia"],
  ["SDI Media", "sdi\\s*media"], ["AniLibria", "anilibria"], ["AniDUB", "anidub"], ["Flarrow Films", "flarrow\\s*films?"]
].map(([name, src]) => ({ name, re: new RegExp(`${NB}(?:(?:с|в|со|от)\\s+)?${src}${NE}`, "iu") }));
// «корейский сериал», «японский мультфильм» — страна при слове «фильм/сериал», а не часть названия
const COUNTRY_KIND = new RegExp(`${NB}(?:корейск|японск|американск|российск|русск|советск|французск|британск|английск|турецк|индийск|китайск|испанск|немецк|итальянск)\\p{L}*\\s+(?=(?:фильм|сериал|мультфильм|мультсериал|мультик|аниме|дорам)\\p{L}*${NE})`, "giu");
const YEAR_RE = new RegExp(`${NB}(?:(?:в|за)\\s+)?((?:19|20)\\d{2})(?:\\s*(?:год\\p{L}*|г\\.?))?${NE}`, "giu");

function cut(text, m) { return text.slice(0, m.index) + " " + text.slice(m.index + m[0].length); }

/**
 * Разбор фразы пользователя без ИИ.
 * → { kind, titles, year, season, episodes, audio, edition, hints:null, confidence:0.3 }
 */
function parseQuery(input) {
  let text = String(input == null ? "" : input).replace(/\s+/g, " ").trim().slice(0, 300);
  let season = null, episodes = null, edition = null;
  const audio = [];

  for (const rule of EPISODE_RULES) {
    let m;
    while ((m = rule.re.exec(text))) {
      const got = rule.get(m);
      if (got.season != null && season == null) season = got.season;
      if (got.episodes && got.episodes.length) episodes = [...new Set([...(episodes || []), ...got.episodes])].sort((a, b) => a - b);
      text = cut(text, m);
    }
  }
  for (const rule of SEASON_RULES) {
    let m;
    while ((m = rule.re.exec(text))) {
      const v = rule.get(m);
      if (season == null && v) season = v;
      text = cut(text, m);
    }
  }

  text = text.replace(TECH_WORDS, " ").replace(COUNTRY_KIND, " ");
  let m;
  while ((m = AUDIO_STUDIO.exec(text))) {
    let name = m[1].replace(/^[«"]|[»"]$/g, "").trim();
    let end = m.index + m[0].length;
    // студия из нескольких слов («Red Head Sound», «Кураж Бамбей»): ещё до двух слов латиницей или с заглавной
    if (!/^[«"]/.test(m[1])) {
      for (let k = 0; k < 2; k++) {
        const w = /^\s+([A-Za-z][\w.\-]*|[А-ЯЁ][\p{L}\p{N}.\-]*)(?![\p{L}\p{N}])/u.exec(text.slice(end));
        if (!w) break;
        name += " " + w[1];
        end += w[0].length;
      }
    }
    const kindWord = AUDIO_KIND_WORDS.find(k => k.re.test(name));
    audio.push(kindWord ? kindWord.value : name);
    text = text.slice(0, m.index) + " " + text.slice(end);
  }
  for (const st of BARE_STUDIOS) {
    if ((m = st.re.exec(text))) { audio.push(st.name); text = cut(text, m); }
  }
  for (const rule of AUDIO_KIND_WORDS) {
    while ((m = rule.re.exec(text))) { audio.push(rule.value); text = cut(text, m); }
  }
  for (const rule of EDITION_RULES) {
    while ((m = rule.re.exec(text))) { if (!edition) edition = rule.value; text = cut(text, m); }
  }

  text = text.replace(/[()[\]{}]/g, " ");
  const kindText = text;
  // Год: последний из найденных; если кроме года ничего нет («1917») — это название.
  const years = [...text.matchAll(YEAR_RE)];
  let year = null;
  if (years.length) {
    const last = years[years.length - 1];
    const rest = cut(text, last).replace(STOP_WORDS, " ");
    if (normTitle(rest)) { year = +last[1]; text = cut(text, last); }
  }

  const rest = text.replace(STOP_WORDS, " ").replace(/\s+/g, " ")
    .replace(/^[\s,.;:!?\-–—]+/u, "")
    .replace(/(?:[\s,.;:!?\-–—]+|\s+(?:с|в|и|на|по|со|от|из|про))+$/iu, "").trim();
  const titles = [...new Set(rest.split(/\s+\/\s+/).map(s => s.trim()).filter(s => normTitle(s)))];

  const kind = season != null || episodes || SERIES_WORD.test(kindText) ? "series" : MOVIE_WORD.test(kindText) ? "movie" : "unknown";
  return { kind, titles, year, season, episodes, audio: [...new Set(audio)], edition, hints: null, confidence: 0.3 };
}

module.exports = { parseQuery, normTitle, expandList };

"use strict";

// Строение раздачи для карточки сайта (docs/HLS.md §21): сериал, сборник или фильм и номера серий.
// Считается по ВСЕМ файлам раздачи, показываются потом только готовые: иначе одна готовая серия — «фильм», а серии
// 1, 2, 7 — «сборник» с номерами 1, 2, 3. Основа — общие правила медиатеки (public/library-model.js, они же в Kotlin,
// C++ и Tizen); уточнения ниже — только слой сайта, общие правила и hls.episodeOf (ключи переиспользования) не меняют:
//   - явный номер (S01E03, 1x03, «2 сезон 3 серия», S02/03.mkv) главнее порядкового, в том числе у одной серии;
//   - «Название 2 - 03» — 2 сезон (2…9 и не «Part 2», «No 8», «Часть 2»);
//   - «[Группа] Название - 03» и неполный список старой раздачи с «- 03» — сериал;
//   - короткий сезон и единственная серия с номером («Show - 01», «01», «1 серия», «Ep 01») — сериал (episode-name.js);
//   - серия, записанная заказом (f.ep), и принятый ответ ИИ — как сказано.

const L = require("../../public/library-model.js");
const hls = require("./hls");
const { markOf, numbersOf, withoutCounter } = require("./episode-name");

const EXTRA_DIR = /(?:^|\/)(?:extras?|bonus(?:es)?|featurettes?|behind[ ._-]?the[ ._-]?scenes|trailers?|бонус[^/]*|допы|доп[ ._][^/]*)\//i;
const EXTRA_NAME = /(?:^|[^\p{L}])(?:trailer|трейлер|bonus|бонус|featurette|making[ ._-]of|creditless|nc(?:op|ed)\d*|intro|заставка)(?=[^\p{L}]|$)/iu;
// «Title - 03 [1080p]», «[Group] Title - 03v2»: группа, название, номер
const NUMBERED = /^((?:\s*\[[^\]]*\][\s._]*)*)(.+?)[\s._]+[-–—][\s._]+(\d{2,4})(?:v\d)?(?=$|[\s._[(])/u;
const TITLE_N = /^(.*\p{L}.*?)[\s._]+([2-9])$/u;
// число после этих слов — не сезон
const NOT_SEASON = /(?:^|[^\p{L}])(?:no|№|part|часть|vol|volume|том|movie|фильм|film|chapter|глава|episode|эпизод|ep|серия|ova|type|mark)[\s._]*$/iu;
const EP_WORD = /(?:^|[\s._[-])(?:ep|серия)[\s._-]*(\d{1,3})(?!\d)/i;

const base = p => String(p).replace(/\\/g, "/").split("/").pop();
const stem = p => base(p).replace(/\.[a-z0-9]{1,6}$/i, "");
const isExtra = p => EXTRA_DIR.test(String(p).replace(/\\/g, "/")) || EXTRA_NAME.test(stem(p));

/** Последняя серия файла из двух-трёх серий («S01E01E02», «S01E01-E02», «S01E01-02») или null. */
function doubleEnd(p, first) {
  const m = /s\d{1,2}[\s._-]*e(\d{1,3})(?:[\s._]?[-–][\s._]?e?|[\s._]?e)(\d{1,3})(?![0-9pi])/i.exec(base(p));
  if (!m || Number(m[1]) !== Number(first)) return null;
  const end = Number(m[2]);
  return end > Number(first) && end - Number(first) < 4 ? end : null;
}

/** Явная серия в пути: { s, e, end } или null. */
function explicitOf(p) {
  const code = /^S(\d+)E(\d+)$/.exec(hls.episodeOf(p) || "");
  if (code) return { s: Number(code[1]), e: Number(code[2]), end: doubleEnd(p, code[2]) };
  const dir = L.seasonOf(p);
  if (dir === null) return null;
  const one = /^\s*(\d{1,4})(?=[ ._-]|$)/.exec(stem(p)); // S02/03.mkv
  if (one) return { s: dir, e: Number(one[1]), end: null };
  return null;
}

/** «[Group] Title 2 - 03» → { group, title, n (сезон из названия или null), e }. */
function numberedOf(p) {
  const m = NUMBERED.exec(stem(p));
  if (!m) return null;
  const title = m[2].trim();
  const t = TITLE_N.exec(title);
  return {
    group: !!m[1].trim(),
    title: title.toLowerCase(),
    n: t && !NOT_SEASON.test(t[1]) ? Number(t[2]) : null,
    e: Number(m[3])
  };
}

/** Общее название и сезон у пронумерованных файлов; не у всех или номера повторяются → null. */
function commonNumbering(paths) {
  const list = paths.map(numberedOf);
  if (!list.length || !list.every(Boolean)) return null;
  if (list.some(x => x.title !== list[0].title)) return null;
  if (new Set(list.map(x => x.e)).size !== list.length) return null;
  return { group: list[0].group, n: list[0].n, items: list };
}

/**
 * season — сезон, закреплённый за раздачей в записи сериала (§21.6): сериям, у которых он не назван.
 * files — видео раздачи [{ p, s, ep?: [сезон, серия] }]; partial — полного списка раздачи не было (восстановлена по
 * ассетам); ai — принятый ответ ИИ или null.
 * → { type: "series" | "collection" | "movie" | "none", at: Map(p → { s, e, end, title, sure }) } — sure: сезон назван
 *   (файлом, папкой, раздачей, заказом, ИИ), а не взят по умолчанию. В at только основные видео: у фильма — он один.
 */
function layoutOf({ name = "", files = [], partial = false, ai = null, season = null } = {}) {
  const at = new Map();
  if (!files.length) return { type: "none", at };
  // модель не знает .wmv и .mpg — для разбора они как .mkv
  const all = files.map(f => ({ p: f.p, path: L.VIDEO_EXT.test(f.p) ? f.p : f.p.replace(/\.[a-z0-9]+$/i, ".mkv"), size: f.s || 0, type: "file" }));
  const model = { name, files: all, ...(ai ? { aiTitle: ai } : {}) };
  const pl = L.buildPlaylist(model);
  let type = pl.type === "series" ? (L.isCollection(pl, model) ? "collection" : "series") : pl.type;
  const named = L.nameSeason(name);
  const kindByAi = !!(ai && ai.kind);

  if (pl.type === "series") {
    for (const s of pl.seasons) {
      for (const it of s.items) {
        at.set(it.file.p, {
          s: it.season, e: it.episode, end: null,
          title: type === "collection" ? it.title || L.escapeTitle(base(it.file.p)) : null,
          sure: type === "series" && (named !== null || L.seasonOf(it.file.p) !== null)
        });
      }
    }
  } else if (pl.type === "movie" && pl.file) {
    at.set(pl.file.p, { s: null, e: null, end: null, title: null, sure: false });
  }

  if (!kindByAi) {
    let main = all.filter(f => !isExtra(f.p));
    if (!main.length) main = all;
    const codes = new Map();
    for (const f of all) {
      const c = explicitOf(f.p);
      if (c) codes.set(f.p, c);
    }
    const asSeries = entries => {
      type = "series";
      at.clear();
      for (const [p, v] of entries) at.set(p, { end: null, title: null, ...v });
    };
    if (type === "series") {
      if (codes.size) {
        const taken = new Set([...codes.values()].map(c => `${c.s}:${c.e}`));
        for (const [p, h] of [...at]) {
          if (!codes.has(p) && (isExtra(p) || taken.has(`${h.s}:${h.e}`))) at.delete(p); // бонус — в «другие видео»
        }
        for (const [p, c] of codes) at.set(p, { ...c, title: null, sure: true });
      } else {
        for (const p of [...at.keys()]) if (isExtra(p) && main.some(f => f.p !== p)) at.delete(p);
      }
    } else {
      const strong = L.namedCollection(model, main);
      const largest = Math.max(0, ...main.map(f => f.size));
      // мелкий ролик рядом с единственной серией или фильмом типа не решает
      const body = largest ? main.filter(f => f.size >= largest / 4 || codes.has(f.p)) : main;
      const num = strong ? null : commonNumbering(body.map(f => f.p));
      const short = strong ? null : numbersOf(body.map(f => f.p));
      if (!strong && body.length && body.every(f => codes.has(f.p))) {
        asSeries([...codes].map(([p, c]) => [p, { ...c, sure: true }]));
      } else if (num && (num.group || num.n || partial)) {
        asSeries(body.map((f, i) => [f.p, { s: num.n || named || 1, e: num.items[i].e, sure: !!(num.n || named) }]));
      } else if (short) {
        asSeries(body.map((f, i) => [f.p, { s: named || 1, e: short[i], sure: named !== null }]));
      } else if (!strong && partial) {
        const eps = body.map(f => EP_WORD.exec(stem(f.p)));
        if (eps.length && eps.every(Boolean) && new Set(eps.map(m => Number(m[1]))).size === eps.length) {
          asSeries(body.map((f, i) => [f.p, { s: named || 1, e: Number(eps[i][1]), sure: named !== null }]));
        }
      }
    }
    if (type === "series" && at.size && [...at.values()].every(h => !h.sure)) {
      const num = commonNumbering([...at.keys()]);
      if (num && num.n) for (const h of at.values()) Object.assign(h, { s: num.n, sure: true });
    }
    const ordered = files.filter(f => Array.isArray(f.ep));
    if (ordered.length) {
      if (type !== "series") asSeries([]);
      for (const f of ordered) {
        at.set(f.p, { s: f.ep[0], e: f.ep[1], end: at.get(f.p)?.end ?? doubleEnd(f.p, f.ep[1]), title: null, sure: true });
      }
      const seasons = new Set(ordered.map(f => f.ep[0]));
      if (seasons.size === 1) {
        for (const h of at.values()) if (!h.sure) Object.assign(h, { s: ordered[0].ep[0], sure: true });
      }
    }
  }

  // сезон от ИИ — как applyAiTitle на странице: только когда сезон один
  if (type === "series" && ai && ai.season > 0 && new Set([...at.values()].map(h => h.s)).size === 1) {
    for (const h of at.values()) Object.assign(h, { s: ai.season, sure: true });
  }
  if (type === "series" && season !== null) {
    for (const h of at.values()) if (!h.sure) Object.assign(h, { s: season, sure: true });
  }
  return { type, at };
}

/** Ключи названия раздачи для сравнения сериалов: из имени раздачи и из имён файлов до номера серии. */
function titleKeys(name, paths) {
  const out = new Set();
  const add = s => {
    const k = L.titleKey(L.escapeTitle(String(s || "").replace(/^(?:\s*\[[^\]]*\])+/, "").replace(/[._]+/g, " ")));
    if (k && /\p{L}/u.test(k)) out.add(k);
  };
  add(name);
  add(withoutCounter(name));
  for (const p of paths) {
    const mark = markOf(p);
    if (mark && mark.title) add(mark.title);
    const s = stem(p);
    const m = /^(.+?)[\s._[(-]+(?:s\d{1,2}[\s._-]*e\d|\d{1,2}x\d{2}|season|сезон|(?:ep|episode|серия)[\s._-]*\d|\d{1,2}[\s._-]*сезон)/i.exec(s);
    const n = m ? null : numberedOf(p);
    if (m) add(m[1]);
    else if (n) add(n.title);
  }
  return out;
}

module.exports = { layoutOf, explicitOf, doubleEnd, isExtra, titleKeys };

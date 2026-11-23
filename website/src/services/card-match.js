"use strict";

// Обновлённая раздача — та же версия или другая (docs/HLS.md §21.4). Чистые правила, без данных и сети.
// Основа — только отпечаток содержимого (§7): размер, имя и номер лишь выбирают, что сверять. Неоднозначно → не склеивать.
//
// Сторона сравнения: { type, files: [{ p, fps: Set, ready, n, at: { s, e, end, sure } }], titles: Set, edition, tmdb }
//   n — номер в имени файла, даже если по одному файлу это ещё не сериал («Show - 12»).
//   files — основные видео (без бонусов): у раздачи — её файлы, у карточки — её места серий со всеми отпечатками.

const episodic = side => side.type === "series";

const anyOf = (a, b) => {
  for (const x of a) if (b.has(x)) return true;
  return false;
};

function seasonsOf(side) {
  const all = [];
  const regular = [];
  for (const f of side.files) {
    if (f.at && f.at.sure) {
      all.push(f.at.s);
      if (f.at.s > 0) regular.push(f.at.s);
    }
  }
  return new Set(regular.length ? regular : all);
}

const within = (p, q) => {
  for (const s of p) if (!q.has(s)) return false;
  return true;
};

/** Сезоны сторон совместимы: те же; сторона без названного сезона подходит односезонной; набор и его часть — тоже. */
function seasonsFit(a, b, x = null, y = null) {
  if (!episodic(a) || !episodic(b)) return true;
  x ||= seasonsOf(a);
  y ||= seasonsOf(b);
  if (!x.size || !y.size) return Math.max(x.size, y.size) <= 1;
  if (within(x, y) && within(y, x)) return true;
  return (y.size > 1 && within(x, y)) || (x.size > 1 && within(y, x));
}

/** Ключ серии; loose — сезон у сторон один и назван не у обеих, сравнивается только номер. */
function episodeKey(at, loose) {
  if (!at || !Number.isFinite(at.e)) return null;
  return `${loose ? "*" : at.s}:${at.e}-${at.end || at.e}`;
}

function looseSeason(a, b, sa = null, sb = null) {
  const one = side => {
    let seen = null;
    for (const f of side.files) {
      if (f.at && Number.isFinite(f.at.e)) {
        if (seen === null) seen = f.at.s;
        else if (seen !== f.at.s) return false;
      }
    }
    return true;
  };
  return one(a) && one(b) && (!(sa || seasonsOf(a)).size || !(sb || seasonsOf(b)).size);
}

/** single — одиночный файл, series — сериал, где он стал серией с тем же номером. */
function grown(single, series, one, episode, seriesSeasons = null) {
  return single.type === "movie" && single.files.length === 1 && episodic(series) && (seriesSeasons || seasonsOf(series)).size <= 1 &&
    Number.isFinite(one.n) && !!episode.at && episode.at.e === one.n;
}

/**
 * Раздача release — та же версия, что карточка card? → { reason, matched, compared } или null.
 * «Старые» — места карточки, которые уже играют (если таких нет — с известным отпечатком).
 *   same_files  — совпали все старые файлы или все файлы раздачи (меньше серий, чем было), не меньше двух;
 *   same_file   — единственное совпавшее: фильм из одного видео у обеих сторон либо та же серия того же сериала;
 *   most_files  — заменена часть: совпало больше половины общих серий, тот же сериал, сезон, номера и монтаж.
 */
function decide(release, card) {
  const ready = card.files.filter(f => f.ready);
  const old = ready.length ? ready : card.files.filter(f => f.fps.size);
  if (!old.length || !release.files.length) return null;

  const fpToOld = new Map();
  for (let i = 0; i < old.length; i++) {
    const x = old[i];
    for (const fp of x.fps) {
      let list = fpToOld.get(fp);
      if (!list) fpToOld.set(fp, (list = []));
      list.push({ item: x, idx: i });
    }
  }

  const pairs = [];
  const used = new Set();
  for (const b of release.files) {
    if (!b.fps.size) continue;
    let bestA = null;
    let bestIdx = Infinity;
    for (const fp of b.fps) {
      const list = fpToOld.get(fp);
      if (!list) continue;
      for (const cand of list) {
        if (cand.idx >= bestIdx) break;
        if (!used.has(cand.item)) {
          bestA = cand.item;
          bestIdx = cand.idx;
          break;
        }
      }
    }
    if (!bestA) continue;
    used.add(bestA);
    pairs.push([bestA, b]);
  }
  const n = pairs.length;
  if (!n) return null;
  const relSeasons = seasonsOf(release);
  const cardSeasons = seasonsOf(card);
  if (!seasonsFit(release, card, relSeasons, cardSeasons)) return null;

  const bothEpisodic = episodic(release) && episodic(card);
  const loose = looseSeason(release, card, relSeasons, cardSeasons);
  const key = f => episodeKey(f.at, loose);
  const sameNumbers = bothEpisodic && pairs.every(([a, b]) => key(a) && key(a) === key(b));
  const sameWork = anyOf(release.titles, card.titles) || (!!release.tmdb && release.tmdb === card.tmdb);
  const sameEdition = release.edition === card.edition;
  const keys = new Set(release.files.map(key).filter(Boolean));
  const compared = bothEpisodic ? old.filter(a => used.has(a) || keys.has(key(a))).length : old.length;
  const result = reason => ({ reason, matched: n, compared });

  if (n === 1) {
    if (release.type === "movie" && card.type === "movie" && release.files.length === 1 && card.files.length === 1) {
      return result("same_file");
    }
    // раздача выросла: один файл с номером N стал серией N того же сериала
    if (sameWork && sameEdition && (grown(card, release, pairs[0][0], pairs[0][1], relSeasons) || grown(release, card, pairs[0][1], pairs[0][0], cardSeasons))) {
      return result("same_file");
    }
    // одно совпавшее видео (заставка, бонус, фильм внутри сборника) разные произведения не склеивает
    return bothEpisodic && sameNumbers && sameWork && sameEdition && compared === 1 ? result("same_file") : null;
  }
  if (n === old.length || n === release.files.length) {
    if (!bothEpisodic || sameNumbers || sameWork) return result("same_files");
  }
  // запись из нескольких сезонов: совпали все её старые серии того сезона, о котором раздача
  if (bothEpisodic && sameNumbers && cardSeasons.size > 1) {
    const there = old.filter(a => a.at && relSeasons.has(a.at.s));
    if (there.length && there.every(a => used.has(a))) return result("same_files");
  }
  if (bothEpisodic && sameNumbers && sameWork && sameEdition && n * 2 > compared) return result("most_files");
  return null;
}

module.exports = { decide, episodeKey, looseSeason, seasonsFit };

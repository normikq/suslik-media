"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  parseReleaseTitle,
  parseRutrackerTopic,
  matchFilm,
  scoreCandidate,
  find,
  reasonText,
  phrasesFor,
  normTitle
} = require("../src/services/order-search");

const GB = 1024 ** 3;
const film = {
  type: "movie",
  id: 45958,
  title: "Бьютифул",
  original: "Biutiful",
  year: 2010,
  runtime_min: 148,
  directors: ["Alejandro González Iñárritu"]
};
const tv = {
  type: "tv",
  id: 1396,
  title: "Во все тяжкие",
  original: "Breaking Bad",
  year: 2008,
  runtime_min: 47,
  season_episodes: 7,
  directors: []
};
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const kinds = p => p.audio.map(a => a.kind);

const RT_TITLE = "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, BDRip 1080p] Dub + MVO + Original + Sub";
const KZ_TITLE = "Бьютифул / Biutiful / 2010 / ДБ, СТ / BDRip (1080p)";

describe("parseReleaseTitle", () => {
  it("разбирает формат RuTracker для фильма", () => {
    const p = parseReleaseTitle(RT_TITLE);
    assert.deepEqual(p.titles, ["Бьютифул", "Biutiful"]);
    assert.equal(p.director, "Алехандро Гонсалес Иньярриту");
    assert.equal(p.year, 2010);
    assert.equal(p.source, "BDRip");
    assert.equal(p.res, "1080p");
    assert.deepEqual(kinds(p), ["dub", "mvo", "original", "sub"]);
  });

  it("разбирает формат Kinozal", () => {
    const p = parseReleaseTitle(KZ_TITLE);
    assert.equal(p.year, 2010);
    assert.deepEqual(kinds(p), ["dub", "sub"]);
  });

  it("разбирает формат Rutor", () => {
    const p = parseReleaseTitle("Бьютифул / Biutiful (2010) BDRip 1080p от HDClub | D, P");
    assert.deepEqual(kinds(p), ["dub", "mvo"]);
  });

  it("разбирает сериал в формате RuTracker", () => {
    const p = parseReleaseTitle("Во все тяжкие / Breaking Bad / Сезон: 1 / Серии: 1-7 из 7 (Винс Гиллиган) [2008, США, драма, BDRip 1080p] MVO (LostFilm) + Original");
    assert.equal(p.season, 1);
    assert.deepEqual(p.episodes, { from: 1, to: 7, total: 7 });
    assert.ok(p.audio.some(a => a.kind === "mvo" && a.name === "LostFilm"));
  });

  it("разбирает сериал в формате Kinozal", () => {
    const p = parseReleaseTitle("Во все тяжкие (1-8 серии из 8) / Breaking Bad / 2008 / ПМ (LostFilm) / WEB-DL (1080p)");
    assert.deepEqual(p.episodes, { from: 1, to: 8, total: 8 });
    assert.equal(p.source, "WEB-DL");
  });

  it("разбирает сезон S02 и студии/авторские озвучки", () => {
    const p = parseReleaseTitle("Ведьмак / The Witcher / S02 / 2021 / ПМ (HDRezka Studio), AVO (Гаврилов) / WEB-DLRip");
    assert.equal(p.season, 2);
    assert.ok(p.audio.some(a => a.kind === "mvo" && a.name === "HDRezka"));
    assert.ok(p.audio.some(a => a.kind === "avo" && a.name === "Гаврилов"));
  });

  it("определяет UHD BDRemux, HDR10 и Dolby Vision", () => {
    const p = parseReleaseTitle("Дюна / Dune (Дени Вильнёв) [2021, США, фантастика, UHD BDRemux 2160p, HDR10, Dolby Vision] Dub + Original");
    assert.equal(p.source, "Remux");
    assert.equal(p.res, "2160p");
    assert.equal(p.hdr, true);
    assert.equal(p.dv, true);
  });
});

describe("parseRutrackerTopic", () => {
  it("извлекает видео, аудио и субтитры из HTML", () => {
    const res = parseRutrackerTopic(
      "<span>Видео: HEVC, 1920x1080, 23.976 fps, 6 500 kbps, 10 bit, HDR10</span><br>" +
      "Аудио 1: Русский, AC3 | Дубляж<br>" +
      "Аудио 2: Русский | MVO | LostFilm<br>" +
      "Аудио 3: Английский<br>" +
      "Субтитры: русские"
    );
    assert.deepEqual(res.video, {
      codec: "HEVC",
      width: 1920,
      height: 1080,
      fps: 23.976,
      kbps: 6500,
      bit10: true,
      hdr: "HDR10"
    });
    assert.deepEqual(res.audio, [
      { kind: "dub" },
      { kind: "mvo", name: "LostFilm" },
      { kind: "original" },
      { kind: "sub" }
    ]);
    assert.equal(res.mediainfo, true);
  });

  it("возвращает null для текста без MediaInfo", () => {
    assert.equal(parseRutrackerTopic("<p>Просто текст</p>"), null);
  });
});

describe("matchFilm", () => {
  it("подтверждает точное совпадение с режиссёром", () => {
    const m = matchFilm(parseReleaseTitle(RT_TITLE), film);
    assert.equal(m.ok, true);
    assert.equal(m.director, "match");
  });

  it("понижает уверенность при другом режиссёре (ремейк)", () => {
    const first = matchFilm(parseReleaseTitle(RT_TITLE), film);
    const remake = matchFilm(parseReleaseTitle("Бьютифул / Biutiful (Иван Петров) [2010, Россия, драма, WEB-DL 1080p] MVO"), film);
    assert.equal(remake.ok, true);
    assert.equal(remake.director, "mismatch");
    assert.ok(remake.confidence < first.confidence);
  });

  it("отклоняет другой год, но допускает +/- 1 год", () => {
    const bad = matchFilm(parseReleaseTitle("Бьютифул / Biutiful / 2014 / ДБ / BDRip (1080p)"), film);
    assert.equal(bad.ok, false);
    assert.match(bad.why, /год/);

    const near = matchFilm(parseReleaseTitle("Бьютифул / Biutiful / 2011 / ДБ / BDRip (1080p)"), film);
    assert.equal(near.ok, true);
  });

  it("допускает опечатки, но не путает короткие названия", () => {
    const typo = matchFilm(parseReleaseTitle("Бьютифкл / Biutifel / 2010 / ДБ / BDRip (1080p)"), { ...film, original: null });
    assert.equal(typo.ok, true);

    const diff = matchFilm(parseReleaseTitle("Брут / Brut / 2010 / ДБ / BDRip"), { type: "movie", title: "Брат", original: null, year: 2010 });
    assert.equal(diff.ok, false);
  });

  it("сопоставляет транслит", () => {
    const m = matchFilm(parseReleaseTitle("Byutiful (2010) WEB-DL 1080p"), { type: "movie", title: "Бьютифул", original: null, year: 2010 });
    assert.equal(m.ok, true);
  });
});

describe("scoreCandidate", () => {
  const score = (cand, f = film, want = {}, weights = undefined) =>
    scoreCandidate(cand, f, want, weights, { maxGb: 40 });

  it("формирует причины для хорошего 1080p WEB-DL", () => {
    const s = score({ title: "Бьютифул / Biutiful / 2010 / ДБ / WEB-DL (1080p)", size: 8 * GB, seeders: 48 }, film, { audio: [] });
    assert.equal(s.rejected, null);
    assert.ok(s.reasons.includes("есть дубляж"));
    assert.ok(s.reasons.includes("1080p без HDR"));
    assert.ok(s.reasons.includes("48 сидов"));
  });

  it("предпочитает лёгкий BDRip 1080p тяжёлому 4K Remux", () => {
    const bd = score({ title: RT_TITLE, size: 8 * GB, seeders: 48 });
    const remux = score({
      title: "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, BDRemux 2160p, HDR10, Dolby Vision] Dub",
      size: 35 * GB,
      seeders: 48
    });
    assert.ok(bd.score > remux.score);
  });

  it("отбрасывает экранки и раздачи больше 40 ГБ", () => {
    const cam = score({ title: "Бьютифул / Biutiful (2010) CAMRip | D", size: 2 * GB, seeders: 10 });
    assert.match(cam.rejected, /экранка/);

    const big = score({ title: "Бьютифул / Biutiful [2010, BDRemux 2160p] Dub", size: 61 * GB, seeders: 20 });
    assert.match(big.rejected, /40 ГБ/);
    assert.equal(big.short, "61 ГБ");
  });

  it("отбрасывает 0 сидов, если раздача не в библиотеке", () => {
    const dead = score({ title: RT_TITLE, size: 8 * GB, seeders: 0 });
    assert.equal(dead.rejected, "нет сидов");

    const lib = score({ title: RT_TITLE, size: 8 * GB, seeders: 0, in_library: true });
    assert.equal(lib.rejected, null);
  });

  it("учитывает нужную озвучку и пользовательские веса", () => {
    const onwave = score({ title: "Бьютифул / Biutiful (2010) WEB-DL 1080p | MVO (OnWave)", size: 8 * GB, seeders: 20 }, film, { audio: ["OnWave"] });
    const lost = score({ title: "Бьютифул / Biutiful (2010) WEB-DL 1080p | MVO (LostFilm)", size: 8 * GB, seeders: 20 }, film, { audio: ["OnWave"] });
    assert.ok(onwave.score > lost.score);

    const cand = { title: RT_TITLE, size: 8 * GB, seeders: 20 };
    assert.equal(score(cand, film, {}, { res_1080: 0 }).score, score(cand, film, {}).score - 300);
  });

  it("проверяет сезон и серии для сериалов", () => {
    const t = "Во все тяжкие / Breaking Bad / Сезон: 1 / Серии: 1-7 из 7 [2008, США, драма, BDRip 1080p] MVO (LostFilm)";
    assert.equal(score({ title: t, size: 10 * GB, seeders: 20 }, tv, { season: 1, episodes: [5, 6] }).rejected, null);
    assert.match(score({ title: t, size: 10 * GB, seeders: 20 }, tv, { season: 2 }).rejected, /сезон/);

    const inc = "Во все тяжкие / Breaking Bad / Сезон: 1 / Серии: 1-7 из 10 [2008, США, драма, BDRip 1080p] MVO (LostFilm)";
    assert.match(score({ title: inc, size: 10 * GB, seeders: 20 }, tv, { season: 1, episodes: [8, 9] }).rejected, /нет серий/);
  });
});

describe("reasonText и phrasesFor", () => {
  it("форматирует reasonText", () => {
    const txt = reasonText(
      { reasons: ["есть дубляж", "1080p без HDR", "48 сидов"] },
      [{ reason: "больше 40 ГБ — 61 ГБ", short: "61 ГБ", label: "ремукс 4K" }]
    );
    assert.equal(txt, "есть дубляж, 1080p без HDR, 48 сидов; ремукс 4K отброшен — 61 ГБ");
  });

  it("генерирует до 4 уникальных поисковых фраз", () => {
    const pf = phrasesFor(film, {});
    assert.ok(pf.length <= 4);
    assert.equal(new Set(pf.map(normTitle)).size, pf.length);
    assert.ok(pf.includes("Biutiful 2010"));

    const ptv = phrasesFor(tv, { season: 2 });
    assert.ok(ptv.includes("Во все тяжкие сезон 2"));
    assert.ok(ptv.includes("Breaking Bad S02"));
  });
});

describe("find", () => {
  const prov = (ok = true) => [
    { name: "RuTracker", ok, count: 1, ms: 5 },
    { name: "Kinozal", ok, count: 1, ms: 5 }
  ];
  const row = (o) => ({ id: "x", size: 8 * GB, seeders: 10, provider: "RuTracker", infoHash: null, magnet: null, ...o });
  const BD = "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, BDRip 1080p] Dub + Original";
  const KZ = KZ_TITLE;
  const baseOpts = (extra) => ({ providersList: ["rutracker", "kinozal"], deadlineMs: 500, resolveLazy: async () => null, ...extra });

  it("(a) склеивает дубликаты по infoHash и формирует label", async () => {
    const res = await find(film, {}, baseOpts({
      search: async () => ({
        results: [
          row({ id: "1", title: BD, infoHash: H1, seeders: 5 }),
          row({ id: "2", title: KZ, provider: "Kinozal", infoHash: H1, seeders: 30 })
        ],
        providers: prov()
      })
    }));
    assert.equal(res.candidates.length, 1);
    const c = res.candidates[0];
    assert.equal(c.seeders, 30);
    assert.ok(c.sources.includes("RuTracker"));
    assert.ok(c.sources.includes("Kinozal"));
    assert.equal(c.infoHash, H1);
    assert.ok(c.label.includes("BDRip 1080p"));
    assert.ok(c.label.includes("ГБ"));
    assert.equal(c.eta_s, null);
    assert.equal(c.cached, false);
  });

  it("(b) догружает ленивый magnet через resolveLazy", async () => {
    const seen = [];
    const res = await find(film, {}, baseOpts({
      search: async () => ({
        results: [
          row({ id: "r1", title: BD, seeders: 5 }),
          row({ id: "k1", title: KZ, provider: "Kinozal", infoHash: H1, seeders: 30 })
        ],
        providers: prov()
      }),
      resolveLazy: async (c) => {
        seen.push(c);
        return { magnet: "magnet:?xt=urn:btih:" + H1, infoHash: H1 };
      }
    }));
    assert.ok(seen.some(c => c.result_id === "r1"));
    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0].infoHash, H1);
  });

  it("(c) ограничивает параллельность поиска и передаёт список провайдеров", async () => {
    let active = 0, maxActive = 0, calls = 0;
    const optsSeen = [];
    await find(film, {}, baseOpts({
      search: async (_q, o) => {
        calls++;
        optsSeen.push(o);
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise(r => setTimeout(r, 20));
        active--;
        return { results: [], providers: prov() };
      }
    }));
    assert.ok(calls <= 4);
    assert.ok(maxActive <= 2);
    for (const o of optsSeen) assert.deepEqual(o.providers, ["rutracker", "kinozal"]);
  });

  it("(d0) зависший трекер не отнимает ответы остальных", async () => {
    const t0 = Date.now();
    const res = await find(film, {}, baseOpts({
      providersList: ["rutracker", "kinozal", "rutor"],
      deadlineMs: 1000,
      // как search.js: ответ трекера — сразу через onProvider, весь ответ — когда ответят все (Rutor молчит дольше срока)
      search: (_q, o) => {
        setTimeout(() => o.onProvider({ results: [row({ id: "r1", title: BD, infoHash: H1 })], providers: [{ name: "RuTracker", ok: true, count: 1, ms: 5 }] }), 20);
        setTimeout(() => o.onProvider({ results: [], providers: [{ name: "Kinozal", ok: true, count: 0, ms: 5 }] }), 30);
        return new Promise(r => setTimeout(() => r({ results: [], providers: [] }), 5000).unref());
      }
    }));
    assert.ok(Date.now() - t0 < 1500);
    assert.equal(res.candidates.length, 1);
    assert.equal(res.allFailed, false);
    const rutor = res.providers.find(p => /rutor/i.test(p.name));
    assert.equal(rutor.ok, false);
    assert.equal(rutor.error, "не успел ответить");
  });

  it("(d) завершается по дедлайну с timedOut и allFailed", async () => {
    const t0 = Date.now();
    const res = await find(film, {}, baseOpts({
      deadlineMs: 100,
      search: () => new Promise(r => setTimeout(() => r({ results: [], providers: prov() }), 1000).unref())
    }));
    assert.ok(Date.now() - t0 < 600);
    assert.deepEqual(res.candidates, []);
    assert.equal(res.timedOut, true);
    assert.equal(res.providers.length, 2);
    for (const p of res.providers) {
      assert.equal(p.ok, false);
      assert.equal(p.error, "не успел ответить");
    }
    assert.equal(res.allFailed, true);
  });

  it("(e) различает пустой поиск, падение трекеров и исключение", async () => {
    const empty = await find(film, {}, baseOpts({
      search: async () => ({
        results: [row({ title: "Другой фильм / Other (2010) BDRip 1080p | D", infoHash: H1 })],
        providers: prov()
      })
    }));
    assert.deepEqual(empty.candidates, []);
    assert.ok(empty.rejected.length > 0);
    assert.equal(empty.allFailed, false);

    const down = await find(film, {}, baseOpts({
      search: async () => ({ results: [], providers: prov(false) })
    }));
    assert.equal(down.allFailed, true);

    const err = await find(film, {}, baseOpts({
      search: async () => { throw new Error("boom"); }
    }));
    assert.equal(err.allFailed, true);
    assert.deepEqual(err.candidates, []);
  });

  it("(f) отмечает раздачу из libraryHashes, но не поднимает её: порядок — по score", async () => {
    const res = await find(film, {}, baseOpts({
      libraryHashes: new Set([H2]),
      search: async () => ({
        results: [
          row({ id: "1", title: BD, infoHash: H1, seeders: 100 }),
          row({ id: "2", title: KZ, provider: "Kinozal", infoHash: H2, seeders: 2 })
        ],
        providers: prov()
      })
    }));
    const lib = res.candidates.find(c => c.infoHash === H2);
    assert.equal(lib && lib.in_library, true);
    assert.equal(res.candidates.find(c => c.infoHash === H1).in_library, false);
    for (let i = 1; i < res.candidates.length; i++) {
      assert.ok(res.candidates[i - 1].score >= res.candidates[i].score);
    }
  });

  it("(g) вызывает onProvider с объектами { name, ok }", async () => {
    const events = [];
    await find(film, {}, baseOpts({
      onProvider: (p) => events.push(p),
      search: async () => ({ results: [], providers: prov() })
    }));
    assert.ok(events.length >= 1);
    assert.ok(events.every(e => typeof e.name === "string" && typeof e.ok === "boolean"));
  });
});

describe("scoreCandidate: битрейт относительно потолка 1080p (7 Мбит/с)", () => {
  const score = (cand, w) => scoreCandidate(cand, film, {}, w, { maxGb: 40 });
  const T = "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, BDRip 1080p] Dub";

  it("даёт бонус и причину при ~17 Мбит/с по размеру", () => {
    const s = score({ title: T, size: 17.6 * GB, seeders: 20 });
    assert.ok(s.reasons.some(r => /^битрейт 1[4-9]|^битрейт 2[0-1]/.test(r)));

    const off = score({ title: T, size: 17.6 * GB, seeders: 20 }, { bitrate_sweet: 0 });
    assert.equal(Math.round((s.score - off.score) * 10) / 10, 400);
  });

  it("ниже окна — без бонуса, выше окна — меньший бонус", () => {
    const low = score({ title: T, size: 10 * GB, seeders: 20 });
    assert.ok(!low.reasons.some(r => r.startsWith("битрейт")));

    const high = score({ title: T, size: 26 * GB, seeders: 20 });
    assert.ok(high.reasons.some(r => r.startsWith("битрейт")));
    const highOff = score({ title: T, size: 26 * GB, seeders: 20 }, { bitrate_high: 0 });
    assert.equal(Math.round((high.score - highOff.score) * 10) / 10, 200);
  });

  it("битрейт видео из MediaInfo важнее оценки по размеру", () => {
    const parsed = { ...parseReleaseTitle(T), video_kbps: 16000 };
    const s = score({ title: T, size: 8 * GB, seeders: 20, parsed });
    assert.ok(s.reasons.includes("битрейт 16 Мбит/с"));

    const parsed2 = { ...parseReleaseTitle(T), video_kbps: 9000 };
    const s2 = score({ title: T, size: 17.6 * GB, seeders: 20, parsed: parsed2 });
    assert.ok(!s2.reasons.some(r => r.startsWith("битрейт")));
  });

  it("для 4K бонуса нет", () => {
    const uhd = "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, WEB-DL 2160p] Dub";
    const s = score({ title: uhd, size: 17.6 * GB, seeders: 20 });
    assert.ok(!s.reasons.some(r => r.startsWith("битрейт")));
  });
});

describe("scoreCandidate: раздачи с битрейтом ×2 вырываются вперёд", () => {
  const score = (cand) => scoreCandidate(cand, film, {}, undefined, { maxGb: 40 });

  it("BDRip ~17 Мбит/с обходит маленький WEB-DL 6 ГБ с той же озвучкой и большим числом сидов", () => {
    const big = score({
      title: "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, BDRip 1080p] Dub",
      size: 17.6 * GB,
      seeders: 10
    });
    const small = score({
      title: "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, WEB-DL 1080p] Dub",
      size: 6 * GB,
      seeders: 100
    });
    assert.ok(big.score > small.score);
  });

  it("нужная озвучка всё ещё важнее битрейта", () => {
    const want = { audio: ["OnWave"] };
    const dubBig = scoreCandidate(
      {
        title: "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, BDRip 1080p] Dub",
        size: 17.6 * GB,
        seeders: 10
      },
      film,
      want,
      undefined,
      { maxGb: 40 }
    );
    const onwave = scoreCandidate(
      {
        title: "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, WEB-DL 1080p] MVO (OnWave)",
        size: 9 * GB,
        seeders: 10
      },
      film,
      want,
      undefined,
      { maxGb: 40 }
    );
    assert.ok(onwave.score > dubBig.score, `${onwave.score} > ${dubBig.score}`);
    assert.ok(onwave.reasons.some(r => /^есть/.test(r) && /OnWave/i.test(r)));
  });

  it("имена сцены: название до технической пометки, год перед ней отрезается", () => {
    const robot = { type: "tv", id: 62560, title: "Мистер Робот", original: "Mr. Robot", year: 2015, directors: [] };
    for (const t of ["Mr.Robot.S01.1080p.BluRay.x264-ROVERS", "Mr.Robot.S01.1080p.WEB-DL", "Mr Robot S01 1080p", "Mr. Robot (2015) S01 1080p WEB-DL"]) {
      assert.equal(matchFilm(parseReleaseTitle(t, "rutor"), robot).ok, true, t);
    }
    const dune = { type: "movie", title: "Дюна", original: "Dune", year: 2021 };
    assert.equal(matchFilm(parseReleaseTitle("Dune.2021.1080p.BluRay.x264", "rutor"), dune).ok, true);
    assert.deepEqual(parseReleaseTitle("Blade Runner 2049 / Бегущий по лезвию 2049 (2017) BDRip 1080p", "rutor").titles, ["Blade Runner 2049", "Бегущий по лезвию 2049"]);
    assert.deepEqual(parseReleaseTitle("Мистер Робот / Mr. Robot [S01] (2015) WEB-DL 1080p | LostFilm", "rutor").titles, ["Мистер Робот", "Mr. Robot"]);
  });

  it("Full HD с малым числом сидов выше SD и 720p с большим", () => {
    const robot = { type: "tv", id: 62560, title: "Мистер Робот", original: "Mr. Robot", year: 2015, runtime_min: 49, season_episodes: 10, directors: [] };
    const want = { season: 1 };
    const sc = (title, gb, seeders) => scoreCandidate({ title, size: gb * GB, seeders }, robot, want, undefined, { maxGb: 40 }).score;
    const full = sc("Мистер Робот / Mr. Robot / Сезон: 1 / Серии: 1-10 из 10 [2015, США, драма, WEB-DL 1080p] MVO (LostFilm)", 22, 3);
    const sd = sc("Мистер Робот / Mr. Robot / Сезон: 1 / Серии: 1-10 из 10 [2015, США, драма, BDRip] MVO (Кубик в Кубе)", 9.8, 83);
    const hd = sc("Мистер Робот (1 сезон: 1-10 серии из 10) / Mr. Robot / 2015 / ПМ (NewStudio) / WEB-DL (720p)", 16, 4);
    assert.ok(full > hd && hd > sd, `1080p ${full} > 720p ${hd} > SD ${sd}`);
    // kinozal.me/details.php?id=1374845: 1080p ~5 Мбит/с, пять озвучек, 1 сид — выше 720p со 100 сидами
    const kinozal = sc("Мистер Робот (1 сезон: 1-10 серии из 10) / Mr. Robot / 2015 / ПМ (LostFilm, NewStudio, BaibaKo), ПД (Кубик в кубе, Gears Media), СТ / WEB-DL (1080p)", 24.08, 1);
    const popular720 = sc("Мистер Робот (1 сезон: 1-10 серии из 10) / Mr. Robot / 2015 / ПМ (NewStudio) / WEB-DL (720p)", 16, 100);
    assert.ok(kinozal > popular720, `1080p с 1 сидом ${kinozal} > 720p со 100 сидами ${popular720}`);
    const lowSeedsFull = sc("Мистер Робот / Mr. Robot [01x01-10 из 10] (2015) WEB-DL 1080p | NewStudio", 19, 5);
    assert.ok(lowSeedsFull > sd, `1080p без сезона в названии ${lowSeedsFull} > SD ${sd}`);
  });

  it("раздача из нескольких сезонов: лимит — на нужный сезон, ниже отдельного сезона, выше отдельного 720p", () => {
    const robot = { type: "tv", id: 62560, title: "Мистер Робот", original: "Mr. Robot", year: 2015, runtime_min: 49, season_episodes: 10, seasons: 4, directors: [] };
    const sc = (title, gb, seeders = 20) => scoreCandidate({ title, size: gb * GB, seeders }, robot, { season: 2 }, undefined, { maxGb: 40, maxPackGb: 300 });
    const pack = sc("Мистер Робот / Mr. Robot / Сезоны: 1-4 / Серии: 1-45 из 45 [2015-2019, США, драма, WEB-DL 1080p] MVO (LostFilm) + Original", 110);
    assert.equal(pack.rejected, null);
    assert.ok(pack.reasons.some(r => /сезон 2 из раздачи сезонов 1–4/.test(r)), pack.reasons.join("; "));
    const single = sc("Мистер Робот / Mr. Robot / Сезон: 2 / Серии: 1-12 из 12 [2016, США, драма, WEB-DL 1080p] MVO (LostFilm) + Original", 28);
    const hd = sc("Мистер Робот (2 сезон: 1-12 серии из 12) / Mr. Robot / 2016 / ПМ (LostFilm) / WEB-DL (720p)", 16, 100);
    assert.ok(single.score > pack.score && pack.score > hd.score, `сезон ${single.score} > набор ${pack.score} > 720p ${hd.score}`);
    // доля сезона больше лимита или весь набор больше ORDER_PACK_MAX_GB
    assert.match(sc("Мистер Робот / Mr. Robot / Сезоны: 1-2 [2015-2016, США, драма, BDRemux 1080p] MVO", 120).rejected, /сезон из набора больше 40/);
    assert.match(sc("Мистер Робот / Mr. Robot / Сезоны: 1-4 / Серии: 1-45 из 45 [2015-2019, США, драма, BDRip 1080p] MVO", 310).rejected, /набор сезонов больше 300/);
    // нужного сезона в наборе нет
    assert.match(sc("Мистер Робот / Mr. Robot / Сезоны: 3-4 [2017-2019, США, драма, WEB-DL 1080p] MVO", 60).rejected, /другой сезон/);
  });

  it("пережатый 1080p (меньше 7 Мбит/с) получает штраф", () => {
    const cand = {
      title: "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, BDRip 1080p] Dub",
      size: 4 * GB,
      seeders: 20
    };
    const s = score(cand);
    const off = scoreCandidate(cand, film, {}, { bitrate_low: 0 }, { maxGb: 40 });
    assert.equal(Math.round((s.score - off.score) * 10) / 10, -80);
  });

  it("вес до 3× потолка не штрафуется", () => {
    const T = "Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту) [2010, Мексика, драма, BDRip 1080p] Dub";
    const W = { bitrate_sweet: 0, bitrate_high: 0, bitrate_low: 0 };
    const a = scoreCandidate({ title: T, size: 12 * GB, seeders: 20 }, film, {}, W, { maxGb: 40 });
    const b = scoreCandidate({ title: T, size: 20 * GB, seeders: 20 }, film, {}, W, { maxGb: 40 });
    assert.equal(a.score, b.score);
  });
});

describe("сезон в названии раздачи", () => {
  const edge = { type: "tv", id: 105248, title: "Киберпанк: Бегущие по краю", original: "Cyberpunk: Edgerunners", year: 2022, season_episodes: 10, directors: [] };
  const cand = (title, tracker) => ({ title, tracker, size: 17 * GB, seeders: 10 });
  it("Kinozal «(1 сезон: 1-10 серии из 10)» — это 1 сезон, а не сезоны 1…10", () => {
    const t = "Киберпанк: Бегущие по краю (1 сезон: 1-10 серии из 10) / Cyberpunk: Edgerunners / 2022 / ДБ / BDRip (1080p)";
    const p = parseReleaseTitle(t, "kinozal");
    assert.equal(p.season, 1);
    assert.equal(p.season_to, null);
    assert.ok(scoreCandidate(cand(t, "kinozal"), edge, { season: 2 }).rejected);
  });
  it("Kinozal «(1-2 сезоны: …)» — сезоны 1–2", () => {
    const p = parseReleaseTitle("Киберпанк: Бегущие по краю (1-2 сезоны: 1-20 серии из 20) / Cyberpunk: Edgerunners / 2022-2026 / ДБ / WEB-DL (1080p)", "kinozal");
    assert.equal(p.season, 1);
    assert.equal(p.season_to, 2);
  });
  it("RuTracker «Сезон: 2» по-прежнему 2", () => {
    assert.equal(parseReleaseTitle("Во все тяжкие / Breaking Bad / Сезон: 2 / Серии: 1-13 из 13 [2009, WEB-DL 1080p] MVO", "rutracker").season, 2);
  });
  it("«Бегущие по краю 2 / Edgerunners 2» без слова «сезон» подходит ко 2 сезону, но не к 3", () => {
    const t = "Киберпанк: Бегущие по краю 2 / Cyberpunk: Edgerunners 2 / Серии: 1-10 из 10 [2026, WEB-DL 1080p] MVO";
    assert.ok(!scoreCandidate(cand(t, "rutracker"), edge, { season: 2 }).rejected);
    assert.ok(scoreCandidate(cand(t, "rutracker"), edge, { season: 3 }).rejected);
  });
});

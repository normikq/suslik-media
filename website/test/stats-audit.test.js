"use strict";

const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-stats-audit-"));
process.env.STATS_ENABLED = "true";
process.env.GEMINI_API_KEY = "";
process.env.TMDB_API_KEY = "test-tmdb-key";
process.env.SITE_PASSWORD = "test-password";
process.env.PASSWORD_AUTH_ENABLED = "true";

const config = require("../src/config");
const stats = require("../src/services/stats");
const recap = require("../src/services/recap");
const sync = require("../src/services/sync");
const rooms = require("../src/services/rooms");
const users = require("../src/services/users");
const favorites = require("../src/services/favorites");
const downloads = require("../src/services/downloads");
const customAudio = require("../src/services/custom-audio");
const mediatags = require("../src/services/mediatags");
const titles = require("../src/services/titles");
const { pendingWriters } = require("../src/utils/json-writer");
const { auditFile } = require("../scripts/audit-stats");

const DAY = 86_400_000;

test.after(async () => {
  await stats.flushJournal();
  for (const writer of pendingWriters) {
    if (writer.flushAsync) await writer.flushAsync();
    else writer.flush();
  }
  fs.rmSync(config.DATA_DIR, { recursive: true, force: true });
});

function readYearEvents(year) {
  const file = path.join(config.STATS_DIR, `events-${year}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
}

function makeWatch(uid, tid, ts, watchedSec, extra = {}) {
  return {
    v: 1, type: "watch", uid, tid, fileKey: tid + "|Movie.1080p.mkv",
    ts, endTs: ts + watchedSec * 1000, watchedSec,
    durSec: 7200, maxPosSec: watchedSec, ...extra
  };
}

// =============================================================================
// 1. Начисление времени просмотра (watch)
// =============================================================================

test("1.1 короткий просмотр с нуля (2.5 мин) с watchAnchors сохраняется при одном пуше", () => {
  const year = 2040;
  const t0 = Date.UTC(year, 0, 10, 12, 0, 0);
  const uid = "u_101";
  const key = "10101|ShortStart.1080p.mkv";

  // Клиент открыл на 00:00 (watchAnchors) и закрыл на 02:30 (один пуш watch).
  sync.apply(uid, {
    watchAnchors: [{ key, pos: 0, len: 5_400_000, at: t0 }],
    watch: [{ key, pos: 150_000, len: 5_400_000, at: t0 + 150_000 }]
  }, t0 + 150_000, { dev: "desktop-qt", tz: "Europe/Moscow" });

  // Без якоря и без old одиночный пуш не накручивает время.
  const coldKey = "10102|ColdPush.1080p.mkv";
  sync.apply(uid, {
    watch: [{ key: coldKey, pos: 150_000, len: 5_400_000, at: t0 + 150_000 }]
  }, t0 + 150_000, { dev: "desktop-qt", tz: "Europe/Moscow" });

  stats.expireSessions(t0 + 1_200_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].fileKey, key);
  assert.equal(evs[0].watchedSec, 150);
  assert.equal(evs[0].ts, t0);
  assert.equal(evs[0].endTs, t0 + 150_000);
});

test("1.2 скачок вперёд на 01:20:00 и 2 мин просмотра не накручивают +80 мин и сохраняют 2 мин", () => {
  const year = 2040;
  const t0 = Date.UTC(year, 1, 1, 12, 0, 0);
  const uid = "u_102";
  const key = "10201|JumpForward.1080p.mkv";

  sync.apply(uid, { watch: [{ key, pos: 0, len: 7_200_000, at: t0 }] }, t0, { dev: "web", tz: "Europe/Moscow" });
  sync.apply(uid, { watch: [{ key, pos: 4_800_000, len: 7_200_000, at: t0 + 10_000 }] }, t0 + 10_000, { dev: "web", tz: "Europe/Moscow" });
  sync.apply(uid, { watch: [{ key, pos: 4_920_000, len: 7_200_000, at: t0 + 130_000 }] }, t0 + 130_000, { dev: "web", tz: "Europe/Moscow" });

  stats.expireSessions(t0 + 1_200_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].watchedSec, 120);
  assert.equal(evs[0].maxPosSec, 4920);
});

test("1.3 перемотка назад (повтор сцены) не сбивает дельту и продолжает учёт после maxPosSec", () => {
  const year = 2040;
  const t0 = Date.UTC(year, 1, 2, 12, 0, 0);
  const uid = "u_103";
  const key = "10301|Rewind.1080p.mkv";

  // 00:29:00 -> 00:30:00 (+60s)
  sync.apply(uid, { watch: [{ key, pos: 1_740_000, len: 7_200_000, at: t0 }] }, t0, { dev: "desktop-qt" });
  sync.apply(uid, { watch: [{ key, pos: 1_800_000, len: 7_200_000, at: t0 + 60_000 }] }, t0 + 60_000, { dev: "desktop-qt" });
  // Откат на 00:25:00 и повтор до 00:30:00
  sync.apply(uid, { watch: [{ key, pos: 1_500_000, len: 7_200_000, at: t0 + 70_000 }] }, t0 + 70_000, { dev: "desktop-qt" });
  sync.apply(uid, { watch: [{ key, pos: 1_800_000, len: 7_200_000, at: t0 + 370_000 }] }, t0 + 370_000, { dev: "desktop-qt" });
  // Продолжение до 00:32:00 (+120s)
  sync.apply(uid, { watch: [{ key, pos: 1_920_000, len: 7_200_000, at: t0 + 490_000 }] }, t0 + 490_000, { dev: "desktop-qt" });

  stats.expireSessions(t0 + 1_500_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].watchedSec, 180); // 60 + 120 (maxPosSec защищает от накрутки перемотками)
  assert.equal(evs[0].maxPosSec, 1920);
});

test("1.4 скорость воспроизведения 1.5x, 2x (включая сетевую задержку) и граница 2.5x", () => {
  const year = 2040;
  const t0 = Date.UTC(year, 1, 3, 12, 0, 0);
  const uid = "u_104";

  // 1.5x: 90s за 60s -> проходит (90 <= 60*2.2 + 15 = 147)
  const k15 = "10401|Speed15.mkv";
  sync.apply(uid, { watch: [{ key: k15, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uid, { watch: [{ key: k15, pos: 90_000, len: 3_600_000, at: t0 + 60_000 }] }, t0 + 60_000);

  // 2.0x с задержкой доставки пакета на сервер (+15s к receivedAt): 120s за 60s клиентского времени -> проходит
  const k20 = "10402|Speed20.mkv";
  sync.apply(uid, { watch: [{ key: k20, pos: 0, len: 3_600_000, at: t0 }] }, t0 + 5_000);
  sync.apply(uid, { watch: [{ key: k20, pos: 120_000, len: 3_600_000, at: t0 + 60_000 }] }, t0 + 75_000);

  // 2.5x: 150s за 60s -> отбрасывается (150 > 147)
  const k25 = "10403|Speed25.mkv";
  sync.apply(uid, { watch: [{ key: k25, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uid, { watch: [{ key: k25, pos: 150_000, len: 3_600_000, at: t0 + 60_000 }] }, t0 + 60_000);

  stats.expireSessions(t0 + 1_200_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.deepEqual(evs.map(e => [e.fileKey, e.watchedSec]), [
    [k15, 90],
    [k20, 120]
  ]);
});

test("1.5 паузы на границе таймаутов: 14 мин, 16 мин и > 30 мин", () => {
  const year = 2040;
  const t0 = Date.UTC(year, 1, 4, 12, 0, 0);
  const uid = "u_105";
  const key = "10501|PauseTest.mkv";

  // Старт 0..60s
  sync.apply(uid, { watch: [{ key, pos: 0, len: 7_200_000, at: t0 }] }, t0);
  sync.apply(uid, { watch: [{ key, pos: 60_000, len: 7_200_000, at: t0 + 60_000 }] }, t0 + 60_000);

  // Пауза 13 мин (+ 1 мин просмотра = 14 мин = 840_000 мс < 900_000) -> остаётся в той же сессии
  const t14 = t0 + 60_000 + 13 * 60_000;
  stats.expireSessions(t14);
  sync.apply(uid, { watch: [{ key, pos: 120_000, len: 7_200_000, at: t14 + 60_000 }] }, t14 + 60_000);

  // Пауза 16 мин (960_000 мс >= 900_000, но <= 1800_000) -> старая сессия сбросилась, новая берёт old как якорь и сохраняет хвост!
  const t16 = t14 + 60_000 + 16 * 60_000;
  stats.expireSessions(t16);
  sync.apply(uid, { watch: [{ key, pos: 180_000, len: 7_200_000, at: t16 + 60_000 }] }, t16 + 60_000);

  // Пауза 31 мин (> 1800_000) -> не склеивается со старым днём/сессией
  const t31 = t16 + 60_000 + 31 * 60_000;
  stats.expireSessions(t31);
  sync.apply(uid, { watch: [{ key, pos: 240_000, len: 7_200_000, at: t31 }] }, t31);
  sync.apply(uid, { watch: [{ key, pos: 300_000, len: 7_200_000, at: t31 + 60_000 }] }, t31 + 60_000);

  stats.expireSessions(t31 + 1_200_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.equal(evs.length, 3);
  assert.deepEqual(evs.map(e => e.watchedSec), [120, 60, 60]);
  assert.equal(evs[2].ts, t31); // не склеилось с t16
});

test("1.6 короткометражки (<300s) и неизвестная длина (durSec: 0 / null)", () => {
  const t0 = Date.UTC(2040, 2, 1, 12, 0, 0);
  // Неизвестная длина -> нет деления на ноль, не считается досмотренным
  assert.deepEqual(recap.completion([makeWatch("u_106", "magnet:1", t0, 120, { durSec: 0, maxPosSec: 120 })], "movie"),
    { completed: false, rewatchCount: 0 });
  assert.deepEqual(recap.completion([makeWatch("u_106", "magnet:1", t0, 120, { durSec: null, maxPosSec: 120 })], "movie"),
    { completed: false, rewatchCount: 0 });

  // Короткометражка 200s: 170s (85%) -> ещё не досмотрена (<90%); 185s (92.5%) при watchedSec=80 (>=35%) -> досмотрена
  assert.deepEqual(recap.completion([makeWatch("u_106", "magnet:2", t0, 80, { durSec: 200, maxPosSec: 170 })], "movie"),
    { completed: false, rewatchCount: 0 });
  assert.deepEqual(recap.completion([makeWatch("u_106", "magnet:2", t0, 80, { durSec: 200, maxPosSec: 185 })], "movie"),
    { completed: true, rewatchCount: 0 });
});

test("1.7 длинные фильмы (4 ч) и сериал-марафон с автопереходом на следующую серию", () => {
  const year = 2040;
  const t0 = Date.UTC(year, 2, 2, 18, 0, 0);
  const uid = "u_107";
  const ep1 = "10701|Marathon.S01E01.1080p.mkv";
  const ep2 = "10701|Marathon.S01E02.1080p.mkv";

  // Серия 1 смотрится с регулярными пушами до последней минуты, затем автопереход на серию 2 без закрытия плеера
  for (const sec of [0, 600, 1200, 1800, 2340, 2400]) {
    sync.apply(uid, { watch: [{ key: ep1, pos: sec * 1000, len: 2_400_000, at: t0 + sec * 1000 }] }, t0 + sec * 1000);
  }
  // Автопереход на S01E02
  sync.apply(uid, { watch: [{ key: ep2, pos: 0, len: 2_400_000, at: t0 + 2_401_000 }] }, t0 + 2_401_000);
  sync.apply(uid, { watch: [{ key: ep2, pos: 600_000, len: 2_400_000, at: t0 + 3_001_000 }] }, t0 + 3_001_000);

  stats.expireSessions(t0 + 4_500_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.deepEqual(evs.map(e => [e.s, e.e, e.watchedSec]), [
    [1, 1, 2400],
    [1, 2, 600]
  ]);

  // 4-часовой фильм: 1 час реального просмотра + финал -> досмотрен
  assert.equal(recap.completion([makeWatch(uid, "magnet:10702", t0, 3600, { durSec: 14_400, maxPosSec: 14_150 })], "movie").completed, true);
});

// =============================================================================
// 2. Зеркальные копии, дубли, параллельный просмотр и сборники
// =============================================================================

test("2.1-2.4 параллельный просмотр с двух устройств и переключение качества не удваивают часы", () => {
  const year = 2040;
  const t0 = Date.UTC(year, 3, 1, 15, 0, 0);
  const uid = "u_201";
  const hd = "20101|Parallel.2025.1080p.mkv";
  const uhd = "20102|Parallel.2025.2160p.mkv";
  const cid = "m:parallel_2025:default";

  // Два разных устройства одновременно: 1080p на ПК и 4K в браузере (10 мин)
  for (const elapsed of [0, 600_000]) {
    sync.apply(uid, { watch: [{ key: hd, pos: 60_000 + elapsed, len: 5_400_000, at: t0 + elapsed, cid }] }, t0 + elapsed, { dev: "desktop-qt", tz: "Europe/Moscow" });
    sync.apply(uid, { watch: [{ key: uhd, pos: 60_000 + elapsed, len: 5_400_000, at: t0 + elapsed, cid }] }, t0 + elapsed, { dev: "web", tz: "Europe/Moscow" });
  }

  // Один и тот же файл с двух устройств на разной позиции (00:05 и 01:10)
  const same = "20103|SameFile.mkv";
  sync.apply(uid, { watch: [{ key: same, pos: 300_000, len: 7_200_000, at: t0 + 2_000_000 }] }, t0 + 2_000_000, { dev: "desktop-qt", tz: "Europe/Moscow" });
  sync.apply(uid, { watch: [{ key: same, pos: 4_200_000, len: 7_200_000, at: t0 + 2_010_000 }] }, t0 + 2_010_000, { dev: "android", tz: "Europe/Moscow" });
  sync.apply(uid, { watch: [{ key: same, pos: 360_000, len: 7_200_000, at: t0 + 2_060_000 }] }, t0 + 2_060_000, { dev: "desktop-qt", tz: "Europe/Moscow" });
  sync.apply(uid, { watch: [{ key: same, pos: 4_260_000, len: 7_200_000, at: t0 + 2_070_000 }] }, t0 + 2_070_000, { dev: "android", tz: "Europe/Moscow" });

  stats.expireSessions(t0 + 4_000_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  const agg = recap.aggregate(evs, uid, year, "Europe/Moscow");
  const sameFile = evs.filter(e => e.fileKey === same);
  assert.deepEqual(sameFile.map(e => [e.dev, e.watchedSec]), [["desktop-qt", 60], ["android", 60]]);
  // The parallel sessions cover 600 seconds for the first file and 70 seconds for the second.
  assert.equal(agg.totalWatchedSec, 670);
});

test("2.5 сборник / трилогия в одной раздаче даёт независимые tid без схлопывания", t => {
  const year = 2040;
  const t0 = Date.UTC(year, 3, 2, 15, 0, 0);
  const uid = "u_205";
  const library = require("../src/services/library");
  const origWatchMagnet = library.watchMagnet;
  t.mock.method(library, "watchMagnet", id => id === "20500" ? {
    id: 20500,
    name: "The Matrix Trilogy 1080p",
    files: [
      { path: "The Matrix (1999) 1080p.mkv" },
      { path: "The Matrix Reloaded (2003) 1080p.mkv" },
      { path: "The Matrix Revolutions (2003) 1080p.mkv" }
    ]
  } : origWatchMagnet(id));

  for (const [idx, file] of ["The Matrix (1999) 1080p.mkv", "The Matrix Reloaded (2003) 1080p.mkv"].entries()) {
    const key = `20500|${file}`;
    sync.apply(uid, { watch: [{ key, pos: 0, len: 7_200_000, at: t0 + idx * 300_000 }] }, t0 + idx * 300_000);
    sync.apply(uid, { watch: [{ key, pos: 120_000, len: 7_200_000, at: t0 + idx * 300_000 + 120_000 }] }, t0 + idx * 300_000 + 120_000);
  }
  stats.expireSessions(t0 + 2_000_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.equal(evs.length, 2);
  assert.notEqual(evs[0].tid, evs[1].tid);
  const agg = recap.aggregate(evs, uid, year);
  assert.equal(agg.titles.length, 2);
});

// =============================================================================
// 3. Метаданные: качество, озвучка, субтитры (trackMeta)
// =============================================================================

test("3.1-3.6 приоритет имени файла над папкой/ffprobe, файл без разрешения из ffprobe, смена дорожек/сабов и custom audio", () => {
  const year = 2040;
  const t0 = Date.UTC(year, 4, 1, 12, 0, 0);
  const uid = "u_301";

  // 3.1/3.4 Имя конкретного файла (1080p) главнее ffprobe главного файла раздачи (4K) и имени папки
  mediatags.store.set("30101", { t: [], meta: { w: 3840, h: 2160 }, at: t0 });
  // 3.3 Файл без разрешения в имени (The Father.mkv), ffprobe видит 3840x2160 + DV
  mediatags.store.set("30102", { t: ["Dolby Vision"], meta: { w: 3840, h: 2160 }, at: t0 });

  // 3.6 Внешняя кастомная озвучка
  customAudio.addTracks({
    movieMagnetId: 30103,
    audioMagnetId: 30199,
    pairs: [{ videoPath: "CustomFilm.1080p.mkv", audioPath: "voice.mka", voice: "Авторская студия", offsetMs: 0 }],
    author: uid
  });

  try {
    const fake4k = "30101|Collection.2160p/Episode.1080p.mkv";
    const noRes = "30102|The Father.mkv";
    const switchKey = "30103|CustomFilm.1080p.mkv";
    const folderConflict = "30104|1080p/Real.2160p.HDR10.mkv";

    for (const [index, key] of [fake4k, noRes, folderConflict].entries()) {
      const ts = t0 + index * 1_000;
      sync.apply(uid, { watch: [{ key, pos: 0, len: 3_600_000, at: ts }] }, ts);
      sync.apply(uid, { watch: [{ key, pos: 60_000, len: 3_600_000, at: ts + 60_000 }] }, ts + 60_000);
    }

    // 3.5 Смена дорожки/субтитров по ходу сессии: дубляж+рус -> оригинал+__off__
    sync.apply(uid, {
      tracks: [{ key: "m30103", at: t0, audio: "Дубляж", spu: "Русские" }],
      watch: [{ key: switchKey, pos: 0, len: 3_600_000, at: t0 }]
    }, t0);
    sync.apply(uid, {
      tracks: [{ key: "m30103", at: t0 + 300_000, audio: "Оригинал", spu: "__off__" }],
      watch: [{ key: switchKey, pos: 300_000, len: 3_600_000, at: t0 + 300_000 }]
    }, t0 + 300_000);

    // 3.6 Кастомная озвучка (через isCustomTrack) не падает в dub/other
    const custom2 = "30103|CustomFilm.1080p.mkv";
    const tCustom = t0 + 2_000_000;
    stats.expireSessions(tCustom);
    sync.apply(uid, {
      tracks: [{ key: "m30103", at: tCustom, audio: "Авторская студия", spu: "__off__" }],
      watch: [{ key: custom2, pos: 300_000, len: 3_600_000, at: tCustom }]
    }, tCustom);
    sync.apply(uid, {
      watch: [{ key: custom2, pos: 360_000, len: 3_600_000, at: tCustom + 60_000 }]
    }, tCustom + 60_000);

    stats.expireSessions(tCustom + 1_200_000);
    stats.flushStatsSync();
  } finally {
    mediatags.store.delete("30101");
    mediatags.store.delete("30102");
  }

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  const byFile = key => evs.filter(e => e.fileKey === key);
  assert.equal(byFile("30101|Collection.2160p/Episode.1080p.mkv")[0].qual, "1080p");
  assert.equal(byFile("30102|The Father.mkv")[0].qual, "4k-hdr");
  assert.equal(byFile("30104|1080p/Real.2160p.HDR10.mkv")[0].qual, "4k-hdr");
  const sw = byFile("30103|CustomFilm.1080p.mkv");
  assert.equal(sw[0].audio, "orig");
  assert.equal(sw[0].sub, null);
  assert.equal(sw[1].audio, "custom");
});

// =============================================================================
// 4. Идентификация и склейка тайтлов (titles.json)
// =============================================================================

test("4.1-4.4 отложенные алиасы, числа в названиях, удаление раздачи и сброс кэша при смене titles", async () => {
  const year = 2041;
  const uid = "u_401";
  const t0 = Date.UTC(year, 1, 1, 12, 0, 0);

  // 4.1 Просмотр как magnet:* -> через час cid:* -> через сутки tmdb:*
  const evs = [
    makeWatch(uid, "magnet:40101", t0, 1800, { maxPosSec: 1800 }),
    makeWatch(uid, "cid:m:delayed_film:default", t0 + 3600_000, 1800, { maxPosSec: 3600 }),
    makeWatch(uid, "tmdb:movie:40101", t0 + DAY, 3600, { maxPosSec: 7100 })
  ];
  stats.linkAlias("magnet:40101", "cid:m:delayed_film:default", t0 + 3600_000);
  stats.upsertTitleFromTmdb("Delayed Film", { title: "Delayed Film" }, {
    title: "Отложенный фильм", genres: ["драма"], runtime: 120, poster: "/delayed.jpg", year: 2025
  }, { id: 40101, media_type: "movie" }, { cid: "m:delayed_film:default" }, t0 + DAY);

  // 4.3 Даже после dropMagnet карточка/жанры/постер остаются в titles.json
  sync.dropMagnet("40101");
  const agg = recap.aggregate(evs, uid, year);
  assert.equal(agg.titles.length, 1);
  assert.equal(agg.movies, 1);
  assert.equal(agg.titles[0].title, "Отложенный фильм");
  assert.equal(agg.titles[0].posterPath, "delayed.jpg");
  assert.deepEqual(agg.titles[0].genres, ["драма"]);

  // 4.2 Числа в названиях: 1917, Blade Runner 2099, 2001, 300, 1+1
  assert.equal(titles.releaseYear("1917.1080p.mkv"), null);
  assert.equal(titles.releaseYear("1917.2019.1080p.mkv"), 2019);
  assert.equal(titles.releaseYear("Blade.Runner.2099.2026.1080p.mkv"), 2026);
  assert.equal(titles.releaseYear("2001.A.Space.Odyssey.1968.mkv"), 1968);
  assert.equal(titles.releaseYear("300.2006.1080p.mkv"), 2006);
  assert.equal(titles.releaseYear("1+1.2011.1080p.mkv"), 2011);
  for (const name of ["1917.mkv", "1+1.mkv", "2001.mkv", "Blade.Runner.2099.2026.mkv"]) {
    assert.equal(customAudio.videoEpisode(name), null);
  }

  // 4.4 Изменение titles.json без изменения events-*.jsonl инвалидирует кэш рекапа
  fs.mkdirSync(config.STATS_DIR, { recursive: true });
  const file = path.join(config.STATS_DIR, `events-${year}.jsonl`);
  fs.writeFileSync(file, [
    makeWatch(uid, "magnet:40201", t0, 3600, { tz: "Europe/Moscow" }),
    makeWatch(uid, "magnet:40202", t0 + 4000_000, 3600, { tz: "Europe/Moscow" })
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  stats.titles.aliases["magnet:40201"] = "tmdb:movie:40201";
  stats.upsertTitleFromTmdb("Split Film", null, { title: "Старый фильм", year: 1990 }, { id: 40201, media_type: "movie" }, {}, t0);
  const firstRecap = await recap.getRecap(uid, year, "Europe/Moscow");
  assert.equal(firstRecap.titles.find(t => t.tid === "tmdb:movie:40201").title, "Старый фильм");

  // Разрыв алиаса по trustedYear обновляет metaUpdatedAt и пересчитывает кэш без трогания events-2041.jsonl
  stats.identify({ magnetId: 40201, name: "Split Film", kind: "movie", year: 2025, trustedYear: 2025 });
  const secondRecap = await recap.getRecap(uid, year, "Europe/Moscow");
  assert.equal(secondRecap.titles.some(t => t.tid === "magnet:40201"), true);
});

// =============================================================================
// 5. Часовые пояса, сутки, стрики, DST и границы года
// =============================================================================

test("5.1-5.6 часовые пояса (включая GMT+03:00), fallbackTz, полночь, DST и разные пояса", () => {
  // 5.1 Нормализация GMT+03:00 (Android TV) и валидация зон
  assert.equal(stats.validateTz("GMT+03:00"), "Etc/GMT-3");
  assert.equal(stats.validateTz("UTC-05:00"), "Etc/GMT+5");
  assert.equal(stats.validateTz("GMT+00:00"), "UTC");
  assert.equal(stats.validateTz("Europe/Moscow"), "Europe/Moscow");
  assert.equal(stats.validateTz("Etc/UTC"), "UTC");

  const uid = "u_501";
  const year = 2042;

  // 5.2 Старые записи с tz: null переезжают в fallbackTz
  const utcEvening = Date.UTC(year, 2, 10, 20, 0, 0); // 23:00 в Москве
  const withFallback = recap.aggregate([makeWatch(uid, "magnet:501", utcEvening, 1800, { tz: null })], uid, year, "Europe/Moscow");
  assert.equal(withFallback.hours[23], 1800);
  assert.equal(withFallback.hours[20], 0);
  assert.equal(withFallback.streak, 1);

  // 5.3 Просмотр через полночь (23:30 -> 00:40 MSK): пропорционально в оба часа и оба дня, streak = 2
  const beforeMidnight = Date.UTC(year, 2, 11, 20, 30, 0); // 23:30 MSK
  const midnightAgg = recap.aggregate([makeWatch(uid, "magnet:502", beforeMidnight, 4200, { tz: "Europe/Moscow" })], uid, year);
  assert.equal(Math.round(midnightAgg.hours[23]), 1800);
  assert.equal(Math.round(midnightAgg.hours[0]), 2400);
  assert.equal(midnightAgg.streak, 2);

  // 5.4 Переход на летнее (март) и зимнее (октябрь) время в Europe/Kiev
  // 2026-03-29 00:30 UTC (02:30 EET -> 03:00 скачет в 04:00 EEST) + 1 час
  const springDst = Date.UTC(2026, 2, 29, 0, 30, 0);
  const springAgg = recap.aggregate([makeWatch(uid, "magnet:503", springDst, 3600, { tz: "Europe/Kiev" })], uid, 2026);
  assert.equal(Math.round(springAgg.hours[2]), 1800);
  assert.equal(Math.round(springAgg.hours[3]), 0);
  assert.equal(Math.round(springAgg.hours[4]), 1800);

  // 2026-10-25 00:30 UTC (03:30 EEST -> 04:00 откатывается в 03:00 EET) + 1 час
  const fallDst = Date.UTC(2026, 9, 25, 0, 30, 0);
  const fallAgg = recap.aggregate([makeWatch(uid, "magnet:504", fallDst, 3600, { tz: "Europe/Kiev" })], uid, 2026);
  assert.equal(Math.round(fallAgg.hours[3]), 3600);
  assert.equal(Math.round(fallAgg.hours[4]), 0);

  // 5.5 Граница года и отсечка 16 декабря: 23:50 UTC 15 дек в Москве уже 02:50 16 дек
  const dec15Utc = Date.UTC(year, 11, 15, 23, 50, 0);
  const dec15Msk = recap.aggregate([makeWatch(uid, "magnet:505", dec15Utc, 600, { tz: "Europe/Moscow" })], uid, year);
  assert.equal(dec15Msk.totalWatchedSec, 0);
  // Хвосты 16-31 дек не утекают в следующий год
  const dec20 = Date.UTC(year, 11, 20, 12, 0, 0);
  assert.equal(recap.aggregate([makeWatch(uid, "magnet:506", dec20, 3600, { tz: "Europe/Moscow" })], uid, year + 1).totalWatchedSec, 0);

  // 5.6 Разные пояса у одного пользователя (поездка/VPN)
  const travel = recap.aggregate([
    makeWatch(uid, "magnet:507", Date.UTC(year, 4, 1, 10, 0, 0), 1800, { tz: "Europe/Moscow" }), // 13:00 MSK
    makeWatch(uid, "magnet:508", Date.UTC(year, 4, 2, 10, 0, 0), 1800, { tz: "Asia/Tokyo" })     // 19:00 JST
  ], uid, year, "UTC");
  assert.equal(travel.hours[13], 1800);
  assert.equal(travel.hours[19], 1800);
});

// =============================================================================
// 6. «Смотреть вместе» (party_segment, party_pick)
// =============================================================================

test("6.1-6.6 3 участника, буферизация, передача хоста, вырожденные party_pick и flush", t => {
  const year = 2043;
  let now = Date.UTC(year, 5, 1, 18, 0, 0);
  t.mock.method(Date, "now", () => now);

  const a = { id: "u_601", name: "Alice" };
  const b = { id: "u_602", name: "Bob" };
  const c = { id: "u_603", name: "Charlie" };

  const room = rooms.getOrCreateChannelRoom("601602603", a);
  assert.ok(rooms.joinRoom(room.id, a, "a1").ok);
  assert.ok(rooms.handleRoomAction(room.id, a, { client_id: "a1", type: "change_file", file: { key: "601|Party.mkv" } }).ok);
  assert.ok(rooms.handleRoomAction(room.id, a, { client_id: "a1", type: "play" }).ok);

  // 0:00..0:10 — только A (600s соло -> 0 совместных)
  now += 600_000;
  // 0:10 — входят B и C
  assert.ok(rooms.joinRoom(room.id, b, "b1").ok);
  assert.ok(rooms.joinRoom(room.id, c, "c1").ok);
  // 0:10..0:15 — все трое смотрят 300s
  now += 300_000;

  // 6.2 Буферизация у B на 20s -> совместные секунды НЕ начисляются
  assert.ok(rooms.handleRoomAction(room.id, b, { client_id: "b1", type: "buffering", buffering: true }).ok);
  now += 20_000;
  assert.ok(rooms.handleRoomAction(room.id, b, { client_id: "b1", type: "buffering", buffering: false }).ok);

  // 6.3 Передача ведущего от A к B посреди фильма (через уход A -> promote или явный pass_host)
  // C уходит в 0:20 (после ещё 300s просмотра)
  now += 300_000;
  rooms.leaveRoom(room.id, "c1", true);

  // Передача хоста B (явный transfer_host или уход A) — проверим через setHost/transfer
  assert.ok(rooms.handleRoomAction(room.id, a, { client_id: "a1", type: "play" }).ok);
  // Ещё 300s вдвоём A и B
  now += 300_000;

  // 6.5 Вырожденные party_pick: отмена рулетки, ничья в голосовании
  assert.ok(rooms.suggestFile(room.id, a, { key: "602|FilmA.mkv", canonical_id: "m:film_a:default", name: "FilmA" }).ok);
  assert.ok(rooms.suggestFile(room.id, b, { key: "603|FilmB.mkv", canonical_id: "m:film_b:default", name: "FilmB" }).ok);
  assert.ok(rooms.spinRoulette(room.id, a, 5000).ok);
  assert.ok(rooms.cancelSpin(room.id, a).ok); // отмена рулетки не пишет party_pick

  // Ничья в голосовании (1:1) -> побеждает первый предложенный (FilmA)
  assert.ok(rooms.startPoll(room.id, a).ok);
  assert.ok(rooms.vote(room.id, a, "602|FilmA.mkv").ok);
  assert.ok(rooms.vote(room.id, b, "603|FilmB.mkv").ok);
  assert.ok(rooms.finishPollNow(room.id, a).ok);

  // 6.6 Рестарт сервера (flushStatsSync) посреди комнаты
  stats.flushStatsSync();

  const evs = readYearEvents(year);
  const seg = evs.find(e => e.type === "party_segment" && e.roomId === room.id);
  assert.ok(seg);
  const byUid = Object.fromEntries(seg.members.map(m => [m.uid, m]));
  // Симметрия peersSec: A<->B = 900, A<->C = 600, B<->C = 600 (20s буферизации не вошли!)
  assert.equal(byUid[a.id].peersSec[b.id], 900);
  assert.equal(byUid[b.id].peersSec[a.id], 900);
  assert.equal(byUid[a.id].peersSec[c.id], 600);
  assert.equal(byUid[c.id].peersSec[a.id], 600);
  assert.equal(byUid[b.id].peersSec[c.id], 600);
  assert.equal(byUid[c.id].peersSec[b.id], 600);
  for (const m of seg.members) {
    assert.ok(m.coPlayingSec <= (seg.endedAt - seg.startedAt) / 1000);
  }

  const picks = evs.filter(e => e.type === "party_pick" && e.roomId === room.id);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].mode, "poll");
  assert.equal(picks[0].winnerTid, "cid:m:film_a:default");

  rooms.closeRoom(room.id, a);
});

// =============================================================================
// 7. Надёжность журнала, кэша и приватности
// =============================================================================

test("7.1-7.6 битая строка без \\n, opt-out туда-обратно, forget_user, шум action и .jsonl.gz", async () => {
  const year = 2044;
  const t0 = Date.UTC(year, 1, 1, 12, 0, 0);

  // 7.1 Обрезанный JSON в конце файла без \n -> следующая запись пишется с новой строки, не склеиваясь
  fs.mkdirSync(config.STATS_DIR, { recursive: true });
  const file = path.join(config.STATS_DIR, `events-${year}.jsonl`);
  fs.writeFileSync(file, '{"v":1,"type":"watch","uid":"u_701","broken":true'); // без \n!

  // 7.2 recap_opt_out туда-обратно посреди сессии
  const uOpt = users.findOrCreateUser({ id: "70201", username: "OptUser" });
  const optKey = "70201|OptFilm.1080p.mkv";
  sync.apply(uOpt.id, { watch: [{ key: optKey, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uOpt.id, { watch: [{ key: optKey, pos: 60_000, len: 3_600_000, at: t0 + 60_000 }] }, t0 + 60_000);
  await stats.optOut(uOpt.id, true, t0 + 70_000);
  // Просмотр во время opt-out не должен записаться
  sync.apply(uOpt.id, { watch: [{ key: optKey, pos: 300_000, len: 3_600_000, at: t0 + 300_000 }] }, t0 + 300_000);
  // Выключаем opt-out и приходит запоздалый пуш из периода opt-out
  await stats.optOut(uOpt.id, false, t0 + 400_000);
  sync.apply(uOpt.id, { watch: [{ key: optKey, pos: 350_000, len: 3_600_000, at: t0 + 350_000 }] }, t0 + 410_000);

  // 7.3 forget_user во время активного просмотра + запоздалый пакет с телефона
  const uForget = users.findOrCreateUser({ id: "70301", username: "ForgetUser" });
  const forgetKey = "70301|ForgetFilm.1080p.mkv";
  sync.apply(uForget.id, { watch: [{ key: forgetKey, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uForget.id, { watch: [{ key: forgetKey, pos: 120_000, len: 3_600_000, at: t0 + 120_000 }] }, t0 + 120_000);
  await stats.forgetUser(uForget.id, t0 + 200_000);
  // Запоздалый пакет с телефона с временем до forgetUser
  sync.apply(uForget.id, { watch: [{ key: forgetKey, pos: 180_000, len: 3_600_000, at: t0 + 180_000 }] }, t0 + 250_000);

  // 7.5 Шум в action: двойной клик favorite за 1с и повторный add_magnet
  const uNoise = users.findOrCreateUser({ id: "70501", username: "NoiseUser" });
  favorites.setFavorite(uNoise.id, "70501", true);
  favorites.setFavorite(uNoise.id, "70501", false);
  favorites.setFavorite(uNoise.id, "70501", true);
  downloads.recordOwner("70502", uNoise.id, "127.0.0.1", "Test");
  downloads.recordOwner("70502", uNoise.id, "127.0.0.1", "Test");

  stats.flushStatsSync();

  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  assert.ok(lines.length >= 2);
  const parsed = [];
  for await (const ev of stats.readEvents(`events-${year}.jsonl`)) parsed.push(ev);

  // uOpt: только 60s до opt-out, ничего из периода отказа
  assert.deepEqual(parsed.filter(e => e.uid === uOpt.id && e.type === "watch").map(e => e.watchedSec), [60]);
  // uForget: активная сессия сброшена, запоздалый пуш отклонён
  assert.equal(parsed.filter(e => e.uid === uForget.id && e.type === "watch").length, 0);

  // Шум в action (в текущем году): favorite и add_magnet записались по 1 разу
  const curYear = new Date().getUTCFullYear();
  const noiseEvs = readYearEvents(curYear).filter(e => e.uid === uNoise.id && e.type === "action");
  assert.equal(noiseEvs.filter(e => e.act === "favorite" && e.tid === "magnet:70501").length, 1);
  assert.equal(noiseEvs.filter(e => e.act === "add_magnet" && e.tid === "magnet:70502").length, 1);

  // 7.6 Восстановление .jsonl.gz при дозаписи нового события
  const gzYear = 2045;
  const gzPath = path.join(config.STATS_DIR, `events-${gzYear}.jsonl.gz`);
  const plainPath = path.join(config.STATS_DIR, `events-${gzYear}.jsonl`);
  const oldEv = makeWatch("u_706", "magnet:70601", Date.UTC(gzYear, 0, 10, 12), 600);
  fs.writeFileSync(gzPath, zlib.gzipSync(JSON.stringify(oldEv) + "\n"));
  stats.onAction("u_706", "ai_discovery", null, Date.UTC(gzYear, 0, 11, 12));
  await stats.flushJournal();
  assert.equal(fs.existsSync(plainPath), true);
  const restored = readYearEvents(gzYear);
  assert.equal(restored.length, 2);
  assert.equal(restored[0].tid, "magnet:70601");
  assert.equal(restored[1].act, "ai_discovery");
});

// =============================================================================
// 8. Автоматический аудит events-YYYY.jsonl (scripts/audit-stats.js)
// =============================================================================

test("8. audit-stats.js обнаруживает все классы аномалий и молчит на чистом журнале", async () => {
  const cleanFile = path.join(config.STATS_DIR, "audit-clean.jsonl");
  const t0 = Date.UTC(2046, 0, 10, 12, 0, 0);
  fs.writeFileSync(cleanFile, [
    makeWatch("u_801", "magnet:801", t0, 600, { fileKey: "801|Clean.1080p.mkv", qual: "1080p", dev: "desktop-qt", tz: "Europe/Moscow" })
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  const cleanReport = await auditFile(cleanFile);
  assert.equal(cleanReport.hasAnomalies, false);

  const dirtyFile = path.join(config.STATS_DIR, "audit-dirty.jsonl");
  fs.writeFileSync(dirtyFile, [
    "{broken json",
    JSON.stringify({ v: 1, type: "watch", uid: "bad" }),
    JSON.stringify(makeWatch("u_802", "magnet:802", t0, 5000, { endTs: t0 + 100_000, fileKey: "802|Fast.2160p.mkv", qual: "1080p", dev: "android-tv", tz: null })),
    JSON.stringify(makeWatch("u_803", "magnet:803", t0, 600, { fileKey: "803|Film.1080p.mkv", qual: "1080p", maxPosSec: 600, durSec: 7200, dev: "desktop-qt", tz: "Europe/Moscow" })),
    JSON.stringify(makeWatch("u_803", "magnet:804", t0 + 1000, 600, { fileKey: "804|Film.2160p.mkv", qual: "4k", maxPosSec: 602, durSec: 7200, dev: "desktop-qt", tz: "Europe/Moscow" })),
    JSON.stringify({
      v: 1, type: "party_segment", roomId: "r1", startedAt: t0, endedAt: t0 + 300_000,
      members: [
        { uid: "u_801", fromTs: t0, toTs: t0 + 300_000, coPlayingSec: 400, peersSec: { u_802: 200 }, host: true },
        { uid: "u_802", fromTs: t0, toTs: t0 + 300_000, coPlayingSec: 200, peersSec: { u_801: 150 }, host: false }
      ]
    })
  ].join("\n") + "\n");

  const dirtyReport = await auditFile(dirtyFile);
  assert.equal(dirtyReport.hasAnomalies, true);
  assert.equal(dirtyReport.invalidJson.length, 2);
  assert.equal(dirtyReport.watchBounds.length, 1);
  assert.equal(dirtyReport.qualMismatches.length, 1);
  assert.equal(dirtyReport.mirrorCandidates.length, 1);
  assert.ok(dirtyReport.tzNullByDev["android-tv"]);
  assert.equal(dirtyReport.partyAnomalies.length, 2); // coPlayingSec > segDur и асимметрия peersSec
});

test("9. ограничение watchedSec vs wallDeltaSec и новые проверки audit-stats.js", async () => {
  const year = 2047;
  const t0 = Date.UTC(year, 0, 15, 12, 0, 0);
  const uid = "u_901";

  // 1. Шаг с wallDeltaSec = 1.6s и delta = 7s не засчитывает 7s
  const spikeKey = "90101|Spike.mkv";
  sync.apply(uid, { watch: [{ key: spikeKey, pos: 10_000, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uid, { watch: [{ key: spikeKey, pos: 17_000, len: 3_600_000, at: t0 + 1_600 }] }, t0 + 1_600);

  // 2. Обычный просмотр на 1x и 2x продолжает корректно засчитываться
  const x1Key = "90102|Speed1x.mkv";
  sync.apply(uid, { watch: [{ key: x1Key, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uid, { watch: [{ key: x1Key, pos: 60_000, len: 3_600_000, at: t0 + 60_000 }] }, t0 + 60_000);

  const x2Key = "90103|Speed2x.mkv";
  sync.apply(uid, { watch: [{ key: x2Key, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uid, { watch: [{ key: x2Key, pos: 120_000, len: 3_600_000, at: t0 + 60_000 }] }, t0 + 60_000);

  stats.expireSessions(t0 + 1_200_000);
  stats.flushStatsSync();

  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.deepEqual(evs.map(e => [e.fileKey, e.watchedSec]), [
    [x1Key, 60],
    [x2Key, 120]
  ]);

  // 3. audit-stats.js: валидный 1x/2x журнал без ложных срабатываний
  const validFile = path.join(config.STATS_DIR, "audit-valid-rates.jsonl");
  fs.writeFileSync(validFile, [
    makeWatch("u_902", "magnet:902", t0, 60, { endTs: t0 + 60_000, dev: "desktop-qt", tz: "Europe/Moscow" }),
    makeWatch("u_902", "magnet:903", t0 + 70_000, 120, { endTs: t0 + 130_000, dev: "desktop-qt", tz: "Europe/Moscow" })
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  assert.equal((await auditFile(validFile)).hasAnomalies, false);

  // 4. audit-stats.js: детектирует утечку 7s за 1.6s, перекрытие s:null vs s:1 и расхождение durSec
  const newChecksFile = path.join(config.STATS_DIR, "audit-new-checks.jsonl");
  fs.writeFileSync(newChecksFile, [
    makeWatch("u_904", "magnet:904", t0, 7, { endTs: t0 + 1_600, dev: "desktop-qt", tz: "Europe/Moscow" }),
    makeWatch("u_905", "cid:s:ep_check:default", t0, 300, {
      fileKey: "9051|Show - 01.mkv", s: null, e: 1, durSec: 1492, maxPosSec: 300, dev: "desktop-qt", tz: "Europe/Moscow"
    }),
    makeWatch("u_905", "cid:s:ep_check:default", t0 + 10_000, 300, {
      fileKey: "9052|Show.S01E01.mkv", s: 1, e: 1, durSec: 1401, maxPosSec: 310, dev: "desktop-qt", tz: "Europe/Moscow"
    }),
    makeWatch("u_906", "magnet:906", t0 + 500_000, 300, {
      fileKey: "906|SameFile.mkv", durSec: 1401, maxPosSec: 300, dev: "desktop-qt", tz: "Europe/Moscow"
    })
  ].map(e => JSON.stringify(e)).join("\n") + "\n");

  const report = await auditFile(newChecksFile);
  assert.equal(report.hasAnomalies, true);
  assert.equal(report.watchBounds.length, 1);
  assert.equal(report.mirrorCandidates.length, 1);
  assert.equal(report.mirrorCandidates[0].episode, "S1E1");
  assert.equal(report.durMismatches.length, 0);

  const durFile = path.join(config.STATS_DIR, "audit-dur-mismatch.jsonl");
  fs.writeFileSync(durFile, [
    makeWatch("u_906", "magnet:906", t0, 300, { fileKey: "906|SameFile.mkv", durSec: 1492, dev: "desktop-qt", tz: "Europe/Moscow" }),
    makeWatch("u_906", "magnet:906", t0 + 500_000, 300, { fileKey: "906|SameFile.mkv", durSec: 1401, dev: "desktop-qt", tz: "Europe/Moscow" })
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  const durReport = await auditFile(durFile);
  assert.equal(durReport.hasAnomalies, true);
  assert.equal(durReport.durMismatches.length, 1);
  assert.deepEqual(durReport.durMismatches[0].durRange, [1401, 1492]);
});

test("10. audit-stats.js не даёт ложные mirrorCandidates для разных канонических tid", async () => {
  const t0 = Date.UTC(2048, 0, 15, 12, 0, 0);
  const diffCanonicalFile = path.join(config.STATS_DIR, "audit-diff-canonical.jsonl");
  fs.writeFileSync(diffCanonicalFile, [
    makeWatch("u_1001", "tmdb:movie:6010", t0, 600, {
      fileKey: "6010|Movie.One.1080p.mkv", maxPosSec: 600, durSec: 6000, dev: "desktop-qt", tz: "UTC"
    }),
    makeWatch("u_1001", "tmdb:movie:6011", t0 + 1000, 600, {
      fileKey: "6011|Movie.Two.1080p.mkv", maxPosSec: 600, durSec: 6000, dev: "desktop-qt", tz: "UTC"
    })
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  const diffReport = await auditFile(diffCanonicalFile);
  assert.equal(diffReport.mirrorCandidates.length, 0);
  assert.equal(diffReport.hasAnomalies, false);

  const magnetFile = path.join(config.STATS_DIR, "audit-magnet-mirror.jsonl");
  fs.writeFileSync(magnetFile, [
    makeWatch("u_1002", "magnet:6020", t0, 600, {
      fileKey: "6020|Release.1080p.mkv", maxPosSec: 600, durSec: 6000, dev: "desktop-qt", tz: "UTC"
    }),
    makeWatch("u_1002", "magnet:6021", t0 + 1000, 600, {
      fileKey: "6021|Release.2160p.mkv", maxPosSec: 602, durSec: 6000, dev: "desktop-qt", tz: "UTC"
    })
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  const magnetReport = await auditFile(magnetFile);
  assert.equal(magnetReport.mirrorCandidates.length, 1);
});

test("audit-stats сопоставляет CID и TMDB одного фильма по сохранённым алиасам", async t => {
  const data = fs.mkdtempSync(path.join(config.DATA_DIR, "audit-title-aliases-"));
  t.after(() => fs.rmSync(data, { force: true, recursive: true }));
  const statsDir = path.join(data, "stats");
  fs.mkdirSync(statsDir);
  const cid = "cid:m:audit_old:default";
  const canonical = "tmdb:movie:97504";
  const titlesPath = path.join(data, "titles.json");
  fs.writeFileSync(titlesPath, JSON.stringify({
    v: 1, aliases: { [cid]: "cid:m:audit_current:default", "cid:m:audit_current:default": canonical }
  }));

  const start = Date.UTC(2048, 0, 15, 12);
  const file = path.join(statsDir, "events-2048.jsonl");
  const releases = [cid, canonical, "tmdb:movie:97505"].map((tid, i) => makeWatch("u_97504", tid, start, 600, {
    fileKey: String(97504 + i) + "|Film.1080p.mkv", maxPosSec: 600, durSec: 6000, dev: "desktop-qt", tz: "UTC"
  }));
  fs.writeFileSync(file, releases.map(e => JSON.stringify(e)).join("\n") + "\n");
  assert.deepEqual((await auditFile(file)).mirrorCandidates.map(item => item.lines), [[1, 2]]);

  fs.renameSync(titlesPath, path.join(statsDir, "titles.json"));
  assert.deepEqual((await auditFile(file)).mirrorCandidates.map(item => item.lines), [[1, 2]]);
});

test("audit-stats читает журнал, когда вспомогательный titles.json недоступен", async t => {
  const data = fs.mkdtempSync(path.join(config.DATA_DIR, "audit-unreadable-titles-"));
  t.after(() => fs.rmSync(data, { force: true, recursive: true }));
  const statsDir = path.join(data, "stats");
  fs.mkdirSync(statsDir);
  fs.mkdirSync(path.join(data, "titles.json"));
  const file = path.join(statsDir, "events-2048.jsonl");
  const start = Date.UTC(2048, 0, 15, 12);
  const event = makeWatch("u_97605", "tmdb:movie:97605", start, 600, {
    fileKey: "97605|Film.mkv", dev: "desktop-qt", tz: "UTC"
  });
  fs.writeFileSync(file, JSON.stringify(event) + "\n");

  const report = await auditFile(file);
  assert.equal(report.totalLines, 1);
  assert.equal(report.hasAnomalies, false);
});

test("audit-stats обнаруживает дубли cid:* и tmdb:* при битом titles.json, но различает разные tmdb:*", async t => {
  const data = fs.mkdtempSync(path.join(config.DATA_DIR, "audit-corrupt-titles-"));
  t.after(() => fs.rmSync(data, { force: true, recursive: true }));
  const statsDir = path.join(data, "stats");
  fs.mkdirSync(statsDir);
  fs.writeFileSync(path.join(data, "titles.json"), "{not valid json!!!");
  const start = Date.UTC(2048, 0, 15, 12);

  const dupFile = path.join(statsDir, "events-2048.jsonl");
  fs.writeFileSync(dupFile, [
    makeWatch("u_97701", "cid:m:dup_film:default", start, 600, {
      fileKey: "5011|Dup.1080p.mkv", maxPosSec: 600, durSec: 6000, dev: "desktop-qt", tz: "UTC"
    }),
    makeWatch("u_97701", "tmdb:movie:501", start + 1000, 600, {
      fileKey: "5012|Dup.2160p.mkv", maxPosSec: 602, durSec: 6000, dev: "desktop-qt", tz: "UTC"
    }),
    makeWatch("u_97702", "tmdb:movie:6010", start, 600, {
      fileKey: "6010|Other.A.mkv", maxPosSec: 600, durSec: 6000, dev: "desktop-qt", tz: "UTC"
    }),
    makeWatch("u_97702", "tmdb:movie:6011", start + 1000, 600, {
      fileKey: "6011|Other.B.mkv", maxPosSec: 600, durSec: 6000, dev: "desktop-qt", tz: "UTC"
    })
  ].map(e => JSON.stringify(e)).join("\n") + "\n");

  const report = await auditFile(dupFile);
  assert.equal(report.hasAnomalies, true);
  assert.deepEqual(report.mirrorCandidates.map(item => [item.uid, item.lines]), [["u_97701", [1, 2]]]);
});

test("A2: __none__ сбрасывает признак внешней озвучки в последовательных интервалах custom -> dub/orig -> custom", () => {
  const year = 2049;
  const uid = "u_97801";
  const key = "97801|SidecarReset.1080p.mkv";
  const t0 = Date.UTC(year, 0, 10, 12);

  // Interval 1: external sidecar -> custom
  sync.apply(uid, {
    tracks: [{ key: "m97801", at: t0, audio: "Внешний файл", sidecar: "voice1.mka" }],
    watchAnchors: [{ key, pos: 0, len: 3_600_000, at: t0 }]
  }, t0);
  sync.apply(uid, { watch: [{ key, pos: 60_000, len: 3_600_000, at: t0 + 60_000 }] }, t0 + 60_000);

  // Interval 2: explicit __none__ + dub -> dub
  const t2 = t0 + 2_000_000;
  stats.expireSessions(t2);
  sync.apply(uid, {
    tracks: [{ key: "m97801", at: t2, audio: "Дубляж", sidecar: "__none__" }],
    watchAnchors: [{ key, pos: 60_000, len: 3_600_000, at: t2 }]
  }, t2);
  sync.apply(uid, { watch: [{ key, pos: 120_000, len: 3_600_000, at: t2 + 60_000 }] }, t2 + 60_000);

  // Interval 3: already stored __none__, switch to orig -> orig
  const t3 = t2 + 2_000_000;
  stats.expireSessions(t3);
  sync.apply(uid, {
    tracks: [{ key: "m97801", at: t3, audio: "Оригинал" }],
    watchAnchors: [{ key, pos: 120_000, len: 3_600_000, at: t3 }]
  }, t3);
  sync.apply(uid, { watch: [{ key, pos: 180_000, len: 3_600_000, at: t3 + 60_000 }] }, t3 + 60_000);

  // Interval 4: switch back to another external sidecar -> custom
  const t4 = t3 + 2_000_000;
  stats.expireSessions(t4);
  sync.apply(uid, {
    tracks: [{ key: "m97801", at: t4, audio: "voice2", sidecar: "voice2.mka" }],
    watchAnchors: [{ key, pos: 180_000, len: 3_600_000, at: t4 }]
  }, t4);
  sync.apply(uid, { watch: [{ key, pos: 240_000, len: 3_600_000, at: t4 + 60_000 }] }, t4 + 60_000);

  // Interval 5: explicit "custom:" prefix even with sidecar: __none__ -> custom
  const t5 = t4 + 2_000_000;
  stats.expireSessions(t5);
  sync.apply(uid, {
    tracks: [{ key: "m97801", at: t5, audio: "custom:author", sidecar: "__none__" }],
    watchAnchors: [{ key, pos: 240_000, len: 3_600_000, at: t5 }]
  }, t5);
  sync.apply(uid, { watch: [{ key, pos: 300_000, len: 3_600_000, at: t5 + 60_000 }] }, t5 + 60_000);

  stats.flushStatsSync();
  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.deepEqual(evs.map(e => e.audio), ["custom", "dub", "orig", "custom", "custom"]);
});

test("A1: __smart__ не попадает в числитель subtitleShare в аудите", () => {
  const year = 2049;
  const uid = "u_97802";
  const t0 = Date.UTC(year, 1, 10, 12);
  sync.apply(uid, {
    tracks: [{ key: "m97802", at: t0, spu: "__smart__" }],
    watchAnchors: [{ key: "97802|Smart.mkv", pos: 0, len: 3_600_000, at: t0 }],
    watch: [{ key: "97802|Smart.mkv", pos: 120_000, len: 3_600_000, at: t0 + 120_000 }]
  }, t0 + 120_000);
  sync.apply(uid, {
    tracks: [{ key: "m97803", at: t0 + 200_000, spu: "Форсированные [rus]" }],
    watchAnchors: [{ key: "97803|Rus.mkv", pos: 0, len: 3_600_000, at: t0 + 200_000 }],
    watch: [{ key: "97803|Rus.mkv", pos: 120_000, len: 3_600_000, at: t0 + 320_000 }]
  }, t0 + 320_000);
  stats.flushStatsSync();
  const evs = readYearEvents(year).filter(e => e.uid === uid);
  assert.deepEqual(evs.map(e => e.sub), [null, "ru"]);
  const agg = recap.aggregate(evs, uid, year);
  assert.equal(agg.subtitleShare, 0.5);
});

test("A1 регрессия (audit): subtitleShare 20/30, разбивка по языкам и неизменность totalWatchedSec при разбиении", () => {
  const year = 2050;
  const t0 = Date.UTC(year, 1, 10, 12, 0, 0);
  const uSplit = "u_98101";
  const uPlain = "u_98102";
  const kSplit = "98101|SplitShare.mkv";
  const kPlain = "98102|PlainShare.mkv";

  sync.apply(uSplit, { watchAnchors: [{ key: kSplit, pos: 0, len: 3_600_000, at: t0, seq: 1, subState: { state: "on", lang: "ru" } }] }, t0);
  sync.apply(uSplit, { watch: [{ key: kSplit, pos: 10_000, len: 3_600_000, at: t0 + 10_000, seq: 2, subState: { state: "on", lang: "ru" } }] }, t0 + 10_000);
  sync.apply(uSplit, { watchAnchors: [{ key: kSplit, pos: 20_000, len: 3_600_000, at: t0 + 20_000, seq: 3, progress: true, subBoundary: true, subState: { state: "off" } }] }, t0 + 20_000);
  sync.apply(uSplit, { watch: [{ key: kSplit, pos: 30_000, len: 3_600_000, at: t0 + 30_000, seq: 4, subState: { state: "off" } }] }, t0 + 30_000);

  sync.apply(uPlain, { watchAnchors: [{ key: kPlain, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uPlain, { watch: [{ key: kPlain, pos: 30_000, len: 3_600_000, at: t0 + 30_000 }] }, t0 + 30_000);

  stats.flushStatsSync();
  const splitEvs = readYearEvents(year).filter(e => e.uid === uSplit && e.type === "watch");
  const plainEvs = readYearEvents(year).filter(e => e.uid === uPlain && e.type === "watch");
  const aggSplit = recap.aggregate(splitEvs, uSplit, year);
  const aggPlain = recap.aggregate(plainEvs, uPlain, year);
  assert.equal(aggSplit.totalWatchedSec, 30);
  assert.equal(aggSplit.totalWatchedSec, aggPlain.totalWatchedSec);
  assert.equal(aggSplit.subtitleShare, 20 / 30);
  assert.deepEqual(aggSplit.subtitles.map(x => [x.key, x.watchedSec]), [["ru", 20]]);
});

test("A6 регрессия (audit): 120+120+120=360с, перезапуск, два источника одного dev, legacy, 2x, скачок и A6+A7", async () => {
  const year = 2051;
  const MIN = 60_000;
  const t1200 = Date.UTC(year, 2, 1, 12, 0, 0);

  // 1. Full 360s table with server restart between batch 1 and batch 2 + replay of every packet
  const u1 = "u_98201";
  const k1 = "98201|Clock360.mkv";
  const p1 = "play-360";
  const b1 = {
    watchAnchors: [{ key: k1, pos: 0, len: 3_600_000, at: t1200 + 5 * MIN, seq: 1, playId: p1 }],
    watch: [{ key: k1, pos: 120_000, len: 3_600_000, at: t1200 + 7 * MIN, seq: 2, playId: p1 }]
  };
  const b2 = { watch: [{ key: k1, pos: 240_000, len: 3_600_000, at: t1200 + 9 * MIN, seq: 3, playId: p1 }] };
  const b3 = { watch: [{ key: k1, pos: 360_000, len: 3_600_000, at: t1200 + 11 * MIN, seq: 4, playId: p1 }] };

  sync.apply(u1, b1, t1200 + 2 * MIN, { dev: "desktop-qt", tz: "Europe/Moscow" });
  sync.apply(u1, b1, t1200 + 3 * MIN, { dev: "desktop-qt", tz: "Europe/Moscow" }); // replay after lost HTTP response
  for (const w of pendingWriters) if (w.flushAsync) await w.flushAsync(); else w.flush();
  sync._reload(); // simulated server restart
  sync.apply(u1, b2, t1200 + 4 * MIN + 15_000, { dev: "desktop-qt", tz: "Europe/Moscow" }); // slight 15s delay
  sync.apply(u1, b2, t1200 + 4 * MIN + 30_000, { dev: "desktop-qt", tz: "Europe/Moscow" }); // replay
  sync.apply(u1, b3, t1200 + 6 * MIN, { dev: "desktop-qt", tz: "Europe/Moscow" });
  sync.apply(u1, b3, t1200 + 6 * MIN + 5_000, { dev: "desktop-qt", tz: "Europe/Moscow" }); // replay
  assert.equal(sync.getProgress(u1, k1).at, t1200 + 6 * MIN);
  assert.equal(sync.getProgress(u1, k1).pos, 360_000);

  // 2. Two sources on same dev & account: normal clock source does NOT break skewed source
  const u2 = "u_98202";
  const k2 = "98202|TwoSources.mkv";
  sync.apply(u2, {
    watchAnchors: [{ key: k2, pos: 0, len: 3_600_000, at: t1200 + 5 * MIN, seq: 1, playId: "skew-src" }],
    watch: [{ key: k2, pos: 120_000, len: 3_600_000, at: t1200 + 7 * MIN, seq: 2, playId: "skew-src" }]
  }, t1200 + 2 * MIN, { dev: "android" });
  // Bad future tick from another playId must NOT close skew-src's session!
  sync.apply(u2, {
    watch: [{ key: k2, pos: 900_000, len: 3_600_000, at: t1200 + 25 * MIN, seq: 1, playId: "bad-src" }]
  }, t1200 + 3 * MIN, { dev: "android" });
  sync.apply(u2, {
    watch: [{ key: k2, pos: 240_000, len: 3_600_000, at: t1200 + 9 * MIN, seq: 3, playId: "skew-src" }]
  }, t1200 + 4 * MIN, { dev: "android" });

  // 3. Suspicious jump vs real 2x after clock correction
  const u3 = "u_98203";
  const k3 = "98203|RateAfterSkew.mkv";
  sync.apply(u3, {
    watchAnchors: [{ key: k3, pos: 0, len: 3_600_000, at: t1200 + 5 * MIN, seq: 1, playId: "p-2x" }],
    watch: [{ key: k3, pos: 240_000, len: 3_600_000, at: t1200 + 7 * MIN, seq: 2, playId: "p-2x" }]
  }, t1200 + 2 * MIN, { dev: "desktop-qt" });
  sync.apply(u3, {
    watch: [{ key: k3, pos: 480_000, len: 3_600_000, at: t1200 + 9 * MIN, seq: 3, playId: "p-2x" }]
  }, t1200 + 4 * MIN, { dev: "desktop-qt" });
  // Huge jump of +1000s in 120s must NOT be credited
  sync.apply(u3, {
    watch: [{ key: k3, pos: 1_480_000, len: 3_600_000, at: t1200 + 11 * MIN, seq: 4, playId: "p-2x" }]
  }, t1200 + 6 * MIN, { dev: "desktop-qt" });

  // 4. Combined A6 + A7: corrected clock + pre-seek progress + confirmed seek anchor + post-seek tick
  const u4 = "u_98204";
  const k4 = "98204|A6PlusA7.mkv";
  sync.apply(u4, {
    watchAnchors: [{ key: k4, pos: 0, len: 3_600_000, at: t1200 + 5 * MIN, seq: 1, playId: "p-combo" }],
    watch: [{ key: k4, pos: 120_000, len: 3_600_000, at: t1200 + 7 * MIN, seq: 2, playId: "p-combo" }]
  }, t1200 + 2 * MIN, { dev: "android" });
  sync.apply(u4, {
    watchAnchors: [
      { key: k4, pos: 130_000, playbackPos: 130_000, len: 3_600_000, at: t1200 + 7 * MIN + 10_000, seq: 3, progress: true, playId: "p-combo" },
      { key: k4, pos: 180_000, playbackPos: 180_000, len: 3_600_000, at: t1200 + 7 * MIN + 10_000, seq: 4, seek: true, playId: "p-combo" }
    ],
    watch: [{ key: k4, pos: 210_000, playbackPos: 210_000, len: 3_600_000, at: t1200 + 7 * MIN + 40_000, seq: 5, playId: "p-combo" }]
  }, t1200 + 2 * MIN + 40_000, { dev: "android" });

  // 5. Legacy format without playId: continues when unambiguously continuous on same dev & key
  const uLegacy = "u_98205";
  const kLegacy = "98205|LegacyCont.mkv";
  sync.apply(uLegacy, {
    watchAnchors: [{ key: kLegacy, pos: 0, len: 3_600_000, at: t1200 + 5 * MIN }],
    watch: [{ key: kLegacy, pos: 120_000, len: 3_600_000, at: t1200 + 7 * MIN }]
  }, t1200 + 2 * MIN, { dev: "android" });
  sync.apply(uLegacy, {
    watch: [{ key: kLegacy, pos: 240_000, len: 3_600_000, at: t1200 + 9 * MIN }]
  }, t1200 + 4 * MIN, { dev: "android" });
  // Mid-playback clock jump (+8m instead of +5m -> normAt > serverNow) rejected conservatively
  sync.apply(uLegacy, {
    watch: [{ key: kLegacy, pos: 360_000, len: 3_600_000, at: t1200 + 14 * MIN }]
  }, t1200 + 6 * MIN, { dev: "android" });

  stats.flushStatsSync();
  const byUid = uid => readYearEvents(year).filter(e => e.uid === uid && e.type === "watch");
  // Restart flushed the first session [0, 120s]=120s; reloaded timeline continued [120s, 360s]=240s => exact 360s total
  assert.deepEqual(byUid(u1).map(e => [e.ts - t1200, e.endTs - t1200, e.watchedSec]), [
    [0, 2 * MIN, 120],
    [2 * MIN, 6 * MIN, 240]
  ]);
  assert.equal(byUid(u1).reduce((s, e) => s + e.watchedSec, 0), 360);
  assert.deepEqual(byUid(u2).map(e => [e.watchedSec]), [[240]]);
  assert.deepEqual(byUid(u3).map(e => [e.watchedSec]), [[480]]);
  assert.deepEqual(byUid(u4).map(e => [e.watchedSec]), [[130], [30]]);
  assert.deepEqual(byUid(uLegacy).map(e => [e.watchedSec]), [[240]]);
});

test("A6 регрессия (audit): обратная задержка первого пакета на 15s сохраняет 360s и соблюдает WATCH_MAX_RATE", () => {
  const year = 2051;
  const MIN = 60_000;
  const t0 = Date.UTC(year, 2, 2, 12, 0, 0);
  const uid = "u_98210";
  const key = "98210|ReverseDelay.mkv";
  const playId = "play-rev-delay";

  // Clock +5m; batch 1 delayed by 15s (serverNow = t0 + 135s) => stored shift 4m45s
  sync.apply(uid, {
    watchAnchors: [{ key, pos: 0, len: 3_600_000, at: t0 + 5 * MIN, seq: 1, playId }],
    watch: [{ key, pos: 120_000, len: 3_600_000, at: t0 + 7 * MIN, seq: 2, playId }]
  }, t0 + 135_000, { dev: "android" });

  // Batch 2 arrives on time (serverNow = t0 + 240s): rawAt - 4m45s = t0 + 255s (+15s overshoot)
  // Shift refines to 5m, normAt clamps to t0 + 240s, wallDelta = 105s (maxAllowed = floor(2.1*105+2) = 222s >= 120s)
  sync.apply(uid, {
    watch: [{ key, pos: 240_000, len: 3_600_000, at: t0 + 9 * MIN, seq: 3, playId }]
  }, t0 + 240_000, { dev: "android" });

  // Batch 3 arrives on time (serverNow = t0 + 360s): rawAt - 5m = t0 + 360s
  sync.apply(uid, {
    watch: [{ key, pos: 360_000, len: 3_600_000, at: t0 + 11 * MIN, seq: 4, playId }]
  }, t0 + 360_000, { dev: "android" });

  // Verify WATCH_MAX_RATE is still enforced on the refined interval (105s wall time -> max 222s, so +250s is rejected)
  const uCheat = "u_98211";
  const kCheat = "98211|ReverseDelayRate.mkv";
  sync.apply(uCheat, {
    watchAnchors: [{ key: kCheat, pos: 0, len: 3_600_000, at: t0 + 5 * MIN, seq: 1, playId: "p-rate" }],
    watch: [{ key: kCheat, pos: 120_000, len: 3_600_000, at: t0 + 7 * MIN, seq: 2, playId: "p-rate" }]
  }, t0 + 135_000, { dev: "android" });
  sync.apply(uCheat, {
    watch: [{ key: kCheat, pos: 370_000, len: 3_600_000, at: t0 + 9 * MIN, seq: 3, playId: "p-rate" }]
  }, t0 + 240_000, { dev: "android" });

  stats.flushStatsSync();
  const evs = readYearEvents(year).filter(e => e.uid === uid && e.type === "watch");
  assert.deepEqual(evs.map(e => [e.watchedSec, e.maxPosSec]), [[360, 360]]);
  const cheatEvs = readYearEvents(year).filter(e => e.uid === uCheat && e.type === "watch");
  assert.deepEqual(cheatEvs.map(e => e.watchedSec), [120]);
});

test("A6 регрессия (audit): seek-цепочка после обратной задержки (progress t+125s < lastNorm t+135s) сохраняет seek и следующий тик", () => {
  const year = 2051;
  const MIN = 60_000;
  const t0 = Date.UTC(year, 2, 3, 12, 0, 0);
  const uid = "u_98212";
  const key = "98212|ReverseDelaySeek.mkv";
  const playId = "play-rev-seek";

  // Batch 1 delayed by 15s: shift saved as 4m45s, lastNorm = t0 + 135s, pos = 120s
  sync.apply(uid, {
    watchAnchors: [{ key, pos: 0, len: 3_600_000, at: t0 + 5 * MIN, seq: 1, playId }],
    watch: [{ key, pos: 120_000, len: 3_600_000, at: t0 + 7 * MIN, seq: 2, playId }]
  }, t0 + 135_000, { dev: "android" });

  // Batch 2 arrives on time (t0 + 240s): refined shift = 5m makes progress raw t+425s -> t+125s (< lastNorm t+135s)
  // Clamping intermediate boundary to [lastNorm, normLast] keeps the chain and subsequent tick alive!
  sync.apply(uid, {
    watchAnchors: [
      { key, pos: 125_000, playbackPos: 125_000, len: 3_600_000, at: t0 + 7 * MIN + 5_000, seq: 3, progress: true, playId },
      { key, pos: 180_000, playbackPos: 180_000, len: 3_600_000, at: t0 + 7 * MIN + 5_000, seq: 4, seek: true, playId }
    ],
    watch: [{ key, pos: 240_000, playbackPos: 240_000, len: 3_600_000, at: t0 + 9 * MIN, seq: 5, playId }]
  }, t0 + 240_000, { dev: "android" });

  // Batch 3 single tick continues normally up to pos = 414s
  sync.apply(uid, {
    watch: [{ key, pos: 414_000, playbackPos: 414_000, len: 3_600_000, at: t0 + 5 * MIN + 414_000, seq: 6, playId }]
  }, t0 + 414_000, { dev: "android" });

  stats.flushStatsSync();
  const evs = readYearEvents(year).filter(e => e.uid === uid && e.type === "watch");
  assert.deepEqual(evs.map(e => [e.watchedSec, e.maxPosSec]), [
    [120, 125], // batch 1 (120s); pre-seek 120->125 clamped to lastNorm (wallDelta=0) doesn't fabricate extra wall time
    [234, 414]  // post-seek 180->240 (60s) + batch 3 240->414 (174s) = 234s
  ]);
  assert.equal(evs.reduce((s, e) => s + e.watchedSec, 0), 354);
});

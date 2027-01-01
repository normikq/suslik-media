"use strict";

const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { once } = require("node:events");
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-stats-test-"));
process.env.STATS_ENABLED = "true";
process.env.GEMINI_API_KEY = "";
process.env.TMDB_API_KEY = "test-tmdb-key";
process.env.SITE_PASSWORD = "test-password";
process.env.PASSWORD_AUTH_ENABLED = "true";
process.env.DISCORD_BOT_TOKEN = "";
process.env.DISCORD_RECAP_WEBHOOK_URL = "https://discord.com/api/webhooks/123/test";

const config = require("../src/config");
const stats = require("../src/services/stats");
const recap = require("../src/services/recap");
const { searchPoster } = require("../src/services/posters");
const sync = require("../src/services/sync");
const rooms = require("../src/services/rooms");
const users = require("../src/services/users");
const recapRouter = require("../src/routes/recap");
const { validPng } = recapRouter;
const { pendingWriters } = require("../src/utils/json-writer");
const { recapWindow } = require("../src/utils/recap-session");

const U = "u_100";
const V = "u_200";
const T = Date.UTC(2027, 0, 3, 10);
const DAY = 86_400_000;

test.after(async () => {
  await stats.flushJournal();
  for (const writer of pendingWriters) {
    if (writer.flushAsync) await writer.flushAsync();
    else writer.flush();
  }
  fs.rmSync(config.DATA_DIR, { recursive: true, force: true });
});

function events(year = 2027) {
  const file = path.join(config.STATS_DIR, `events-${year}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
}

function tick(uid, key, ts, pos, options = {}) {
  const { receivedAt = ts, tracks, cid } = options;
  return sync.apply(uid, { watch: [{ key, pos, len: 2_400_000, at: ts, cid }], tracks }, receivedAt,
    { tz: "Europe/Moscow", dev: "android-tv" });
}

function watch(tid, ts, watchedSec, fields = {}) {
  return {
    v: 1, type: "watch", uid: U, tid, fileKey: tid + "|file.mkv", ts,
    endTs: ts + watchedSec * 1000, watchedSec, durSec: 7200, maxPosSec: watchedSec, ...fields
  };
}

test("sync совместим с миллисекундами, 2×, перемотками, простоем и выключенными субтитрами", () => {
  const fileKey = "42|Show.S01E02.2160p.HDR10.mkv";
  const cid = "s:show_s1:default";
  tick(U, fileKey, T, 60_000, { cid });
  assert.equal(stats.health().activeWatchSessions, 1);
  stats.expireSessions(T + 900_000);
  assert.equal(stats.health().activeWatchSessions, 0);
  assert.equal(events().length, 0);

  tick(U, fileKey, T + 10_000, 80_000, { cid, tracks: [
    { key: "m42", at: T + 10_000, audio: "Дубляж", spu: "__off__", quality: "2160p HDR10" }
  ] });
  tick(U, fileKey, T + 20_000, 1_000_000);
  tick(U, fileKey, T + 30_000, 100_000);
  tick(U, fileKey, T + 40_000, 990_000);
  tick(U, fileKey, T + 50_000, 1_020_000);
  tick(U, fileKey, T + 1_851_000, 2_000_000);
  tick(U, "43|idle.mkv", T + 1_851_000, 60_000);
  tick("shared", "44|guest.mkv", T, 60_000);

  const writer = pendingWriters.find(w => w.flush === stats.flushStatsSync);
  assert.ok(writer);
  writer.flush();
  const written = events();
  assert.equal(written.length, 1);
  assert.deepEqual(written[0], {
    v: 1, type: "watch", uid: U, fileKey, tid: "cid:" + cid, s: 1, e: 2,
    ts: T, endTs: T + 50_000, tz: "Europe/Moscow", dev: "android-tv",
    watchedSec: 40, maxPosSec: 1020, durSec: 2400, audio: "dub", sub: null, qual: "4k-hdr"
  });
});

test("копии прогресса сохраняются в sync, а журнал учитывает просмотр один раз", () => {
  const year = 2034;
  const start = Date.UTC(year, 1, 1);
  const file = "810|Film.1080p.mkv";
  const variant = "811|Film.2160p.mkv";
  const cid = "m:variant_test:default";

  for (const [uid, dev, offset] of [["u_810", "android", 0], ["u_811", "desktop-qt", 3]]) {
    for (const elapsed of [0, 60_000]) {
      const at = start + elapsed;
      const pos = 10_000 + elapsed;
      sync.apply(uid, { watch: [{ key: file, pos, len: 5_400_000, at, cid }] }, at, { dev });
      sync.apply(uid, { watch: [{ key: variant, pos, len: 5_400_000, at: at + offset, cid }] }, at + offset, { dev });
    }
    assert.deepEqual(sync.changesSince(uid).watch.map(({ key, pos }) => [key, pos]), [
      [file, 70_000], [variant, 70_000]
    ]);

    // После реальной смены версии следующее обновление приходит только от нового файла.
    sync.apply(uid, { watch: [
      { key: variant, pos: 100_000, len: 5_400_000, at: start + 90_000, cid }
    ] }, start + 90_000, { dev });
  }

  const series = "s:variant_test_s1:default";
  for (const elapsed of [0, 60_000]) {
    // Одинаковое время само по себе не делает две записи копиями.
    tick("u_813", file, start + elapsed, 10_000 + elapsed, { cid });
    tick("u_813", variant, start + elapsed, 90_000 + elapsed, { cid });
    for (const episode of [1, 2]) {
      tick("u_812", `812|Show.S01E0${episode}.mkv`, start + elapsed, 10_000 + elapsed, { cid: series });
    }
  }

  stats.expireSessions(start + 990_000);
  stats.flushStatsSync();
  for (const uid of ["u_810", "u_811"]) {
    assert.deepEqual(events(year).filter(event => event.uid === uid).map(({ fileKey, watchedSec, qual }) =>
      [fileKey, watchedSec, qual]), [[file, 60, "1080p"], [variant, 30, "4k"]]);
  }
  assert.deepEqual(events(year).filter(event => event.uid === "u_812").map(({ e, watchedSec }) =>
    [e, watchedSec]), [[1, 60], [2, 60]]);
  assert.deepEqual(events(year).filter(event => event.uid === "u_813").map(({ fileKey, watchedSec }) =>
    [fileKey, watchedSec]), [[file, 60], [variant, 60]]);
});

test("качество текущего файла важнее сохранённого качества другой версии", () => {
  const year = 2036;
  const start = Date.UTC(year, 1, 1);
  const uid = "u_820";
  const cases = [
    ["36820|Quality.Lake.2160p.HDR10.mkv", "1080p SDR", "4k-hdr"],
    ["36821|Quality.Collection.2160p/Quality.Forest.1080p.mkv", "2160p HDR10", "1080p"],
    ["36822|Quality.Hill.mkv", "2160p HDR10", "4k-hdr"],
    ["36823|Quality.Island.2160p.HDR10.mkv", "2160p SDR", "4k"]
  ];
  for (const [index, [fileKey, quality]] of cases.entries()) {
    const magnetId = fileKey.split("|")[0];
    const ts = start + index * 1_000;
    tick(uid, fileKey, ts, 10_000, { tracks: [{ key: "m" + magnetId, at: ts, quality }] });
    tick(uid, fileKey, ts + 60_000, 70_000);
  }

  stats.expireSessions(start + 960_000);
  stats.flushStatsSync();
  assert.deepEqual(events(year).filter(event => event.uid === uid).map(({ fileKey, qual }) => [fileKey, qual]),
    cases.map(([fileKey, , qual]) => [fileKey, qual]));
});

test("зеркальный прогресс без общего cid не скрывает реальную смену раздачи", () => {
  const year = 2037;
  const start = Date.UTC(year, 1, 1);
  const hd = "36830|Signal.2099.S01.1080p/Signal.2099.S01E01.1080p.mkv";
  const uhd = "36831|Signal.2099.S01.2160p/Signal.2099.S01E01.2160p.HDR10.mkv";
  const progress = (uid, key, elapsed, pos = 10_000 + elapsed) => {
    const at = start + elapsed;
    sync.apply(uid, { watch: [{ key, pos, len: 3_750_000, at }] }, at, { dev: "desktop-qt" });
  };

  for (const uid of ["u_830", "u_831"]) {
    for (const elapsed of [0, 60_000]) {
      progress(uid, hd, elapsed);
      progress(uid, uhd, elapsed + 3, 10_000 + elapsed);
    }
    assert.deepEqual(sync.changesSince(uid).watch.map(({ key, pos, cid }) => [key, pos, cid]),
      [[hd, 70_000, undefined], [uhd, 70_000, undefined]]);
  }
  // После смены качества прогресс поступает от новой раздачи.
  progress("u_831", uhd, 90_000);
  progress("u_831", uhd, 120_000);

  // Порядок прихода зеркальных записей может измениться между обновлениями.
  for (const [elapsed, first, second] of [[0, hd, uhd], [60_000, hd, uhd], [90_000, uhd, hd], [120_000, hd, uhd]]) {
    progress("u_835", first, elapsed);
    progress("u_835", second, elapsed);
  }

  const independent = [
    ["u_832", uhd, 30_000],
    ["u_833", uhd.replaceAll("2099", "2098"), 0],
    ["u_834", uhd.replace("E01", "E02"), 0]
  ];
  for (const [uid, key, posOffset] of independent) {
    for (const elapsed of [0, 60_000]) {
      progress(uid, hd, elapsed);
      progress(uid, key, elapsed, 10_000 + elapsed + posOffset);
    }
  }

  stats.expireSessions(start + 1_020_000);
  stats.flushStatsSync();
  const written = events(year);
  const views = uid => written.filter(event => event.uid === uid)
    .map(({ fileKey, watchedSec, qual }) => [fileKey, watchedSec, qual]);
  assert.deepEqual(views("u_830"), [[hd, 60, "1080p"]]);
  assert.deepEqual(views("u_831"), [[hd, 60, "1080p"], [uhd, 60, "4k-hdr"]]);
  assert.deepEqual(views("u_835"), [[hd, 60, "1080p"], [uhd, 30, "4k-hdr"], [hd, 30, "1080p"]]);
  assert.equal(stats.resolveTid("magnet:36830"), "magnet:36830");
  assert.equal(stats.resolveTid("magnet:36831"), "magnet:36831");
  for (const [uid, key] of independent) {
    assert.deepEqual(views(uid), [[hd, 60, "1080p"], [key, 60, "4k-hdr"]]);
  }
});

test("зеркальный прогресс с cid только у одной раздачи учитывается один раз", t => {
  const year = 2038;
  const start = Date.UTC(year, 1, 1);
  const hd = { key: "36840|Mirror.River.2025.1080p.mkv", cid: "m:mirror_river:default" };
  const uhd = { key: "36841|Mirror.River.2025.2160p.mkv" };
  const library = require("../src/services/library");
  const watchMagnet = library.watchMagnet;
  // У раздач разные названия в медиатеке, поэтому они ещё не связаны алиасом.
  t.mock.method(library, "watchMagnet", id => id === "36840" ? { name: "Зеркальная река.2025.1080p" } : watchMagnet(id));
  const progress = (uid, dev, release, elapsed, offset = 0) => {
    const at = start + elapsed + offset;
    const pos = 10_000 + elapsed;
    sync.apply(uid, { watch: [{ ...release, pos, len: 5_400_000, at }] }, at, { dev });
  };

  for (const [uid, dev, offset] of [["u_850", "desktop-qt", 3], ["u_851", "android", 0]]) {
    for (const elapsed of [0, 60_000]) {
      progress(uid, dev, hd, elapsed);
      progress(uid, dev, uhd, elapsed, offset);
    }
    assert.deepEqual(sync.changesSince(uid).watch.map(({ key, pos, cid }) => [key, pos, cid]),
      [[hd.key, 70_000, hd.cid], [uhd.key, 70_000, undefined]]);
    progress(uid, dev, uhd, 90_000);
    progress(uid, dev, uhd, 120_000);
  }

  const otherHd = { key: "36842|Mirror.Harbor.2025.1080p.mkv", cid: "m:a:default" };
  const otherUhd = { key: "36843|Mirror.Harbor.2025.2160p.mkv", cid: "m:b:default" };
  for (const elapsed of [0, 60_000]) {
    progress("u_852", "android", uhd, elapsed);
    progress("u_852", "android", hd, elapsed);
    progress("u_853", "android", otherHd, elapsed);
    progress("u_853", "android", otherUhd, elapsed);
  }

  stats.expireSessions(start + 1_020_000);
  stats.flushStatsSync();
  const written = events(year);
  assert.equal(stats.resolveTid("magnet:36840"), "cid:" + hd.cid);
  assert.equal(stats.resolveTid("magnet:36841"), "magnet:36841");
  const views = uid => written.filter(event => event.uid === uid)
    .map(({ tid, watchedSec, qual }) => [tid, watchedSec, qual]);
  for (const uid of ["u_850", "u_851"]) {
    assert.deepEqual(views(uid), [["cid:" + hd.cid, 60, "1080p"], ["magnet:36841", 60, "4k"]]);
  }
  assert.deepEqual(views("u_852"), [["magnet:36841", 60, "4k"]]);
  assert.deepEqual(views("u_853"), [["cid:" + otherHd.cid, 60, "1080p"], ["cid:" + otherUhd.cid, 60, "4k"]]);
});

test("алиасы объединяют избранное, просмотр и карточку TMDB", () => {
  const magnet = "magnet:48120";
  const cid = "cid:m:dune_2024:default";
  const canonical = "tmdb:movie:693134";
  stats.linkAlias(magnet, cid, T);
  stats.upsertTitleFromTmdb("Dune Part Two", { title: "Dune Part Two" }, {
    title: "Дюна: Часть вторая", genres: ["фантастика", "приключения"], runtime: 166
  }, { id: 693134, media_type: "movie" }, { cid: cid.slice(4) }, T);
  const updatedAt = stats.titles.metaUpdatedAt;
  stats.linkAlias(canonical, magnet, T);
  assert.equal(stats.titles.metaUpdatedAt, updatedAt);
  assert.equal(stats.resolveTid(stats.rawTid("Dune Part Two")), canonical);
  assert.equal(stats.resolveTid(magnet), canonical);
  stats.titles.aliases["magnet:91"] = "magnet:92";
  stats.titles.aliases["magnet:92"] = "magnet:91";
  assert.equal(stats.resolveTid("magnet:92"), stats.resolveTid("magnet:91"));
  delete stats.titles.aliases["magnet:91"];
  delete stats.titles.aliases["magnet:92"];
  const result = recap.aggregate([
    { type: "action", uid: U, ts: T, act: "favorite", tid: magnet },
    watch(cid, T, 3600, { maxPosSec: 7150 })
  ], U, 2027);
  assert.equal(result.titles.length, 1);
  assert.equal(result.topTitles[0].tid, canonical);
  assert.equal(result.topTitles[0].isFavoriteYear, 1);
});

test("досмотр требует реального просмотра и считает повторы отдельными кластерами", () => {
  const tid = "magnet:1";
  const scrub = watch(tid, T - 10 * DAY, 10, { maxPosSec: 7150 });
  assert.deepEqual(recap.completion([scrub], "movie"), { completed: false, rewatchCount: 0 });
  const first = watch(tid, T, 3600);
  const second = watch(tid, T + 15 * 3600_000, 3600, { maxPosSec: 7200 });
  assert.deepEqual(recap.completion([second, first, scrub], "movie"), { completed: true, rewatchCount: 0 });
  const rewatch = watch(tid, T + 11 * DAY, 7200);
  assert.deepEqual(recap.completion([rewatch, second, scrub, first], "movie"), { completed: true, rewatchCount: 1 });
  assert.equal(recap.completion([watch(tid, T, 3600, { durSec: 14400, maxPosSec: 14300 })], "movie").completed, true);
});

test("смена раздачи сохраняет неперекрытые минуты, параллельные вкладки ограничены временем", () => {
  const tid = "tmdb:movie:8";
  const first = watch(tid, T, 2400, { fileKey: "8|1080p.mkv" });
  const second = watch(tid, T + 2100_000, 2400, { fileKey: "9|4K.mkv" });
  const other = watch("magnet:10", T, 4500);
  const result = recap.aggregate([second, first, other], U, 2027, "Europe/Moscow");
  assert.equal(result.totalWatchedSec, 4500);
  assert.equal(result.titles.find(t => t.tid === tid).watchedSec, 4500);
  assert.equal(result.streak, 1);
  assert.equal(result.months[0], 4500);
});

test("комната считает только реальные пересечения потоков и завершает сегмент при sweep", t => {
  let now = T;
  t.mock.method(Date, "now", () => now);
  const host = { id: U, name: "First" };
  const peer = { id: V, name: "Second" };
  const room = rooms.getOrCreateChannelRoom("123456789", host);
  const act = action => rooms.handleRoomAction(room.id, host, { client_id: "host", ...action });
  assert.ok(rooms.joinRoom(room.id, host, "host").ok);
  assert.ok(act({ type: "change_file", file: { key: "48120|Dune.mkv" } }).ok);
  assert.ok(act({ type: "play" }).ok);
  now += 5400_000;
  assert.ok(rooms.joinRoom(room.id, peer, "peer").ok);
  assert.ok(rooms.joinRoom(room.id, peer, "peer").ok);
  now += 100_000;
  rooms.leaveRoom(room.id, "peer");
  now += 20_000;
  rooms.leaveRoom(room.id, "peer");
  now += 30_000;
  assert.ok(rooms.joinRoom(room.id, peer, "peer").ok);
  now += 120_000;
  rooms.leaveRoom(room.id, "peer", true);
  const leftAt = now;
  const file = { key: "12|Candidate.mkv", name: "Candidate" };
  assert.ok(rooms.suggestFile(room.id, host, file).ok);
  assert.ok(rooms.suggestFile(room.id, host, { key: "13|Other.mkv" }).ok);
  assert.ok(rooms.startPoll(room.id, host).ok);
  assert.equal(rooms.finishPoll(room), null);
  rooms.leaveRoom(room.id, "host", true);
  now += 301_000;
  rooms.sweepRooms();
  stats.flushStatsSync();
  const journal = events();
  const event = journal.find(e => e.roomId === room.id && e.type === "party_segment");
  assert.equal(event.source, "discord-activity");
  assert.equal(event.endedAt, now);
  assert.equal(event.members.find(m => m.uid === V).toTs, leftAt);
  assert.deepEqual(event.members.map(m => [m.uid, m.coPlayingSec, m.host, m.peersSec]), [
    [U, 240, true, { [V]: 240 }], [V, 240, false, { [U]: 240 }]
  ]);
  assert.equal(journal.some(e => e.roomId === room.id && e.type === "party_pick"), false);
});

test("forget_user обрезает собственную историю и сохраняет часы напарника", async () => {
  const a = users.findOrCreateUser({ id: "300", username: "Alice" });
  const b = users.findOrCreateUser({ id: "400", username: "Bob" });
  const base = Date.UTC(2028, 2, 1);
  const before = watch("magnet:20", base, 600, { uid: a.id });
  const after = watch("magnet:21", base + 601_000, 600, { uid: a.id });
  fs.writeFileSync(path.join(config.STATS_DIR, "events-2028.jsonl"), [before, after].map(e => JSON.stringify(e) + "\n").join(""));
  stats.onPartySegment({
    roomId: "time", tid: before.tid, fileKey: before.fileKey, startedAt: base, endedAt: base + 900_000,
    members: [a, b].map((u, i) => ({
      uid: u.id, fromTs: base, toTs: base + 900_000, coPlayingSec: 900,
      peersSec: { [i ? a.id : b.id]: 900 }, host: !i
    }))
  });
  await stats.flushJournal();
  assert.equal((await recap.getRecap(a.id, 2028)).totalWatchedSec, 1200);
  await stats.forgetUser(a.id, base + 600_000);
  await recap.invalidateUser(a.id);
  const own = await recap.getRecap(a.id, 2028);
  assert.equal(own.totalWatchedSec, 600);
  assert.equal(own.togetherSec, 300);
  assert.equal((await recap.getRecap(b.id, 2028)).peers[0].name, "Alice");

  await stats.optOut(a.id, true, base + 700_000);
  stats.onAction(a.id, "favorite", "magnet:21", base + 710_000);
  await stats.flushJournal();
  assert.equal(events(2028).some(e => e.type === "action" && e.uid === a.id), false);
  const peer = await recap.getRecap(b.id, 2028);
  assert.equal(peer.togetherSec, 900);
  assert.deepEqual(peer.peers[0], { uid: null, name: "Скрытый зритель", avatar: null, watchedSec: 900 });

  await stats.forgetUser(a.id, Date.UTC(2029, 0, 3));
  assert.equal((await recap.getRecap(a.id, 2028)).totalWatchedSec, 0);
  assert.equal((await recap.getRecap(b.id, 2028)).togetherSec, 900);
});

test("часовые слоты, Новый год, gzip и битые строки", async t => {
  t.mock.method(Date, "now", () => Date.UTC(2027, 11, 16));
  const evening = Date.UTC(2027, 2, 20, 18, 30);
  const night = watch("magnet:2", evening, 10_800, { tz: "Europe/Moscow" });
  const result = recap.aggregate([night], U, 2027);
  assert.deepEqual([result.hours[21], result.hours[22], result.hours[23], result.hours[0]], [1800, 3600, 3600, 1800]);
  assert.equal(result.dayBadge, "Ночной зритель");
  const noTz = recap.aggregate([{ ...night, tz: null }], U, 2027);
  assert.equal(noTz.dayBadge, null);
  assert.equal(noTz.streak, 0);
  assert.equal(noTz.totalWatchedSec, 10_800);

  const boundary = Date.UTC(2026, 11, 31, 22, 30);
  const uid = "u_333";
  const rows = [0, 1, 2].map(n => watch("magnet:" + (500 + n), boundary + n * 2400_000, 2400, { uid, tz: "Europe/Moscow" }));
  const file = path.join(config.STATS_DIR, "events-2026.jsonl");
  fs.writeFileSync(file + ".gz", zlib.gzipSync(rows.map(e => JSON.stringify(e)).join("\n") + "\n"));
  assert.deepEqual(await recap.getYears(uid, null), [2027]);
  assert.equal((await recap.getRecap(uid, 2027)).totalWatchedSec, 7200);
  assert.equal((await recap.getRecap(uid, 2026)).totalWatchedSec, 0);

  const skipped = stats.counters.stats_parse_skipped_lines;
  fs.writeFileSync(file, "broken\n" + JSON.stringify(rows[0]) + "\n");
  const reader = t.mock.method(stats, "readEvents");
  assert.deepEqual(await recap.getYears(uid, null), []);
  assert.equal(reader.mock.calls.filter(({ arguments: [name] }) => name === "events-2026.jsonl").length, 1);
  assert.equal(stats.counters.stats_parse_skipped_lines, skipped + 1);
  assert.equal((await recap.getRecap(uid, 2027)).totalWatchedSec, 2400);
  fs.writeFileSync(file, JSON.stringify(rows[0]) + "\n");
  assert.equal(stats.validateTz("Europe/Moscow"), "Europe/Moscow");
  assert.equal(stats.validateTz("A".repeat(65)), null);
  assert.equal(stats.requestMeta({ get: key => ({ "User-Agent": "Android BRAVIA" })[key] }).dev, "android-tv");
});

test("IANA-алиасы нормализуются, сохраняются в журнале и учитываются в часах просмотра", async () => {
  const invalid = stats.counters.stats_invalid_tz_count;
  for (const zone of ["Europe/Kyiv", "Europe/Kiev", "Asia/Kolkata", "Asia/Calcutta", "Etc/UTC"]) {
    const expected = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
    assert.equal(stats.validateTz(zone), expected);
    assert.equal(stats.validateTz(zone), expected);
  }
  assert.equal(stats.validateTz(undefined), null);
  assert.equal(stats.validateTz(""), null);

  const uid = "u_901";
  const year = 2032;
  const ts = Date.UTC(year, 1, 1, 20);
  const key = "901|alias.mkv";
  const meta = stats.requestMeta({ get: name => ({ "X-Suslik-Tz": "Etc/GMT-3" })[name] });
  assert.equal(meta.tz, "Etc/GMT-3");
  for (const elapsed of [0, 60_000]) {
    sync.apply(uid, { watch: [{ key, pos: elapsed + 1000, len: 2_400_000, at: ts + elapsed }] }, ts + elapsed, meta);
  }
  stats.expireSessions(ts + 960_000);
  await stats.flushJournal();
  assert.equal(events(year).find(event => event.uid === uid)?.tz, "Etc/GMT-3");
  const recapData = await recap.getRecap(uid, year);
  assert.equal(recapData.hours[23], 60);
  assert.equal(recapData.hours[20], 0);
  assert.equal(stats.counters.stats_invalid_tz_count, invalid);

  const invalidZones = ["Invalid/Zone", "Invalid/Zone", "Russian Standard Time", "+03:00", "\u221203:00", [], "A".repeat(65)];
  for (const zone of invalidZones) {
    assert.equal(stats.validateTz(zone), null);
  }
  assert.equal(stats.counters.stats_invalid_tz_count, invalid + invalidZones.length);
});

test("итоги учитывают локальную отсечку 16 декабря для событий и слотов", () => {
  const before = Date.UTC(2027, 11, 15, 20, 30);
  const after = before + 3600_000;
  const result = recap.aggregate([
    watch("magnet:31", before, 3600, { tz: "Europe/Moscow" }),
    watch("magnet:32", after, 1800),
    { type: "action", uid: U, ts: after, act: "add_magnet", tz: "Europe/Moscow" }
  ], U, 2027, "Europe/Moscow");
  assert.deepEqual(result.titles.map(title => title.tid), ["magnet:31"]);
  assert.equal(result.months[11], 1800);
  assert.equal(result.hours[23], 1800);
  assert.equal(result.hours[0], 0);
  assert.deepEqual(result.actions, {});

  const utc = recap.aggregate([
    watch("magnet:33", Date.UTC(2027, 11, 15, 23, 30), 1800),
    watch("magnet:34", Date.UTC(2027, 11, 16, 0, 30), 1800)
  ], U, 2027);
  assert.deepEqual(utc.titles.map(title => title.tid), ["magnet:33"]);
  assert.equal(utc.totalWatchedSec, 1800);
});

test("PNG: сигнатура, IHDR, размеры изображения и буфера", () => {
  const png = Buffer.alloc(33);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12);
  png.writeUInt32BE(4096, 16);
  png.writeUInt32BE(1, 20);
  assert.equal(validPng(png), true);
  assert.equal(validPng(png.subarray(0, 32)), false);
  assert.equal(validPng(Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)])), false);
  png.writeUInt32BE(4097, 16);
  assert.equal(validPng(png), false);
  png.writeUInt32BE(100, 16);
  png.write("IDAT", 12);
  assert.equal(validPng(png), false);
  png.write("IHDR", 12);
  png[0] = 0;
  assert.equal(validPng(png), false);
});

test("итог голосования записывает победителя и объединяет авторов, зрителей и плееры", () => {
  const host = { id: "u_700", name: "Host" };
  const proposer = { id: "u_701", name: "Proposer" };
  const voter = { id: "u_702", name: "Voter" };
  const player = { id: "u_703", name: "Player" };
  const room = rooms.getOrCreateChannelRoom("456789123", host);
  rooms.touchWatcher(room, host);
  rooms.touchWatcher(room, voter);
  assert.ok(rooms.joinRoom(room.id, player, "playing-member").ok);
  const a = { key: "704|Candidate.mkv", name: "Candidate", canonical_id: "m:candidate:default" };
  assert.ok(rooms.suggestFile(room.id, proposer, a).ok);
  assert.ok(rooms.suggestFile(room.id, host, { key: "705|Other.mkv" }).ok);
  assert.ok(rooms.startPoll(room.id, host).ok);
  assert.ok(rooms.vote(room.id, voter, a.key).ok);
  assert.ok(rooms.finishPollNow(room.id, host).ok);
  assert.ok(rooms.closeRoom(room.id, host).ok);
  stats.flushStatsSync();
  const pick = events(new Date().getUTCFullYear()).find(e => e.roomId === room.id && e.type === "party_pick");
  assert.equal(pick.proposedBy, proposer.id);
  assert.equal(pick.winnerTid, "cid:m:candidate:default");
  assert.deepEqual(pick.votes, { [voter.id]: pick.winnerTid });
  assert.equal(pick.participantsCount, 4);
});

test("API рекапа проверяет сезон, аккаунт и публикацию, сохраняя доступ к приватности", async t => {
  const express = require("express");
  const uid = users.findOrCreateUser({ id: "50901", username: "Viewer" }, "admin").id;
  let now = Date.UTC(2030, 11, 15, 20, 59);
  t.mock.method(Date, "now", () => now);
  for (const year of [2029, 2030, 2031]) {
    const ts = Date.UTC(year, 0, 5);
    const fixture = Array.from({ length: 3 }, (_, i) =>
      watch("magnet:" + (510 + i), ts + i * 2400_000, 2400, { uid, tz: "Europe/Moscow" }));
    fs.writeFileSync(path.join(config.STATS_DIR, `events-${year}.jsonl`), fixture.map(event => JSON.stringify(event)).join("\n") + "\n");
  }
  const app = express();
  app.use(express.json({ limit: "20kb" }));
  app.use((req, res, next) => {
    if (req.get("X-Test-Session") === "discord") {
      req.session = { authenticated: true, uid };
      req.activity = true;
    }
    if (req.get("X-Test-Session") === "shared") req.session = { authenticated: true };
    next();
  });
  app.use(recapRouter);
  app.use(require("../src/routes/history"));
  app.use(require("../src/routes/sync"));
  t.mock.method(require("../src/services/library"), "getLibrary", async () => ({ data: { magnets: [] } }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = globalThis.fetch;
  const discordConfig = {
    DISCORD_BOT_TOKEN: config.DISCORD_BOT_TOKEN,
    DISCORD_GUILD_ID: config.DISCORD_GUILD_ID,
    DISCORD_OWNER_ID: config.DISCORD_OWNER_ID,
    DISCORD_RECAP_WEBHOOK_URL: config.DISCORD_RECAP_WEBHOOK_URL,
    RECAP_FORCE_OPEN: config.RECAP_FORCE_OPEN
  };
  t.after(() => Object.assign(config, discordConfig));
  config.DISCORD_BOT_TOKEN = "test-bot";
  config.DISCORD_GUILD_ID = "123456789";
  config.DISCORD_OWNER_ID = "50901";
  config.RECAP_FORCE_OPEN = false;
  let voiceLookups = 0;
  t.mock.method(require("axios"), "get", async () => {
    voiceLookups++;
    return { data: { channel_id: "987654321" } };
  });
  const targets = [];
  let sent;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    targets.push(url);
    assert.ok(options.body instanceof FormData);
    sent = JSON.parse(options.body.get("payload_json"));
    assert.equal(options.body.get("files[0]").type, "image/png");
    return new Response(null, { status: targets.length === 1 ? 403 : 204 });
  });
  const tz = "Europe/Moscow";
  const session = { "X-Test-Session": "discord", "X-Suslik-Tz": tz };
  const list = () => client(base + "/api/recap/years", { headers: session });
  const read = year => client(base + "/api/recap?year=" + year, { headers: session });
  const closed = { error: "Итоги года откроются 16 декабря." };
  const notReady = { error: "Итоги за этот год ещё не готовы." };
  async function expectError(response, status, json) {
    const result = await response;
    assert.equal(result.status, status);
    assert.deepEqual(await result.json(), json);
  }
  const shareWithoutPng = year => client(base + "/api/recap/share?year=" + year, { method: "POST", headers: session });
  assert.equal((await client(base + "/api/recap/years")).status, 401);
  assert.equal((await client(base + "/api/recap/years", { headers: { "X-Test-Session": "shared" } })).status, 403);
  await expectError(list(), 403, closed);
  await expectError(read(2030), 403, closed);
  await expectError(shareWithoutPng(2030), 403, closed);
  now = Date.UTC(2030, 11, 15, 21);
  assert.deepEqual(recapWindow(now, tz), { open: true, maxYear: 2030 });
  assert.deepEqual(await (await list()).json(), { years: [2030, 2029] });
  const history = require("../src/services/history");
  const ratings = require("../src/services/ratings");
  const personalTid = "tmdb:movie:50901";
  ratings.set(uid, personalTid, 8, Date.UTC(2029, 11, 31, 23));
  ratings.set(uid, "tmdb:movie:50902", 5, Date.UTC(2030, 0, 1));
  ratings.set(uid, "tmdb:movie:50903", 2, Date.UTC(2030, 11, 31, 23));
  history.onWatchProgress(uid, "510|Film.mkv", null, { p: 180_000, l: 2_400_000, a: Date.UTC(2030, 0, 5) },
    { tid: "magnet:510", kind: "movie" });
  const response = await read(2030);
  const result = await response.json();
  assert.deepEqual(result.ratingsSummary, { count: 2, average: 6.5 });
  assert.equal(result.totalWatchedSec, 7200);
  const journal = fs.readFileSync(path.join(config.STATS_DIR, "events-2030.jsonl"), "utf8");
  const eraseHistory = route => client(base + route, { method: "DELETE", headers: session });
  assert.equal((await eraseHistory("/api/history/magnet:510")).status, 200);
  assert.equal(history.get(uid, "magnet:510"), null);
  history.markWatched(uid, personalTid, { completed: true });
  assert.equal((await eraseHistory("/api/history")).status, 200);
  assert.deepEqual(history.all(uid), []);
  assert.equal(fs.readFileSync(path.join(config.STATS_DIR, "events-2030.jsonl"), "utf8"), journal);
  assert.equal((await (await read(2030)).json()).totalWatchedSec, 7200);
  assert.equal(result.totalHours, 2);
  assert.ok(result.archetype.title);
  assert.equal((await client(base + "/api/admin/stats-health", { headers: session })).status, 200);

  const png = Buffer.alloc(33);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12);
  png.writeUInt32BE(1280, 16);
  png.writeUInt32BE(720, 20);
  const share = (query = "year=2030") => client(base + "/api/recap/share?" + query, {
    method: "POST", headers: { ...session, "Content-Type": "image/png" }, body: png
  });
  config.DISCORD_RECAP_WEBHOOK_URL = "";
  assert.equal((await share()).status, 503);
  config.DISCORD_RECAP_WEBHOOK_URL = discordConfig.DISCORD_RECAP_WEBHOOK_URL;
  assert.equal((await share("year=2031")).status, 404);
  assert.equal((await share("year=2030&mode=voice")).status, 502);
  assert.equal((await share()).status, 200);
  assert.equal(voiceLookups, 1);
  assert.deepEqual(targets, [
    "https://discord.com/api/v10/channels/987654321/messages", config.DISCORD_RECAP_WEBHOOK_URL
  ]);
  assert.match(sent.content, /Итоги 2030 года от <@50901>: \*\*2 ч\*\*/);
  assert.deepEqual(sent.allowed_mentions, { parse: [], users: ["50901"] });
  assert.equal((await share()).status, 429);
  await stats.flushJournal();
  assert.equal(events(2030).filter(e => e.uid === uid && e.act === "recap_share").length, 1);

  now = Date.UTC(2031, 0, 5, 20, 59);
  assert.deepEqual(recapWindow(now, tz), { open: true, maxYear: 2030 });
  assert.deepEqual(await (await list()).json(), { years: [2030, 2029] });
  assert.equal((await read(2029)).status, 200);
  await expectError(read(2031), 404, notReady);
  await expectError(shareWithoutPng(2031), 404, notReady);
  config.RECAP_FORCE_OPEN = true;
  await expectError(read(2031), 404, notReady);
  config.RECAP_FORCE_OPEN = false;
  now = Date.UTC(2031, 0, 5, 21);
  await expectError(list(), 403, closed);
  await expectError(read(2030), 403, closed);
  await expectError(shareWithoutPng(2030), 403, closed);

  now = Date.UTC(2031, 2, 10);
  config.RECAP_FORCE_OPEN = true;
  assert.deepEqual(recapWindow(now, tz), { open: true, maxYear: 2031 });
  assert.deepEqual(await (await list()).json(), { years: [2031, 2030, 2029] });
  assert.equal((await read(2031)).status, 200);
  config.RECAP_FORCE_OPEN = false;
  await expectError(list(), 403, closed);
  stats.onAction(uid, "add_magnet", "magnet:510");
  await stats.flushJournal();
  assert.ok(events(2031).some(e => e.uid === uid && e.act === "add_magnet"));
  const opt = await client(base + "/api/recap/opt-out", {
    method: "POST", headers: { ...session, "Content-Type": "application/json" }, body: '{"enabled":true}'
  });
  assert.deepEqual(await opt.json(), { enabled: true });
  assert.equal(users.getUser(uid).recap_opt_out, true);
  const key = "50901|Personal.mkv";
  const synced = await client(base + "/api/sync", {
    method: "POST", headers: { ...session, "Content-Type": "application/json" },
    body: JSON.stringify({ watch: [{ key, pos: 180_000, len: 2_400_000, at: now }] })
  });
  assert.equal(synced.status, 200);
  assert.equal((await synced.json()).accepted.watch, 1);
  const historyResponse = await client(base + "/api/history", { headers: session });
  assert.equal(historyResponse.status, 200);
  assert.equal((await historyResponse.json()).items[0].tid, "magnet:50901");
  await stats.flushJournal();
  assert.equal(events(2031).some(event => event.fileKey === key), false);
  assert.equal((await client(base + "/api/recap/history", { method: "DELETE", headers: session })).status, 204);
  assert.equal(history.get(uid, "magnet:50901").watchedSec, 180);
  assert.equal(ratings.get(uid, personalTid).s, 8);
});

test("платформа определяется для привязанных устройств, Activity и веб-сессий", () => {
  function device({ name, ua, activity, session, client }) {
    return stats.requestMeta({
      get: key => ({ "User-Agent": ua, "X-Suslik-Client": client })[key],
      activity, session, device: name ? { name } : undefined
    }).dev;
  }

  assert.equal(device({ name: "Suslik Media Windows", ua: "Mozilla/5.0" }), "desktop-qt");
  assert.equal(device({ name: "Suslik Media Android", ua: "okhttp/4.12.0" }), "android");
  assert.equal(device({ name: "Suslik Media TV", ua: "okhttp/4.12.0" }), "android-tv");
  assert.equal(device({ name: "Suslik Media Samsung TV" }), "tizen");
  assert.equal(device({ ua: "okhttp/4.12.0" }), "android");
  assert.equal(device({ ua: "Android BRAVIA" }), "android-tv");
  assert.equal(device({ ua: "Mozilla/5.0", session: { authenticated: true }, client: "unknown" }), "web");
  assert.equal(device({ ua: "Mozilla/5.0" }), null);
  assert.equal(device({ activity: true, name: "Suslik Media Windows" }), "discord");
  assert.equal(device({ activity: true, name: "Suslik Media Windows", client: "tizen" }), "tizen");
});

test("сырые имена совпадают с запросами постера, а алиасы повышают ранг", () => {
  const name = "Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.H.265-FLUX";
  assert.equal(stats.rawTid(name), stats.rawTid("Dune Part Two"));
  assert.equal(stats.rawTid("2012 (2009)"), stats.rawTid("2012"));
  assert.equal(stats.rawTid("Example.Movie.WEB-DL.x264.mkv"), stats.rawTid("Example Movie"));

  for (const [seasonOrEditionA, seasonOrEditionB] of [
    ["s:show_s1:default", "s:show_s2:default"],
    ["m:show_2022:theatrical", "m:show_2022:directors_cut"]
  ]) {
    const title = "Alias test " + seasonOrEditionA;
    const a = "cid:" + seasonOrEditionA;
    const b = "cid:" + seasonOrEditionB;
    stats.identify({ cid: seasonOrEditionA, name: title });
    stats.identify({ cid: seasonOrEditionB, name: title });
    assert.equal(stats.resolveTid(stats.rawTid(title)), a);
    assert.equal(stats.resolveTid(b), b);
  }

  const raw = stats.rawTid("Three alias levels");
  const magnet = stats.identify({ name: "Three alias levels", magnetId: 817 });
  stats.identify({ name: "Three alias levels", magnetId: 818 });
  assert.equal(stats.resolveTid(magnet), "magnet:817");
  assert.equal(stats.resolveTid("magnet:818"), "magnet:818");
  stats.linkAlias(magnet, "cid:m:three_alias_levels:default");
  stats.linkAlias("cid:m:three_alias_levels:default", "tmdb:movie:819");
  assert.equal(stats.resolveTid(raw), "tmdb:movie:819");
});

test("жанры TMDB стабильны в баннере, а кэш-хит восстанавливает карточку", async t => {
  const axios = require("axios");
  const tmdb = {
    id: 821, media_type: "tv", name: "Фантастический сериал", original_name: "Recap Genre Show",
    original_language: "ru", poster_path: "/recap-genre.jpg", genre_ids: [10765]
  };
  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/search/multi")) return { data: { results: [tmdb] } };
    if (url.endsWith("/tv/821")) {
      return { data: { genres: [{ id: 10765, name: "НФ и фэнтези" }], episode_run_time: [] } };
    }
    return { data: {} };
  });

  const release = "Recap.Genre.Show.2022.1080p.WEB-DL";
  const tid = "tmdb:tv:821";
  const { treeCache } = require("../src/services/alldebrid");
  treeCache.set(822, [{ path: release + ".S01E01.mkv" }]);
  t.after(() => treeCache.delete(822));
  const base = await searchPoster(tmdb.original_name, { magnetId: 822, type: "tv" });
  assert.deepEqual(base.genres, ["фантастика и фэнтези"]);
  assert.equal(stats.resolveTid("magnet:822"), tid);
  const updatedAt = stats.titles.metaUpdatedAt;
  const hero = await searchPoster(tmdb.original_name, { type: "tv", hero: true });
  assert.deepEqual(hero.genres, base.genres);
  assert.equal(stats.titles.metaUpdatedAt, updatedAt);

  delete stats.titles.items[tid];
  await searchPoster(tmdb.original_name, { type: "tv" });
  assert.deepEqual(stats.titles.items[tid].genres, base.genres);
  assert.equal(axios.get.mock.calls.filter(({ arguments: [url] }) => url.endsWith("/search/multi")).length, 1);
});

test("разрешение файла не превращается в сезон, а аниме и ffprobe учитываются", () => {
  const files = [
    ["831|Film.720x400.mkv", null, null],
    ["832|Film.704x396.mkv", null, null],
    ["833|[SubsPlease] Frieren - 04 (1080p).mkv", null, 4],
    ["834|Show/Season 2/E03.mkv", 2, 3],
    ["835|feature.mkv", null, null]
  ];
  const { store } = require("../src/services/mediatags");
  store.set("835", { t: ["Dolby Vision"], meta: { w: 3840, h: 2160 }, at: T });
  try {
    for (const [index, [key]] of files.entries()) {
      const ts = T + index * 1_000;
      tick("u_830", key, ts, 60_000);
      tick("u_830", key, ts + 10_000, 70_000);
    }
    stats.flushStatsSync();
  } finally {
    store.delete("835");
  }
  const watched = events().filter(event => event.type === "watch" && event.uid === "u_830");
  assert.deepEqual(watched.map(({ fileKey, s, e }) => [fileKey, s, e]), files);
  assert.equal(watched.at(-1).qual, "4k-hdr");
  const { titles } = recap.aggregate(watched, "u_830", 2027);
  assert.equal(titles.find(title => title.tid === "magnet:831").kind, "movie");
  assert.equal(titles.find(title => title.tid === "magnet:833").kind, "tv");
});

test("инвалидация работает при отсутствующем каталоге статистики", async t => {
  const original = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", (directory, ...args) => directory === config.STATS_DIR
    ? Promise.reject(Object.assign(new Error("Missing stats directory"), { code: "ENOENT" }))
    : original(directory, ...args));
  await recap.invalidateUser("u_840");
});

test("рекап прекращает повторять чтение постоянно меняющегося журнала", async t => {
  let version = 0;
  t.mock.method(stats, "filesSignature", async () => ({ "events-2093.jsonl": { size: ++version, mtimeMs: version } }));
  const read = t.mock.method(stats, "readEvents", async function* () {});
  await assert.rejects(recap.getRecap("u_902", 2093), { status: 503 });
  assert.equal(read.mock.callCount(), 3);
});

test("конфликтующий алиас сбрасывается только по подтверждённому году", async t => {
  const originalTid = "tmdb:movie:1576";
  stats.upsertTitleFromTmdb("Resident Evil", { title: "Resident Evil" }, {
    title: "Обитель зла", year: 2002, genres: ["ужасы", "боевик"], runtime: 100
  }, { id: 1576, media_type: "movie" }, {}, T);
  assert.equal(stats.resolveTid(stats.rawTid("Resident Evil")), originalTid);

  // Раздача без года в имени не должна связываться с фильмом 2002 года через raw:
  stats.identify({ magnetId: 9101, name: "Resident Evil", kind: "movie" });
  assert.equal(stats.resolveTid("magnet:9101"), "magnet:9101");

  // А раздача с совпадающим годом (2002) по-прежнему связывается
  stats.identify({ magnetId: 9102, name: "Resident Evil (2002)", kind: "movie" });
  assert.equal(stats.resolveTid("magnet:9102"), originalTid);

  // Конфликтующий алиас magnet -> tmdb:movie:1576 (2002) сбрасывается при появлении года 2026
  stats.titles.aliases["magnet:9103"] = originalTid;
  assert.equal(stats.resolveTid("magnet:9103"), originalTid);
  const beforeTouch = stats.titles.metaUpdatedAt;
  stats.identify({ magnetId: 9103, name: "Resident Evil", kind: "movie", year: 2026, trustedYear: 2026 });
  assert.equal(stats.titles.aliases["magnet:9103"], undefined);
  assert.equal(stats.resolveTid("magnet:9103"), "magnet:9103");
  assert.ok(stats.titles.metaUpdatedAt > beforeTouch);

  // Год из результата поиска не перепривязывает существующий алиас.
  stats.titles.aliases["magnet:9104"] = originalTid;
  stats.upsertTitleFromTmdb("Resident Evil", { title: "Resident Evil" }, {
    title: "Обитель зла", year: 2026, genres: ["ужасы"], runtime: 110
  }, { id: 910426, media_type: "movie" }, { magnetId: 9104 }, T + 1000);
  assert.equal(stats.resolveTid("magnet:9104"), originalTid);

  // Даже год из главного видеофайла не даёт разрешения менять существующий алиас.
  const axios = require("axios");
  const library = require("../src/services/library");
  const { treeCache } = require("../src/services/alldebrid");
  stats.titles.aliases["magnet:9105"] = originalTid;
  treeCache.set(9105, [
    { name: "sample.mkv", path: "sample.mkv", type: "file", size: 10_000 },
    { name: "Resident.Evil.2026.2160p.mkv", path: "Resident.Evil.2026.2160p.mkv", type: "file", size: 8_000_000_000 }
  ]);
  t.after(() => treeCache.delete(9105));
  t.mock.method(axios, "post", async url => {
    if (String(url).includes("/magnet/status")) {
      return {
        status: 200,
        data: {
          status: "success",
          data: {
            magnets: [{ id: 9105, filename: "Resident Evil", status: "Ready", statusCode: 4, size: 8_000_010_000 }]
          }
        }
      };
    }
    return { status: 200, data: { status: "success", data: { magnets: [] } } };
  });
  const built = await library.buildLibrary();
  const entry = built.magnets.find(m => m.id === 9105);
  assert.equal(entry.tid, originalTid);
  assert.equal(stats.resolveTid("magnet:9105"), originalTid);
});

test("число в названии не отвязывает оценки от фильма при обновлении библиотеки", () => {
  const { releaseYear } = require("../src/services/titles");
  const ratings = require("../src/services/ratings");
  assert.equal(releaseYear("2012"), null);
  assert.equal(releaseYear("2012 (2009).mkv"), 2009);
  assert.equal(releaseYear("Blade Runner 2049 (2017).mkv"), 2017);
  const tid = "tmdb:movie:14161";
  stats.upsertTitleFromTmdb("2012", null, { title: "2012", year: 2009 },
    { id: 14161, media_type: "movie" }, { magnetId: 9106 });
  ratings.set("u_9106", tid, 8);
  const refreshed = stats.identify({ magnetId: 9106, name: "2012", kind: "movie", year: 2012 });
  assert.equal(stats.resolveTid(refreshed), tid);
  assert.equal(ratings.get("u_9106", refreshed).s, 8);
});

test("комната и голосование не склеивают части сборника и не создают raw-алиас для AI-названия", async t => {
  const { treeCache } = require("../src/services/alldebrid");
  const aititle = require("../src/services/aititle");
  const part1 = "01. Party Matrix (1999).mkv";
  const part2 = "02. Party Reloaded (2003).mkv";
  treeCache.set(9201, [
    { name: part1, path: part1, type: "file", size: 2_000_000_000 },
    { name: part2, path: part2, type: "file", size: 2_000_000_000 }
  ]);
  const colKey9201 = aititle.keyOf("Party Matrix Trilogy", [{ path: part1 }, { path: part2 }]);
  aititle._load({
    r: { [colKey9201]: { base: "Матрица", original: "The Matrix", kind: "collection", year: 1999, edition: "default", status: "accepted", at: T, v: 8 } },
    i: { "9201": colKey9201 }
  });
  t.after(() => {
    treeCache.delete(9201);
    aititle.dropMagnet(9201);
  });

  const host = { id: "u_9201", name: "Host" };
  const room = rooms.createRoom(host, { key: `9201|${part1}`, ad_id: 9201, name: part1 });
  t.after(() => rooms.closeRoom(room.id, host));
  assert.equal(stats.resolveTid(stats.rawTid(part1)), stats.rawTid(part1));
  assert.equal(stats.resolveTid("magnet:9201"), "magnet:9201");

  const cand1 = { key: `9201|${part1}`, ad_id: 9201, name: part1, by: host.id };
  const cand2 = { key: `9201|${part2}`, ad_id: 9201, name: part2, by: host.id };
  room.candidates = [cand1, cand2];
  stats.onPartyPick(room, "poll", cand2, new Map([[host.id, cand2.key]]), T + 5000);
  assert.equal(stats.resolveTid(stats.rawTid(part1)), stats.rawTid(part1));
  assert.equal(stats.resolveTid(stats.rawTid(part2)), stats.rawTid(part2));
  assert.notEqual(stats.resolveTid(stats.rawTid(part1)), stats.resolveTid(stats.rawTid(part2)));

  // Для раздачи с принятым AI-названием комната не должна привязывать rawTid к magnet/cid.
  const aiName = "AI Room Unique Release 9202";
  const aiKey = aititle.keyOf(aiName, [{ path: "film.mkv" }]);
  aititle._load({
    r: { [aiKey]: { base: "Принятый фильм", original: "Accepted Film 9202", kind: "movie", year: 2024, edition: "default", status: "accepted", at: T, v: 8 } },
    i: { "9202": aiKey }
  });
  t.after(() => aititle.dropMagnet(9202));
  const aiRoom = rooms.createRoom(host, { key: "9202|film.mkv", ad_id: 9202, name: aiName });
  t.after(() => rooms.closeRoom(aiRoom.id, host));
  assert.equal(stats.resolveTid(stats.rawTid(aiName)), stats.rawTid(aiName));
});

test("постер части сборника привязывает raw-идентификатор к TMDB для Recap", async t => {
  const axios = require("axios");
  const { treeCache } = require("../src/services/alldebrid");
  const aititle = require("../src/services/aititle");
  const { posterIdentity } = require("../src/services/watch-titles");
  const part1 = "01. Recap Trilogy One (1999).mkv";
  const part2 = "02. Recap Trilogy Two (2003).mkv";
  treeCache.set(9203, [
    { name: part1, path: part1, type: "file", size: 2_000_000_000 },
    { name: part2, path: part2, type: "file", size: 2_000_000_000 }
  ]);
  const colKey9203 = aititle.keyOf("Recap Trilogy Collection", [{ path: part1 }, { path: part2 }]);
  aititle._load({
    r: { [colKey9203]: { base: "Трилогия", original: "Recap Trilogy", kind: "collection", year: 1999, edition: "default", status: "accepted", at: T, v: 8 } },
    i: { "9203": colKey9203 }
  });
  t.after(() => {
    treeCache.delete(9203);
    aititle.dropMagnet(9203);
  });

  // Клиентский запрос по очищенному названию без префикса "01." тоже находит часть сборника.
  const cleanedIdentity = posterIdentity("Recap Trilogy One (1999)", { magnetId: 9203 });
  assert.equal(cleanedIdentity.rawKey, stats.rawTid("Recap Trilogy One (1999)", true));

  t.mock.method(axios, "get", async url => {
    if (url.includes("/search/")) {
      return {
        data: {
          results: [{
            id: 92031, media_type: "movie", title: "Recap Trilogy One", original_title: "Recap Trilogy One",
            release_date: "1999-03-31", poster_path: "/trilogy1.jpg", genre_ids: [878, 28]
          }]
        }
      };
    }
    if (url.endsWith("/translations")) {
      return { data: { translations: [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Трилогия 1" } }] } };
    }
    if (url.endsWith("/movie/92031")) {
      return { data: { id: 92031, genres: [{ id: 878, name: "фантастика" }], runtime: 136 } };
    }
    return { data: {} };
  });

  const uid = "u_9203";
  sync.apply(uid, { watchAnchors: [{ key: `9203|${part1}`, pos: 0, len: 8_160_000, at: T }] }, T);
  sync.apply(uid, { watch: [{ key: `9203|${part1}`, pos: 600_000, len: 8_160_000, at: T + 600_000 }] }, T + 600_000);
  stats.flushStatsSync();

  const poster = await searchPoster(part1, { collectionPart: true, magnetId: 9203 });
  assert.equal(poster.title, "Трилогия 1");
  assert.equal(stats.resolveTid(stats.rawTid("Recap Trilogy One (1999)", true)), "tmdb:movie:92031");

  const watched = events().filter(event => event.type === "watch" && event.uid === uid);
  const summary = recap.aggregate(watched, uid, 2027);
  assert.equal(summary.titles[0].tid, "tmdb:movie:92031");
  assert.equal(summary.titles[0].runtimeMin, 136);
  assert.deepEqual(summary.genres.map(g => g.key), ["фантастика"]);
});

test("постеры одноимённых фильмов из разных сборников привязываются по году", async t => {
  const axios = require("axios");
  const { treeCache } = require("../src/services/alldebrid");
  const { watchIdentity, roomFileTid, libraryLocations } = require("../src/services/watch-titles");
  const originals = [
    { magnet: 9211, year: 1984, tmdb: 92111 },
    { magnet: 9212, year: 2021, tmdb: 92112 }
  ];
  const filename = year => `Recap.Remake.${year}.mkv`;
  for (const { magnet, year } of originals) {
    treeCache.set(magnet, [filename(year), `Recap.Sequel.${year + 2}.mkv`]
      .map(path => ({ path, size: 2_000_000_000 })));
  }
  t.after(() => originals.forEach(({ magnet }) => treeCache.delete(magnet)));
  t.mock.method(axios, "get", async url => {
    if (url.includes("/search/")) {
      return { data: { results: originals.map(({ year, tmdb }) => ({
        id: tmdb, media_type: "movie", title: "Recap Remake", original_title: "Recap Remake",
        release_date: `${year}-12-01`, poster_path: `/${year}.jpg`
      })) } };
    }
    return { data: url.endsWith("/translations") ? { translations: [] } : {} };
  });

  const keys = originals.map(({ magnet, year }) => `${magnet}|${filename(year)}`);
  const suffixed = "Recap.Remake.1984-Group.mkv";
  treeCache.set(9213, [suffixed, "Recap.Sequel.1986.mkv"].map(path => ({ path, size: 2_000_000_000 })));
  t.after(() => treeCache.delete(9213));
  assert.notEqual(watchIdentity(keys[0]).tid, watchIdentity(keys[1]).tid);
  assert.equal(watchIdentity(`9213|${suffixed}`).tid, watchIdentity(keys[0]).tid);
  const suffixedPoster = await searchPoster(suffixed, { collectionPart: true, magnetId: 9213 });
  assert.equal(suffixedPoster.year, "1984");
  for (const { magnet, year } of originals) {
    const poster = await searchPoster(filename(year), { collectionPart: true, magnetId: magnet, hero: year === 2021 });
    assert.equal(poster.year, String(year));
  }
  originals.forEach(({ tmdb }, i) => {
    const expected = `tmdb:movie:${tmdb}`;
    assert.equal(stats.resolveTid(watchIdentity(keys[i]).tid), expected);
    assert.equal(roomFileTid({ key: keys[i] }), expected);
  });
  const undated = stats.rawTid("Recap Remake");
  assert.equal(stats.resolveTid(undated), undated);

  const magnets = originals.map(({ magnet }) => ({
    id: magnet, name: "Recap Collection", statusCode: 4, files: treeCache.get(magnet)
  }));
  t.mock.method(require("../src/services/library"), "getCachedLibrary", async () => ({ data: { magnets } }));
  const locate = await libraryLocations();
  assert.equal(locate(undated, `9999|${filename(2021)}`).magnetId, 9212);
  assert.equal(locate("tmdb:movie:92111", keys[0]).targetPath, filename(1984));
  assert.equal(locate(stats.rawTid(suffixed, true), `9999|${suffixed}`).targetPath, filename(1984));
});

test("двуязычный запрос постера находит часть сборника на любом из двух языков", t => {
  const { treeCache } = require("../src/services/alldebrid");
  const { posterIdentity, watchIdentity } = require("../src/services/watch-titles");
  const releases = [
    { id: 9215, name: "Матрица (1999).mkv" },
    { id: 9216, name: "The Matrix (1999).mkv" }
  ];
  for (const { id, name } of releases) {
    treeCache.set(id, [name, "Matrix Reloaded (2003).mkv"].map(path => ({ path })));
  }
  t.after(() => releases.forEach(({ id }) => treeCache.delete(id)));

  for (const query of ["Матрица / The Matrix (1999)", "The Matrix / Матрица (1999)"]) {
    for (const { id, name } of releases) {
      const match = posterIdentity(query, { magnetId: id });
      assert.equal(match.fileName + ".mkv", name);
      assert.equal(match.expectedYear, 1999);
      assert.equal(match.rawKey, watchIdentity(id + "|" + name).tid);
    }
  }
});

test("части сборника одного года сохраняют подзаголовки в постерах, комнате и медиатеке", async t => {
  const axios = require("axios");
  const { treeCache } = require("../src/services/alldebrid");
  const { watchIdentity, posterIdentity, identifyRoomFile, roomFileTid, libraryLocations } = require("../src/services/watch-titles");
  const parts = [
    ["Матрица (2003) - Перезагрузка.mkv", "Матрица - Перезагрузка", 2003],
    ["Матрица (2003) - Революция.mkv", "Матрица - Революция", 2003],
    ["Che (2008) - Part One.mkv", "Che - Part One", 2008],
    ["Che (2008) - Part Two.mkv", "Che - Part Two", 2008],
    ["Nymphomaniac (2013) - Vol.1.mkv", "Nymphomaniac - Vol 1", 2013],
    ["Nymphomaniac (2013) - Vol.2.mkv", "Nymphomaniac - Vol 2", 2013]
  ];
  const magnetId = 9214;
  const files = parts.map(([path]) => ({ path, size: 2_000_000_000 }));
  treeCache.set(magnetId, files);
  t.after(() => treeCache.delete(magnetId));
  t.mock.method(require("../src/services/library"), "getCachedLibrary", async () => ({
    data: { magnets: [{ id: magnetId, name: "Film Collection", statusCode: 4, files }] }
  }));
  const requests = [];
  t.mock.method(axios, "get", async (url, opts) => {
    if (!url.includes("/search/")) return { data: url.endsWith("/translations") ? { translations: [] } : {} };
    requests.push(opts.params.query.toLowerCase());
    return { data: { results: parts.map(([, title, year], i) => ({
      id: 92140 + i, media_type: "movie", title, original_title: title,
      release_date: `${year}-12-01`, poster_path: `/part-${i}.jpg`
    })) } };
  });

  const ids = new Set();
  for (const [i, [file, title, year]] of parts.entries()) {
    const key = `${magnetId}|${file}`;
    const part = posterIdentity(file, { magnetId });
    assert.equal(part.fileName, `${title} (${year})`);
    const raw = watchIdentity(key).tid;
    assert.equal(part.rawKey, raw);
    ids.add(raw);
    assert.equal(identifyRoomFile({ key }), raw);
    assert.equal(roomFileTid({ key }), raw);
    const poster = await searchPoster(file, { collectionPart: true, magnetId });
    assert.ok(requests.includes(title.toLowerCase()), JSON.stringify(requests));
    assert.equal(poster.original, title);
    const tid = `tmdb:movie:${92140 + i}`;
    assert.equal(roomFileTid({ key }), tid);
    assert.equal((await libraryLocations())(tid, null).targetPath, file);
  }
  assert.equal(ids.size, parts.length);
});

test("hero-запрос для уже привязанного тайтла обогащает runtime и жанры в titles.items", async t => {
  const axios = require("axios");
  const { treeCache } = require("../src/services/alldebrid");
  const tid = "tmdb:movie:92041";
  treeCache.set(9204, [{ name: "Known.Hero.Film.2024.mkv", path: "Known.Hero.Film.2024.mkv", type: "file", size: 2_000_000_000 }]);
  t.after(() => treeCache.delete(9204));
  stats.upsertTitleFromTmdb("Known Hero Film", null, {
    title: "Known Hero Film", year: 2024, genres: []
  }, { id: 92041, media_type: "movie" }, { magnetId: 9204 }, T);
  assert.equal(stats.titles.items[tid].runtimeMin, null);

  t.mock.method(axios, "get", async url => {
    if (url.endsWith("/movie/92041")) {
      return {
        data: {
          id: 92041, title: "Известный фильм", original_title: "Known Hero Film", original_language: "en",
          release_date: "2024-05-01", poster_path: "/hero92041.jpg", runtime: 142,
          genres: [{ id: 18, name: "драма" }]
        }
      };
    }
    if (url.endsWith("/images")) return { data: { backdrops: [], logos: [] } };
    return { data: {} };
  });

  const hero = await searchPoster("Known Hero Film (2024)", { magnetId: 9204, hero: true });
  assert.equal(hero.runtime, 142);
  assert.equal(stats.titles.items[tid].runtimeMin, 142);
  assert.deepEqual(stats.titles.items[tid].genres, ["драма"]);
});

test("sync передаёт сезон из AI и сбрасывает номер серии для сборника в stats", t => {
  const { treeCache } = require("../src/services/alldebrid");
  const aititle = require("../src/services/aititle");
  const epPath = "Show - 01.mkv";
  treeCache.set(9205, [{ name: epPath, path: epPath, type: "file", size: 1_000_000_000 }]);
  const aiKey = aititle.keyOf("Show Season 2 Pack", [{ path: epPath }]);
  aititle._load({
    r: { [aiKey]: { base: "Шоу", original: "Show 9205", kind: "series", season: 2, year: 2023, edition: "default", status: "accepted", at: T, v: 8 } },
    i: { "9205": aiKey }
  });

  const col1 = "Ocean 11 (2001).mkv";
  const col2 = "Ocean 12 (2004).mkv";
  treeCache.set(9206, [
    { name: col1, path: col1, type: "file", size: 2_000_000_000 },
    { name: col2, path: col2, type: "file", size: 2_000_000_000 }
  ]);
  const colKey9206 = aititle.keyOf("Ocean Collection", [{ path: col1 }, { path: col2 }]);
  aititle._load({
    r: { [colKey9206]: { base: "Друзья Оушена", original: "Ocean's", kind: "collection", year: 2001, edition: "default", status: "accepted", at: T, v: 8 } },
    i: { "9206": colKey9206 }
  });
  t.after(() => {
    treeCache.delete(9205);
    treeCache.delete(9206);
    aititle.dropMagnet(9205);
    aititle.dropMagnet(9206);
  });

  const uid = "u_9205";
  sync.apply(uid, { watchAnchors: [{ key: `9205|${epPath}`, pos: 0, len: 2_400_000, at: T }] }, T);
  sync.apply(uid, { watch: [{ key: `9205|${epPath}`, pos: 300_000, len: 2_400_000, at: T + 300_000 }] }, T + 300_000);
  sync.apply(uid, { watchAnchors: [{ key: `9206|${col1}`, pos: 0, len: 6_000_000, at: T + 400_000 }] }, T + 400_000);
  sync.apply(uid, { watch: [{ key: `9206|${col1}`, pos: 300_000, len: 6_000_000, at: T + 700_000 }] }, T + 700_000);
  stats.flushStatsSync();

  const watched = events().filter(event => event.type === "watch" && event.uid === uid);
  const seriesEvent = watched.find(event => event.fileKey === `9205|${epPath}`);
  const collectionEvent = watched.find(event => event.fileKey === `9206|${col1}`);
  assert.equal(seriesEvent.s, 2);
  assert.equal(seriesEvent.e, 1);
  assert.equal(collectionEvent.s, null);
  assert.equal(collectionEvent.e, null);
});

test("unlinkMagnet отвязывает устаревший cid без TMDB при принятии нового AI-названия", t => {
  const aititle = require("../src/services/aititle");
  stats.identify({ magnetId: 9207, cid: "m:stale_client_cid_9207:default" });
  assert.equal(stats.resolveTid("magnet:9207"), "cid:m:stale_client_cid_9207:default");

  const key = aititle.keyOf("Fresh Release 9207", [{ path: "film.mkv" }]);
  aititle._load({
    r: { [key]: { base: "Новый фильм", original: "Fresh Film 9207", kind: "movie", year: 2025, edition: "default", status: "suggested", at: T, v: 8 } },
    i: { "9207": key }
  });
  t.after(() => aititle.dropMagnet(9207));

  const decided = aititle.decide({ id: 9207, name: "Fresh Release 9207", files: [{ path: "film.mkv" }] }, true);
  assert.equal(decided.status, "accepted");
  assert.equal(stats.resolveTid("magnet:9207"), "cid:m:fresh_film_9207_2025:default");
});

test("зеркалирование s:null vs s:1, явных копий без общего magnet, допуска desktop-qt 80 мс и разного durSec", () => {
  const year = 2048;
  const start = Date.UTC(year, 1, 1, 12);

  // 1. s: null, e: 1 vs s: 1, e: 1 (один и тот же cid)
  const cidCp = "s:cyberpunk_edgerunners:default";
  const cpNull = "812857748|Cyberpunk - Edgerunners - 01.mkv";
  const cpS1 = "803583176|Cyberpunk.Edgerunners.S01E01.mkv";
  for (const elapsed of [0, 60_000, 120_000]) {
    const at = start + elapsed;
    const pos = 10_000 + elapsed;
    sync.apply("u_930", { watch: [{ key: cpNull, pos, len: 1_492_000, at, cid: cidCp }] }, at, { dev: "desktop-qt" });
    sync.apply("u_930", { watch: [{ key: cpS1, pos, len: 1_492_000, at: at + 80, cid: cidCp }] }, at + 80, { dev: "desktop-qt" });
  }

  // 2. Несвязанные magnet:* с разными именами файлов (RU vs EN / разные релиз-группы)
  const brA = "937201643|Blade.Runner.2099.S01E02.1080p.WEB-DL.mkv";
  const brB = "937201751|Бегущий.по.лезвию.2099.S01E02.2160p.HDR.mkv";
  const hgA = "943634057|Голодные игры. Рассвет Жатвы.2026.1080p.mkv";
  const hgB = "943634072|The.Hunger.Games.Sunrise.on.the.Reaping.2026.2160p.mkv";
  for (const [uid, a, b, len] of [
    ["u_931", brA, brB, 3_600_000],
    ["u_932", hgA, hgB, 7_200_000]
  ]) {
    for (const elapsed of [0, 60_000]) {
      const at = start + elapsed;
      const pos = 30_000 + elapsed;
      sync.apply(uid, { watch: [{ key: a, pos, len, at }] }, at, { dev: "desktop-qt" });
      sync.apply(uid, { watch: [{ key: b, pos, len, at: at + 80, mirrored: true }] }, at + 80, { dev: "desktop-qt" });
    }
  }

  // Быстрое превью разных фильмов с разным pos или p === 0 не подавляется
  const prevA = "937300001|First.Preview.Film.2024.1080p.mkv";
  const prevB = "937300002|Second.Preview.Film.2025.2160p.mkv";
  for (const elapsed of [0, 60_000]) {
    const at = start + elapsed;
    sync.apply("u_933", { watch: [{ key: prevA, pos: elapsed, len: 5_000_000, at }] }, at, { dev: "desktop-qt" });
    sync.apply("u_933", { watch: [{ key: prevB, pos: elapsed === 0 ? 0 : 120_000, len: 6_200_000, at }] }, at, { dev: "desktop-qt" });
  }

  // 3. Зеркальный апдейт с другим durSec (1401 с вместо 1492 с) в середине и в конце файла
  const durCid = "s:dur_mirror_s1:default";
  const durA = "937400001|DurMirror.S01E01.1080p.mkv";
  const durB = "937400002|DurMirror.S01E01.2160p.mkv";
  for (const [elapsed, posA, posB] of [
    [0, 60_000, 60_000],
    [60_000, 120_000, 120_000],
    [120_000, 1_492_000, 1_401_000]
  ]) {
    const at = start + elapsed;
    sync.apply("u_934", { watch: [{ key: durA, pos: posA, len: 1_492_000, at, cid: durCid }] }, at, { dev: "desktop-qt" });
    sync.apply("u_934", { watch: [{ key: durB, pos: posB, len: 1_401_000, at: at + 80, cid: durCid }] }, at + 80, { dev: "desktop-qt" });
  }

  stats.expireSessions(start + 1_200_000);
  stats.flushStatsSync();
  const written = events(year);
  const byUid = uid => written.filter(e => e.uid === uid);

  assert.equal(byUid("u_930").length, 1);
  assert.equal(byUid("u_930")[0].fileKey, cpNull);
  assert.equal(byUid("u_930")[0].watchedSec, 120);

  assert.equal(byUid("u_931").length, 1);
  assert.equal(byUid("u_931")[0].watchedSec, 60);

  assert.equal(byUid("u_932").length, 1);
  assert.equal(byUid("u_932")[0].watchedSec, 60);
  assert.deepEqual(sync.changesSince("u_932").watch.map(e => e.key), [hgA, hgB]);

  assert.equal(byUid("u_933").length, 2);
  assert.deepEqual(byUid("u_933").map(e => e.fileKey), [prevA, prevB]);

  assert.equal(byUid("u_934").length, 1);
  assert.equal(byUid("u_934")[0].fileKey, durA);
  assert.equal(byUid("u_934")[0].durSec, 1492);
});

test("переключение между 4 раздачами одной серии за 14 минут не раздувает watchedSec", () => {
  const year = 2048;
  const start = Date.UTC(year, 2, 1, 18);
  const uid = "u_940";
  const cid = "s:switch_four_s1:default";
  const releases = [
    "94001|SwitchShow.S01E01.720p.mkv",
    "94002|SwitchShow.S01E01.1080p.mkv",
    "94003|SwitchShow.S01E01.1080p.Remux.mkv",
    "94004|SwitchShow.S01E01.2160p.HDR.mkv"
  ];
  // 14 минут = 840 с: R1 (0..180) -> R2 (180..360) -> R3 (360..540) -> R4 (540..720) -> возврат на R1 (720..840)
  const segments = [
    [0, 0, 180],
    [1, 180, 360],
    [2, 360, 540],
    [3, 540, 720],
    [0, 720, 840]
  ];
  for (const [idx, fromSec, toSec] of segments) {
    const key = releases[idx];
    for (let sec = fromSec; sec <= toSec; sec += 60) {
      const at = start + sec * 1000;
      sync.apply(uid, { watch: [{ key, pos: sec * 1000, len: 2_400_000, at, cid }] }, at, { dev: "desktop-qt" });
    }
  }

  stats.expireSessions(start + 2_000_000);
  stats.flushStatsSync();
  const evs = events(year).filter(e => e.uid === uid);
  const totalWatched = evs.reduce((sum, e) => sum + e.watchedSec, 0);
  assert.ok(totalWatched <= 840, `expected <= 840, got ${totalWatched}`);
  assert.equal(totalWatched, 840);
});

test("парсинг s/e: фильмы с числом в начале не становятся сериями, сериалы сохраняются", t => {
  const { episodeOf, watchIdentity } = require("../src/services/watch-titles");
  const aititle = require("../src/services/aititle");

  for (const movie of [
    "12.Angry.Men.(1957).BDRip.1080p.[envy].mkv",
    "28.Days.Later.2002.1080p.mkv",
    "21.Grams.(2003).mkv",
    "300.2006.1080p.mkv"
  ]) {
    assert.equal(episodeOf(movie), null, movie);
    const id = watchIdentity(`95001|${movie}`);
    assert.equal(id.kind, "movie", movie);
    assert.equal(id.s, null, movie);
    assert.equal(id.e, null, movie);
  }

  assert.deepEqual(episodeOf("01 - Pilot.mkv"), { season: null, episode: 1 });
  assert.deepEqual(episodeOf("05.mkv"), { season: null, episode: 5 });
  assert.deepEqual(episodeOf("Cyberpunk - Edgerunners - 05.mkv"), { season: null, episode: 5 });
  assert.deepEqual(episodeOf("Show.S01E05.mkv"), { season: 1, episode: 5 });

  // Если AI принял раздачу как movie, watchIdentity принудительно обнуляет s и e
  const aiKey = aititle.keyOf("Weird Numbered Film 95002", [{ path: "01.Weird.Film.mkv" }]);
  aititle._load({
    r: { [aiKey]: { base: "Странный фильм", original: "Weird Numbered Film 95002", kind: "movie", year: 2020, edition: "default", status: "accepted", at: T, v: 8 } },
    i: { "95002": aiKey }
  });
  t.after(() => aititle.dropMagnet(95002));
  const forced = watchIdentity("95002|01.Weird.Film.mkv");
  assert.equal(forced.kind, "movie");
  assert.equal(forced.s, null);
  assert.equal(forced.e, null);
});

test("recap объединяет s:null и s:1 в один эпизод и не дублирует доли по перекрытиям", () => {
  const tid = "tmdb:tv:96001";
  stats.titles.items[tid] = { tid, kind: "tv", title: "Edge Test", genres: ["фантастика", "драма"] };
  const start = Date.UTC(2027, 4, 1, 18);
  const evs = [
    watch(tid, start, 1200, {
      fileKey: "812857748|Cyberpunk - Edgerunners - 01.mkv",
      s: null, e: 1, durSec: 1492, maxPosSec: 1450,
      dev: "desktop-qt", audio: "dub", qual: "1080p", sub: "ru", tz: "Europe/Moscow"
    }),
    watch(tid, start, 1200, {
      fileKey: "803583176|Cyberpunk.Edgerunners.S01E01.mkv",
      s: 1, e: 1, durSec: 1492, maxPosSec: 1450,
      dev: "desktop-qt", audio: "dub", qual: "1080p", sub: "ru", tz: "Europe/Moscow"
    })
  ];
  const agg = recap.aggregate(evs, U, 2027, "Europe/Moscow");
  assert.equal(agg.totalWatchedSec, 1200);
  assert.equal(agg.episodes, 1);
  assert.equal(agg.titles.length, 1);
  assert.equal(agg.titles[0].completedUnits, 1);
  assert.equal(agg.titles[0].watchedSec, 1200);
  assert.equal(agg.titles[0].units.length, 1);
  assert.equal(agg.titles[0].units[0].key, `${tid}#S1E1`);
  assert.equal(agg.devices[0].watchedSec, 1200);
  assert.equal(agg.audio[0].watchedSec, 1200);
  assert.equal(agg.quality[0].watchedSec, 1200);
  assert.equal(agg.genres.reduce((s, g) => s + g.watchedSec, 0), 1200);
  assert.equal(agg.subtitleShare, 1);
});

test("зеркальный прогресс с обрезанием mirrorPos по короткой длительности варианта не создаёт дубль", () => {
  const year = 2049;
  const start = Date.UTC(year, 2, 1, 18);
  const uid = "u_941";
  const cid = "s:clamp_mirror_s1:default";
  const longKey = "94101|Cyberpunk - Edgerunners - 05.mkv";
  const shortKey = "94102|Cyberpunk.Edgerunners.S01E05.mkv";
  // Длинный вариант 1492 с, короткий 1401 с: при переходе через 1401 с клиент зажимает mirrorPos до 1401 с
  sync.apply(uid, {
    watch: [
      { key: longKey, pos: 1_350_000, len: 1_492_000, at: start, cid },
      { key: shortKey, pos: 1_350_000, len: 1_401_000, at: start, cid }
    ]
  }, start, { dev: "desktop-qt" });
  sync.apply(uid, {
    watch: [
      { key: longKey, pos: 1_420_000, len: 1_492_000, at: start + 70_000, cid },
      { key: shortKey, pos: 1_401_000, len: 1_401_000, at: start + 70_000, cid }
    ]
  }, start + 70_000, { dev: "desktop-qt" });

  stats.expireSessions(start + 2_000_000);
  stats.flushStatsSync();
  const evs = events(year).filter(e => e.uid === uid);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].fileKey, longKey);
  assert.equal(evs[0].watchedSec, 70);
  assert.equal(evs[0].durSec, 1492);
});

test("возврат на старую раздачу после переключения в ту же мс не дублирует время", () => {
  const year = 2050;
  const start = Date.UTC(year, 2, 1, 18);
  const uid = "u_942";
  const cid = "s:same_ms_switch_s1:default";
  const keyA = "94201|SwitchShow.S01E02.720p.mkv";
  const keyB = "94202|SwitchShow.S01E02.1080p.mkv";

  sync.apply(uid, { watch: [{ key: keyA, pos: 0, len: 2_400_000, at: start, cid }] }, start, { dev: "desktop-qt" });
  sync.apply(uid, { watch: [{ key: keyA, pos: 120_000, len: 2_400_000, at: start + 120_000, cid }] }, start + 120_000, { dev: "desktop-qt" });
  // Переключение на B в ту же миллисекунду с немного другой позицией, затем просмотр B до 300 с
  sync.apply(uid, { watch: [{ key: keyB, pos: 125_000, len: 2_400_000, at: start + 120_000, cid }] }, start + 120_000, { dev: "desktop-qt" });
  sync.apply(uid, { watch: [{ key: keyB, pos: 300_000, len: 2_400_000, at: start + 300_000, cid }] }, start + 300_000, { dev: "desktop-qt" });
  // Возврат на A на 360 с
  sync.apply(uid, { watch: [{ key: keyA, pos: 360_000, len: 2_400_000, at: start + 360_000, cid }] }, start + 360_000, { dev: "desktop-qt" });

  stats.expireSessions(start + 2_000_000);
  stats.flushStatsSync();
  const evs = events(year).filter(e => e.uid === uid);
  const totalWatched = evs.reduce((sum, e) => sum + e.watchedSec, 0);
  assert.ok(totalWatched <= 360, `expected <= 360, got ${totalWatched}`);
  assert.equal(totalWatched, 355);
});

test("несвязанные фильмы одного года с одинаковыми позициями записываются отдельно", () => {
  const year = 2051;
  const start = Date.UTC(year, 1, 1);
  const uid = "u_951";
  const first = "95101|Different.Movie.Alpha.2025.1080p.mkv";
  const second = "95102|Unrelated.Movie.Beta.2025.2160p.mkv";
  for (const sec of [0, 60]) {
    const at = start + sec * 1000;
    sync.apply(uid, { watch: [
      { key: first, pos: (10 + sec) * 1000, len: 5_400_000, at },
      { key: second, pos: (10 + sec) * 1000, len: 7_200_000, at: at + 250 }
    ] }, at + 250, { dev: "desktop-qt" });
  }
  stats.flushStatsSync();
  assert.deepEqual(events(year).filter(e => e.uid === uid).map(e => [e.fileKey, e.watchedSec]),
    [[first, 60], [second, 60]]);
});

test("разные файлы сериала без номеров серий сохраняют независимые сессии", () => {
  const year = 2051;
  const start = Date.UTC(year, 2, 1);
  const uid = "u_952";
  const cid = "s:unknown_episode_regression:default";
  const pilot = "95201|Pilot.mkv";
  const next = "95201|The Return.mkv";
  for (const sec of [0, 60, 120]) {
    tick(uid, pilot, start + sec * 1000, sec * 1000, { cid });
    tick(uid, next, start + (sec + 10) * 1000, (300 + sec) * 1000, { cid });
  }
  stats.flushStatsSync();
  assert.deepEqual(events(year).filter(e => e.uid === uid).map(e => [e.fileKey, e.e, e.watchedSec]),
    [[pilot, null, 120], [next, null, 120]]);
});

test("смена устройства не использует последний прогресс другого устройства", () => {
  const year = 2051;
  const start = Date.UTC(year, 3, 1);
  const cid = "s:device_switch_regression:default";
  const first = "95301|Show.S01E02.1080p.mkv";
  const second = "95302|Show.S01E02.2160p.mkv";
  for (const [uid, nextKey] of [["u_953", second], ["u_954", first]]) {
    for (const [seconds, key, dev] of [[0, first, "android"], [60, first, "android"],
      [90, nextKey, "desktop-qt"], [120, nextKey, "desktop-qt"]]) {
      const at = start + seconds * 1000;
      sync.apply(uid, { watch: [{ key, pos: seconds * 1000, len: 2_400_000, at, cid }] }, at, { dev });
    }
  }
  stats.flushStatsSync();
  for (const uid of ["u_953", "u_954"]) {
    assert.deepEqual(events(year).filter(e => e.uid === uid).map(e => [e.dev, e.watchedSec]),
      [["android", 60], ["desktop-qt", 30]]);
  }
});

test("завершение сохраняет фактический просмотр на 2× и прежнюю позицию для синхронизации", () => {
  const year = 2051;
  const start = Date.UTC(year, 4, 1);
  const key = "95501|Film.2025.mkv";
  const len = 1_802_000;
  for (const [uid, modern] of [["u_955", true], ["u_956", false]]) {
    for (const [seconds, actual] of [[0, 1750], [10, 1770], [20, 1790], [26, 1802]]) {
      const at = start + seconds * 1000;
      const pos = seconds >= 20 ? len : actual * 1000;
      sync.apply(uid, { watch: [{ key, pos, len, at, ...(modern ? { playbackPos: actual * 1000 } : {}) }] },
        at, { dev: "desktop-qt" });
      assert.equal(sync.changesSince(uid).watch[0].pos, pos);
    }
  }
  stats.flushStatsSync();
  const watches = events(year);
  assert.equal(watches.find(e => e.uid === "u_955").watchedSec, 52);
  assert.equal(watches.find(e => e.uid === "u_956").watchedSec, 43);
});

test("год в имени файла не скрывает номер эпизода известного сериала", () => {
  const { watchIdentity } = require("../src/services/watch-titles");
  const file = "01.Pilot.2025.1080p.mkv";
  const id = watchIdentity("95701|" + file, "s:dated_episode_regression:default");
  assert.deepEqual([id.kind, id.s, id.e], ["tv", null, 1]);
  assert.equal(watchIdentity("95702|" + file, "m:dated_movie_regression:default").e, null);
});

test("отчёт сохраняет плотный просмотр внутри длинной сессии с паузами", () => {
  const tid = "tmdb:movie:95801";
  const long = watch(tid, T, 30, { endTs: T + 600_000, fileKey: "95801|Film.mkv",
    dev: "android", audio: "dub", qual: "1080p", durSec: 1200, tz: "Europe/Moscow" });
  const dense = watch(tid, T + 100_000, 400, { fileKey: "95802|Film.mkv",
    dev: "desktop-qt", audio: "original", qual: "4k", sub: "ru", durSec: 1200, maxPosSec: 1190, tz: "Europe/Moscow" });
  const result = recap.aggregate([long, dense], U, 2027);
  assert.equal(result.totalWatchedSec, 410);
  assert.equal(result.titles[0].watchedSec, 410);
  assert.equal(result.titles[0].completedUnits, 0);
  assert.deepEqual(result.devices.map(e => [e.key, e.watchedSec]), [["desktop-qt", 400], ["android", 10]]);
  assert.deepEqual(result.audio.map(e => [e.key, e.watchedSec]), [["original", 400], ["dub", 10]]);
  assert.equal(result.subtitleShare, 400 / 410);
});

test("несвязанный торрент с несколькими файлами без номеров сохраняет каждый просмотр", () => {
  const year = 2052;
  const start = Date.UTC(year, 1, 1);
  const uid = "u_960";
  const first = "96001|Pilot.mkv";
  const second = "96001|The Return.mkv";
  for (const sec of [0, 60, 120]) {
    tick(uid, first, start + sec * 1000, sec * 1000);
    tick(uid, second, start + (sec + 10) * 1000, (300 + sec) * 1000);
  }
  stats.flushStatsSync();
  assert.deepEqual(events(year).filter(e => e.uid === uid).map(e => [e.fileKey, e.watchedSec]),
    [[first, 120], [second, 120]]);
});

test("старая и новая записи одной серии дедуплицируются в обоих порядках", () => {
  const year = 2052;
  const start = Date.UTC(year, 2, 1);
  const cid = "s:mixed_sync_regression:default";
  for (const [uid, order] of [["u_961", [false, true]], ["u_962", [true, false]], ["u_963", [true, true]]]) {
    for (const sec of [0, 60]) {
      const at = start + sec * 1000;
      const pos = (sec + 10) * 1000;
      sync.apply(uid, { watch: order.map((modern, i) => ({
        key: (96101 + i) + "|Show.S01E01.mkv", pos, len: 2_400_000, at, cid,
        ...(modern ? { playbackPos: pos } : {})
      })) }, at, { dev: "desktop-qt" });
    }
  }
  stats.flushStatsSync();
  const watches = events(year);
  for (const uid of ["u_961", "u_962"]) assert.deepEqual(watches.filter(e => e.uid === uid).map(e => e.watchedSec), [60]);
  assert.deepEqual(watches.filter(e => e.uid === "u_963").map(e => e.watchedSec), [60, 60]);
});

test("неизвестное устройство использует сохранённый прогресс после истечения сессии", () => {
  const year = 2052;
  const start = Date.UTC(year, 3, 1);
  const uid = "u_964";
  const key = "96401|Movie.mkv";
  const meta = { dev: "custom-client" };
  sync.apply(uid, { watch: [{ key, pos: 20_000, len: 2_400_000, at: start }] }, start, meta);
  const receivedAt = start + 1_900_000;
  stats.expireSessions(receivedAt);
  sync.apply(uid, { watch: [{ key, pos: 80_000, len: 2_400_000, at: start + 60_000 }] }, receivedAt, meta);
  stats.flushStatsSync();
  assert.deepEqual(events(year).filter(e => e.uid === uid).map(e => [e.dev, e.watchedSec]), [[null, 60]]);
});

test("зеркало другой карточки обновляет историю без второго события статистики", () => {
  const year = 2052;
  const start = Date.UTC(year, 4, 1);
  const uid = "u_965";
  const history = require("../src/services/history");
  const original = "96501|Original.Release.2025.mkv";
  const variant = "96502|Some.Other.Release.2025.mkv";
  for (const sec of [0, 60]) {
    const at = start + sec * 1000;
    const pos = (130 + sec) * 1000;
    sync.apply(uid, { watch: [
      { key: original, pos, len: 2_400_000, at, mirrored: true },
      { key: variant, pos, len: 2_400_000, at, playbackPos: pos }
    ] }, at, { dev: "desktop-qt" });
  }
  stats.flushStatsSync();
  assert.equal(history.get(uid, "magnet:96501").posMs, 190_000);
  assert.equal(history.get(uid, "magnet:96502").posMs, 190_000);
  assert.deepEqual(events(year).filter(e => e.uid === uid).map(e => [e.fileKey, e.watchedSec]), [[variant, 60]]);
});

test("название серии с годом одинаково распознаётся в комнате, синхронизации, сбросе и медиатеке", async t => {
  const library = require("../src/services/library");
  const { roomFileEpisode, identifyRoomFile, libraryLocations } = require("../src/services/watch-titles");
  const date = Date.UTC(2052, 5, 1);
  const uid = "u_966";
  const cid = "s:dated_room_regression:default";
  const tid = "tmdb:tv:96601";
  const path = "01.Pilot.2025.1080p.mkv";
  const source = "96601|" + path;
  const target = "96602|" + path;
  const other = "96601|02.Followup.2025.1080p.mkv";
  stats.linkAlias("cid:" + cid, tid, date);
  stats.linkAlias("magnet:96601", tid, date);
  stats.linkAlias("magnet:96602", tid, date);
  t.mock.method(library, "getCachedLibrary", async () => ({ data: { magnets: [
    { id: 96602, tid, name: "Dated Series", statusCode: 4, files: [{ path: "00.Intro.mkv" }, { path }] }
  ] } }));
  sync.apply(uid, { watch: [source, other].map(key => ({ key, pos: 400_000, len: 2_400_000, at: date, cid })) }, date);

  assert.deepEqual(roomFileEpisode(source), { season: null, episode: 1 });
  assert.deepEqual(roomFileEpisode("96603|" + path, cid), { season: null, episode: 1 });
  assert.equal(stats.resolveTid(identifyRoomFile({ key: target, canonical_id: cid })), tid);
  assert.equal(sync.lookup(uid, { key: "96603|" + path, cid }).progress.key, source);
  assert.equal((await libraryLocations())(tid, source).targetPath, path);

  sync.resetWatch(uid, tid, target, 1, 1, date + 1_000, cid);
  assert.equal(sync.lookup(uid, { key: source, cid }).progress.pos, 0);
  assert.equal(sync.lookup(uid, { key: other, cid }).progress.pos, 400_000);
});

test("просмотр на скорости 2× сохраняет единый totalWatchedSec в recap.aggregate", () => {
  const tid = "tmdb:movie:97001";
  const start = Date.UTC(2026, 4, 10, 12, 0, 0);
  const fast = watch(tid, start, 3600, {
    endTs: start + 1_800_000,
    fileKey: "97001|Fast2x.mkv",
    dev: "desktop-qt",
    tz: "UTC"
  });
  const agg = recap.aggregate([fast], U, 2026, "UTC");
  assert.equal(agg.totalWatchedSec, 3600);
  assert.equal(agg.titles[0].watchedSec, 3600);
  assert.equal(agg.devices[0].watchedSec, 3600);
  assert.equal(agg.hours[12], 3600);
  assert.equal(agg.months[4], 3600);
});

test("перекрытие Sparse + Dense разных тайтлов не размазывает плотный просмотр", () => {
  const start = Date.UTC(2026, 5, 1, 10, 0, 0);
  const sparse = watch("tmdb:movie:97002", start, 30, {
    endTs: start + 3_600_000,
    fileKey: "97002|Sparse.mkv",
    dev: "android",
    tz: "UTC"
  });
  const dense = watch("tmdb:movie:97003", start, 600, {
    endTs: start + 600_000,
    fileKey: "97003|Dense.mkv",
    dev: "desktop-qt",
    tz: "UTC"
  });
  const sameHour = recap.aggregate([sparse, dense], U, 2026, "UTC");
  assert.equal(sameHour.totalWatchedSec, 625);
  assert.equal(sameHour.hours[10], 625);
  assert.equal(sameHour.hours[11], 0);
  assert.equal(sameHour.months[5], 625);

  const crossStart = Date.UTC(2026, 5, 2, 10, 50, 0);
  const sparseCross = watch("tmdb:movie:97002", crossStart, 30, {
    endTs: crossStart + 3_600_000,
    fileKey: "97002|Sparse.mkv",
    dev: "android",
    tz: "UTC"
  });
  const denseCross = watch("tmdb:movie:97003", crossStart, 600, {
    endTs: crossStart + 600_000,
    fileKey: "97003|Dense.mkv",
    dev: "desktop-qt",
    tz: "UTC"
  });
  const crossHour = recap.aggregate([sparseCross, denseCross], U, 2026, "UTC");
  assert.equal(crossHour.totalWatchedSec, 625);
  assert.equal(crossHour.hours[10], 600);
  assert.equal(crossHour.hours[11], 25);
  assert.equal(crossHour.months[5], 625);
});

test("границы года и 15→16 декабря пропорционально обрезают watch-события", () => {
  const nyStart = Date.UTC(2025, 11, 31, 23, 50, 0);
  const nyEnd = Date.UTC(2026, 0, 1, 1, 0, 0);
  const nyWatch = watch("tmdb:movie:97004", nyStart, 4200, {
    endTs: nyEnd,
    fileKey: "97004|NewYear.mkv",
    dev: "desktop-qt",
    tz: "UTC"
  });
  const r2025 = recap.aggregate([nyWatch], U, 2025, "UTC");
  const r2026 = recap.aggregate([nyWatch], U, 2026, "UTC");
  assert.equal(r2025.totalWatchedSec, 0); // 31 декабря вне окна Recap 2025 (1 янв – 15 дек)
  assert.equal(r2026.totalWatchedSec, 3600);
  assert.equal(r2026.months[0], 3600);
  assert.equal(r2026.titles[0].watchedSec, 3600);

  const winStart = Date.UTC(2026, 11, 15, 23, 30, 0);
  const winEnd = Date.UTC(2026, 11, 16, 0, 30, 0);
  const winWatch = watch("tmdb:movie:97005", winStart, 3600, {
    endTs: winEnd,
    fileKey: "97005|Cutoff.mkv",
    dev: "desktop-qt",
    tz: "UTC"
  });
  const rCutoff = recap.aggregate([winWatch], U, 2026, "UTC");
  const monthSum = rCutoff.months.reduce((a, b) => a + b, 0);
  assert.equal(rCutoff.totalWatchedSec, 1800);
  assert.equal(monthSum, rCutoff.totalWatchedSec);
  assert.equal(rCutoff.titles[0].watchedSec, 1800);
  assert.equal(rCutoff.devices[0].watchedSec, 1800);
  assert.equal(rCutoff.hours[23], 1800);
});

test("ratingsSummary не включает оценку от 20 декабря в Recap того же года", async () => {
  const ratings = require("../src/services/ratings");
  const uid = "u_97006";
  const year = 2026;
  ratings.set(uid, "tmdb:movie:97006", 9, Date.UTC(year, 5, 10, 12));
  ratings.set(uid, "tmdb:movie:97007", 3, Date.UTC(year, 11, 20, 12));
  const result = await recap.getRecap(uid, year, "UTC");
  assert.deepEqual(result.ratingsSummary, { count: 1, average: 9 });
});

test("watchAnchor переживает задержку 16 мин до первого watch-тика, обычная сессия закрывается через 15 мин", () => {
  stats.flushStatsSync();
  const year = 2053;
  const t0 = Date.UTC(year, 2, 1, 12, 0, 0);
  const uid = "u_97008";
  const anchorKey = "97008|DelayedAnchor.mkv";
  const regularKey = "97009|RegularSession.mkv";
  sync.apply(uid, { watchAnchors: [{ key: anchorKey, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uid, { watch: [{ key: regularKey, pos: 0, len: 3_600_000, at: t0 }] }, t0);
  sync.apply(uid, { watch: [{ key: regularKey, pos: 60_000, len: 3_600_000, at: t0 + 60_000 }] }, t0 + 60_000);
  assert.equal(stats.health().activeWatchSessions, 2);

  // Через 16 мин обычная сессия (простой >= 15 мин) закрывается, а чистый anchor ещё ждёт (до 30 мин).
  stats.expireSessions(t0 + 960_000);
  assert.equal(stats.health().activeWatchSessions, 1);

  sync.apply(uid, { watch: [{ key: anchorKey, pos: 960_000, len: 3_600_000, at: t0 + 960_000 }] }, t0 + 960_000);
  stats.flushStatsSync();

  const evs = events(year).filter(e => e.uid === uid);
  assert.equal(evs.find(e => e.fileKey === anchorKey)?.watchedSec, 960);
  assert.equal(evs.find(e => e.fileKey === regularKey)?.watchedSec, 60);
});

test("поздняя перемотка заменяет первый якорь и исключает паузу из просмотра", () => {
  const year = 2054;
  const start = Date.UTC(year, 2, 1, 12);
  const uid = "u_97501";
  const key = "97501|Film.mkv";
  const len = 3_600_000;
  const dev = { dev: "desktop-qt" };

  sync.apply(uid, { watchAnchors: [{ key, pos: 10_000, len, at: start }] }, start, dev);
  const seekAt = start + 1_200_000;
  stats.expireSessions(seekAt);
  sync.apply(uid, {
    watchAnchors: [{ key, pos: 1_210_000, len, at: seekAt }],
    watch: [{ key, pos: 1_220_000, len, at: seekAt + 10_000 }]
  }, seekAt + 10_000, dev);
  stats.flushStatsSync();

  const recorded = events(year).filter(e => e.uid === uid);
  assert.deepEqual(recorded.map(e => [e.ts, e.endTs, e.watchedSec]), [[seekAt, seekAt + 10_000, 10]]);
});

test("перекрывающийся просмотр без часового пояса сохраняет часы по записи с поясом", () => {
  const start = Date.UTC(2027, 5, 1, 21);
  const unknown = watch("tmdb:movie:97502", start, 600, {
    fileKey: "97502|Unknown.mkv", tz: null
  });
  const known = watch("tmdb:movie:97503", start, 600, {
    fileKey: "97503|Known.mkv", tz: "Europe/Moscow"
  });

  for (const events of [[unknown, known], [known, unknown]]) {
    const result = recap.aggregate(events, U, 2027);
    assert.equal(result.totalWatchedSec, 600);
    assert.equal(result.hours[0], 600);
    assert.equal(result.hours.reduce((sum, sec) => sum + sec, 0), 600);
    assert.equal(result.dayBadge, "Ночной зритель");
  }
  const fast = { ...unknown, watchedSec: 1200 };
  const result = recap.aggregate([fast, known], U, 2027);
  assert.equal(result.totalWatchedSec, 1200);
  assert.equal(result.hours[0], 1200);
});

test("повторный якорь сохраняет начало непрерывного просмотра, явная перемотка меняет отсчёт", () => {
  const year = 2054;
  const start = Date.UTC(year, 3, 1, 12);
  for (const [uid, key, seek, untilAnchor] of [
    ["u_97601", "97601|Continuous.mkv", false, 8],
    ["u_97602", "97602|Seek.mkv", true, 30]
  ]) {
    const apply = (type, seconds, fields = {}) => {
      const at = start + seconds * 1000;
      sync.apply(uid, { [type]: [{ key, pos: seconds * 1000, len: 3_600_000, at, ...fields }] },
        at, { dev: "desktop-qt" });
    };
    apply("watchAnchors", 0);
    apply("watchAnchors", untilAnchor, seek ? { seek: true } : {});
    apply("watch", untilAnchor + 4);
  }
  stats.flushStatsSync();
  const watched = events(year).filter(e => ["u_97601", "u_97602"].includes(e.uid));
  assert.deepEqual(watched.map(e => [e.fileKey, e.ts, e.watchedSec]), [
    ["97601|Continuous.mkv", start, 12],
    ["97602|Seek.mkv", start + 30_000, 4]
  ]);
});

test("явный резервный часовой пояс имеет приоритет над поясом перекрывающейся записи", () => {
  const start = Date.UTC(2027, 5, 1, 21);
  const base = watch("tmdb:movie:97603", start, 600, { fileKey: "97603|NoZone.mkv", tz: null });
  const overlap = watch("tmdb:movie:97604", start, 600, { fileKey: "97604|KnownZone.mkv", tz: "Europe/Moscow" });
  for (const [zone, hour, badge] of [["UTC", 21, "Вечерний"], ["America/New_York", 17, "Дневной"]]) {
    const agg = recap.aggregate([base, overlap], U, 2027, zone);
    assert.equal(agg.totalWatchedSec, 600);
    assert.equal(agg.hours[hour], 600);
    assert.equal(agg.hours[0], 0);
    assert.equal(agg.dayBadge, badge);
  }
});

test("явная перемотка (seek: true) после паузы в активной сессии не засчитывает паузу как просмотр", () => {
  const year = 2055;
  const start = Date.UTC(year, 3, 2, 12);
  const uid = "u_97605";
  const key = "97605|ActiveSeek.mkv";
  const send = (type, sec, posSec, extra = {}) => {
    const at = start + sec * 1000;
    sync.apply(uid, { [type]: [{ key, pos: posSec * 1000, len: 7_200_000, at, playbackPos: posSec * 1000, ...extra }] },
      at, { dev: "desktop-qt", tz: "Europe/Moscow" });
  };
  send("watchAnchors", 0, 0);
  send("watch", 60, 60);
  // 5 минут паузы, затем явная перемотка вперёд и 20 с фактического просмотра
  send("watchAnchors", 360, 360, { seek: true });
  send("watch", 380, 380);
  stats.flushStatsSync();

  const watched = events(year).filter(e => e.uid === uid);
  assert.deepEqual(watched.map(e => [e.ts - start, e.watchedSec]), [
    [0, 60],
    [360_000, 20]
  ]);
});

test("явная перемотка назад сохраняет maxPosSec и не удваивает просмотр сцены", () => {
  const year = 2055;
  const start = Date.UTC(year, 3, 3, 12);
  const uid = "u_97606";
  const key = "97606|Rewind.mkv";
  const send = (type, seconds, posSec, extra = {}) => {
    const at = start + seconds * 1000;
    sync.apply(uid, { [type]: [{ key, pos: posSec * 1000, len: 7_200_000, at, playbackPos: posSec * 1000, ...extra }] },
      at, { dev: "desktop-qt" });
  };
  send("watchAnchors", 0, 1740);
  send("watch", 60, 1800);
  send("watchAnchors", 70, 1500, { seek: true });
  send("watchAnchors", 72, 1490, { seek: true });
  send("watch", 382, 1800);
  send("watch", 502, 1920);
  stats.flushStatsSync();

  const recorded = events(year).filter(e => e.uid === uid);
  assert.deepEqual(recorded.map(e => [e.ts - start, e.watchedSec, e.maxPosSec]), [
    [0, 60, 1800],
    [72_000, 120, 1920]
  ]);
});

test("recap разделяет непронумерованные файлы несвязанного magnet:* и не склеивает их в досмотренный фильм", () => {
  const tid = "magnet:70002";
  const pilotKey = "70002|Pilot.mkv";
  const returnKey = "70002|The Return.mkv";
  const first = watch(tid, T, 600, { fileKey: pilotKey, durSec: 2400, maxPosSec: 600, s: null, e: null });
  const second = watch(tid, T, 600, { fileKey: returnKey, durSec: 2400, maxPosSec: 2300, s: null, e: null });
  const result = recap.aggregate([first, second], U, 2027);
  assert.equal(result.titles.length, 1);
  const title = result.titles[0];
  assert.equal(title.tid, tid);
  assert.equal(title.units.length, 2);
  assert.deepEqual(title.units.map(u => u.key).sort(), [
    `${tid}#file:${pilotKey}`,
    `${tid}#file:${returnKey}`
  ]);
  assert.equal(title.watchedSec, 1200);
  assert.equal(result.totalWatchedSec, 600);
  assert.equal(title.completed, false);
  assert.equal(title.completedUnits, 0);
  assert.equal(result.movies, 0);
});

test("roomFileEpisode возвращает null для пронумерованного файла внутри сборника", t => {
  const { treeCache } = require("../src/services/alldebrid");
  const library = require("../src/services/library");
  const { roomFileEpisode, watchIdentity } = require("../src/services/watch-titles");
  const files = [
    { name: "1 - The Matrix (1999).mkv", path: "1 - The Matrix (1999).mkv", type: "file", size: 2_000_000_000 },
    { name: "2 - The Matrix Reloaded (2003).mkv", path: "2 - The Matrix Reloaded (2003).mkv", type: "file", size: 2_000_000_000 }
  ];
  const origWatchMagnet = library.watchMagnet;
  t.mock.method(library, "watchMagnet", id => Number(id) === 70001
    ? { id: 70001, name: "The Matrix Collection", files }
    : origWatchMagnet(id));
  treeCache.set(70001, files);
  t.after(() => treeCache.delete(70001));

  const fileKey = "70001|1 - The Matrix (1999).mkv";
  const identity = watchIdentity(fileKey);
  assert.equal(identity.collection, true);
  assert.equal(identity.s, null);
  assert.equal(identity.e, null);
  assert.equal(roomFileEpisode(fileKey), null);
});

test("non-seek якорь после явной перемотки назад не сбрасывает maxPosBeforeSeek", () => {
  const year = 2055;
  const t0 = Date.UTC(year, 3, 4, 12);
  const uid = "u_97607";
  const key = "97607|NonSeekAfterSeek.mkv";
  const send = (type, offsetSec, posSec, extra = {}) => {
    const at = t0 + offsetSec * 1000;
    sync.apply(uid, { [type]: [{ key, pos: posSec * 1000, len: 7_200_000, at, playbackPos: posSec * 1000, ...extra }] },
      at, { dev: "desktop-qt" });
  };
  send("watchAnchors", 0, 100);
  send("watch", 900, 1000);
  send("watchAnchors", 910, 200, { seek: true });
  send("watchAnchors", 920, 200, { seek: false });
  send("watch", 1720, 1000);
  stats.flushStatsSync();

  const watched = events(year).filter(e => e.uid === uid);
  const totalWatchedSec = watched.reduce((sum, e) => sum + e.watchedSec, 0);
  assert.equal(totalWatchedSec, 900);
  assert.deepEqual(watched.map(e => [e.ts - t0, e.watchedSec, e.maxPosSec]), [
    [0, 900, 1000]
  ]);
});

test("A11: classifySubtitleLang обрабатывает форматы, Unicode-границы, теги, двуязычные и структурированные языки", () => {
  const cases = [
    // Russian tokens
    ["ru", null, "ru"],
    ["rus", null, "ru"],
    ["russian", null, "ru"],
    ["рус", null, "ru"],
    ["русский", null, "ru"],
    ["русская", null, "ru"],
    ["русское", null, "ru"],
    ["русские", null, "ru"],
    ["русского", null, "ru"],
    ["[rus]", null, "ru"],
    ["Форсированные [rus]", null, "ru"],
    ["Надписи (rus)", null, "ru"],
    ["sub.RU_forced", null, "ru"],
    ["ru-RU", null, "ru"],
    ["RU-ru", null, "ru"],
    ["ru-Cyrl-RU", null, "ru"],
    ["  Русские   (Full)  ", null, "ru"],
    // English tokens
    ["en", null, "en"],
    ["eng", null, "en"],
    ["english", null, "en"],
    ["англ", null, "en"],
    ["английский", null, "en"],
    ["английская", null, "en"],
    ["английское", null, "en"],
    ["английские", null, "en"],
    ["английского", null, "en"],
    ["(eng)", null, "en"],
    ["Forced (ENG)", null, "en"],
    ["en-US", null, "en"],
    ["en-GB", null, "en"],
    ["track_en-US.srt", null, "en"],
    // Negative cases: must NOT match ru/en
    ["Entertaining", null, "other"],
    ["Rumanian", null, "other"],
    ["RUS2", null, "other"],
    ["2RUS", null, "other"],
    ["ENG3", null, "other"],
    ["Englishman", null, "other"],
    ["Runaway", null, "other"],
    ["Entry", null, "other"],
    ["foo-ru", null, "other"],
    ["ru-foo", null, "other"],
    ["en-route", null, "other"],
    ["non-english", null, "other"],
    ["re-run", null, "other"],
    ["ru-en", null, "other"],
    ["en-ru", null, "other"],
    ["русскийй", null, "other"],
    ["рус\u0301", null, "other"],
    ["rus\u0301", null, "other"],
    ["French", null, "other"],
    ["日本語", null, "other"],
    // Bilingual labels without structured lang -> other
    ["RUS / ENG", null, "other"],
    ["Русский + English", null, "other"],
    ["ru-RU & en-US", null, "other"],
    // Structured language priority
    ["English", "ru-RU", "ru"],
    ["Русские", "en-US", "en"],
    ["Русские", "fr-FR", "other"],
    ["English", "ja", "other"],
    ["Русские", "und", "ru"],
    ["English", "invalid-lang-code", "en"],
    ["Надписи (rus)", null, "ru"],
    ["Надписи (rus)", "", "ru"],
    ["Надписи (rus)", "123", "ru"]
  ];
  for (const [label, lang, expected] of cases) {
    assert.equal(stats.classifySubtitleLang(label, lang), expected, `label=${JSON.stringify(label)} lang=${JSON.stringify(lang)}`);
  }

  // other counts toward subtitleShare
  const agg = recap.aggregate([
    watch("magnet:111", T, 600, { sub: "other" }),
    watch("magnet:112", T + 700_000, 600, { sub: null })
  ], U, 2027);
  assert.equal(agg.subtitleShare, 0.5);
});

test("A1: __smart__ и __off__ дают sub: null и не увеличивают subtitleShare", () => {
  const year = 2056;
  const t0 = Date.UTC(year, 3, 1, 12);
  const uid = "u_97701";
  const cases = [
    ["97701|Smart.mkv", "__smart__", null],
    ["97702|Off.mkv", "__off__", null],
    ["97703|None.mkv", null, null],
    ["97704|Ru.mkv", "Надписи (rus)", "ru"],
    ["97705|Other.mkv", "Japanese", "other"]
  ];
  for (const [i, [key, spu]] of cases.entries()) {
    const at = t0 + i * 200_000;
    const mid = key.split("|")[0];
    sync.apply(uid, {
      tracks: spu === null ? [] : [{ key: "m" + mid, spu, at }],
      watch: [{ key, pos: 0, len: 3_600_000, at }]
    }, at, { dev: "android" });
    sync.apply(uid, { watch: [{ key, pos: 60_000, len: 3_600_000, at: at + 60_000 }] }, at + 60_000, { dev: "android" });
  }
  stats.flushStatsSync();
  const evs = events(year).filter(e => e.uid === uid);
  assert.deepEqual(evs.map(e => [e.fileKey, e.sub]), cases.map(([k, , s]) => [k, s]));
  const agg = recap.aggregate(evs, uid, year);
  assert.equal(agg.subtitleShare, 2 / 5);
});

test("A6: коррекция спешащих часов +5 мин, порядок массивов, повтор через минуту и перезапуск", async () => {
  const year = 2057;
  const serverNow = Date.UTC(year, 4, 10, 12, 2, 0);
  const uid = "u_97801";
  const key = "97801|ClockSkew.1080p.mkv";
  const anchorRaw = Date.UTC(year, 4, 10, 12, 5, 0);
  const watchRaw = Date.UTC(year, 4, 10, 12, 7, 0);
  const body = {
    watch: [{ key, pos: 120_000, len: 3_600_000, at: watchRaw }],
    watchAnchors: [{ key, pos: 0, len: 3_600_000, at: anchorRaw }]
  };

  // First call: 12:05 -> 12:07 at serverNow 12:02 => normalized 12:00 -> 12:02, exactly 120s
  const r1 = sync.apply(uid, body, serverNow, { dev: "desktop-qt", tz: "Europe/Moscow" });
  assert.deepEqual(r1, { watch: 1, tracks: 0 });
  const p1 = sync.getProgress(uid, key);
  assert.equal(p1.pos, 120_000);
  assert.equal(p1.at, serverNow);
  assert.equal(sync.changesSince(uid, serverNow, serverNow).watch.length, 1);

  // Retry 1 minute later (still in future relative to serverNow + 60s) => deduplicated, no re-credit
  const r2 = sync.apply(uid, body, serverNow + 60_000, { dev: "desktop-qt", tz: "Europe/Moscow" });
  assert.deepEqual(r2, { watch: 0, tracks: 0 });
  assert.equal(sync.getProgress(uid, key).at, serverNow);

  // Retry 10 minutes later (now in the past relative to serverNow + 600s) => still deduplicated
  const r3 = sync.apply(uid, body, serverNow + 600_000, { dev: "desktop-qt", tz: "Europe/Moscow" });
  assert.deepEqual(r3, { watch: 0, tracks: 0 });

  // Different input ordering (watchAnchors first) on another user gives identical result
  const uid2 = "u_97802";
  const key2 = "97802|OrderTest.mkv";
  sync.apply(uid2, {
    watchAnchors: [{ key: key2, pos: 0, len: 3_600_000, at: anchorRaw }],
    watch: [{ key: key2, pos: 120_000, len: 3_600_000, at: watchRaw }]
  }, serverNow, { dev: "android", tz: "Europe/Moscow" });

  // Flush sync.json and simulate checking persisted dedup map after reload
  const syncWriter = pendingWriters.find(w => w.flush && w !== pendingWriters.find(x => x.flush === stats.flushStatsSync));
  for (const w of pendingWriters) if (w.flushAsync) await w.flushAsync(); else w.flush();
  const savedSync = JSON.parse(fs.readFileSync(config.SYNC_FILE, "utf8"));
  assert.ok(savedSync[uid]?.cp && Object.keys(savedSync[uid].cp).length === 1);
  assert.equal(syncWriter !== undefined, true);

  stats.flushStatsSync();
  const evs1 = events(year).filter(e => e.uid === uid);
  assert.equal(evs1.length, 1);
  assert.equal(evs1[0].ts, Date.UTC(year, 4, 10, 12, 0, 0));
  assert.equal(evs1[0].endTs, serverNow);
  assert.equal(evs1[0].watchedSec, 120);

  const evs2 = events(year).filter(e => e.uid === uid2);
  assert.equal(evs2.length, 1);
  assert.equal(evs2[0].ts, Date.UTC(year, 4, 10, 12, 0, 0));
  assert.equal(evs2[0].endTs, serverNow);
  assert.equal(evs2[0].watchedSec, 120);
});

test("A6: консервативная обработка одиночных будущих записей, превышения лимита, смешанных часов, зеркал и конфликтов old", async () => {
  const year = 2057;
  const serverNow = Date.UTC(year, 4, 11, 12, 2, 0);
  const MIN = 60_000;

  // 1. Single future watch tick: progress clamped to serverNow, no credited seconds
  const uSingle = "u_97810";
  sync.apply(uSingle, { watch: [{ key: "97810|Single.mkv", pos: 60_000, len: 3_600_000, at: serverNow - 120_000 }] }, serverNow - 120_000);
  sync.apply(uSingle, { watch: [{ key: "97810|Single.mkv", pos: 180_000, len: 3_600_000, at: serverNow + 5 * MIN }] }, serverNow);
  assert.equal(sync.getProgress(uSingle, "97810|Single.mkv").at, serverNow);
  assert.equal(sync.getProgress(uSingle, "97810|Single.mkv").pos, 180_000);

  // 2. Skew over 10-minute limit (+12 min): no restored interval credit
  const uOver = "u_97811";
  sync.apply(uOver, {
    watchAnchors: [{ key: "97811|Over.mkv", pos: 0, len: 3_600_000, at: serverNow + 10 * MIN }],
    watch: [{ key: "97811|Over.mkv", pos: 120_000, len: 3_600_000, at: serverNow + 12 * MIN }]
  }, serverNow);
  assert.equal(sync.getProgress(uOver, "97811|Over.mkv").at, serverNow);

  // 3. Mixed clocks in same request: valid future pair shifts by its own 5 min, normal pair stays untouched, single future tick does not shift others
  const uMixed = "u_97812";
  sync.apply(uMixed, {
    watchAnchors: [
      { key: "97812|Fast.mkv", pos: 0, len: 3_600_000, at: serverNow + 3 * MIN },
      { key: "97812|Normal.mkv", pos: 0, len: 3_600_000, at: serverNow - 2 * MIN }
    ],
    watch: [
      { key: "97812|Fast.mkv", pos: 120_000, len: 3_600_000, at: serverNow + 5 * MIN },
      { key: "97812|Normal.mkv", pos: 120_000, len: 3_600_000, at: serverNow },
      { key: "97812|Outlier.mkv", pos: 60_000, len: 3_600_000, at: serverNow + 20 * MIN }
    ]
  }, serverNow);

  // 4. Mirror cannot be used as shift anchor
  const uMirror = "u_97813";
  sync.apply(uMirror, {
    watchAnchors: [{ key: "97813|MirrorOnly.mkv", pos: 0, len: 3_600_000, at: serverNow + 3 * MIN, mirrored: true }],
    watch: [{ key: "97813|MirrorOnly.mkv", pos: 120_000, len: 3_600_000, at: serverNow + 5 * MIN, mirrored: true }]
  }, serverNow);

  // 5. old BEFORE normalized interval (11:55 < 12:00) -> accepted, credits 120s
  const uOldBefore = "u_97814";
  sync.apply(uOldBefore, { watch: [{ key: "97814|OldBefore.mkv", pos: 0, len: 3_600_000, at: serverNow - 7 * MIN }] }, serverNow - 7 * MIN);
  sync.apply(uOldBefore, {
    watchAnchors: [{ key: "97814|OldBefore.mkv", pos: 0, len: 3_600_000, at: serverNow + 3 * MIN }],
    watch: [{ key: "97814|OldBefore.mkv", pos: 120_000, len: 3_600_000, at: serverNow + 5 * MIN }]
  }, serverNow);

  // 6. old INSIDE normalized interval (12:01 in [12:00, 12:02]) -> conflict: progress updates to 12:02, 0s credited
  const uOldInside = "u_97815";
  sync.apply(uOldInside, { watch: [{ key: "97815|OldInside.mkv", pos: 60_000, len: 3_600_000, at: serverNow - MIN }] }, serverNow - MIN);
  sync.apply(uOldInside, {
    watchAnchors: [{ key: "97815|OldInside.mkv", pos: 0, len: 3_600_000, at: serverNow + 3 * MIN }],
    watch: [{ key: "97815|OldInside.mkv", pos: 120_000, len: 3_600_000, at: serverNow + 5 * MIN }]
  }, serverNow);
  assert.equal(sync.getProgress(uOldInside, "97815|OldInside.mkv").pos, 120_000);
  assert.equal(sync.getProgress(uOldInside, "97815|OldInside.mkv").at, serverNow);

  // 7. old AFTER normalized interval (12:05 > 12:02) -> rejected by freshness, progress unchanged, 0s credited
  const uOldAfter = "u_97816";
  sync.apply(uOldAfter, { watch: [{ key: "97816|OldAfter.mkv", pos: 300_000, len: 3_600_000, at: serverNow + 3 * MIN }] }, serverNow + 3 * MIN);
  sync.apply(uOldAfter, {
    watchAnchors: [{ key: "97816|OldAfter.mkv", pos: 0, len: 3_600_000, at: serverNow + 3 * MIN }],
    watch: [{ key: "97816|OldAfter.mkv", pos: 120_000, len: 3_600_000, at: serverNow + 5 * MIN }]
  }, serverNow);
  assert.equal(sync.getProgress(uOldAfter, "97816|OldAfter.mkv").pos, 300_000);

  // 8. 2x speed, huge position jump, playbackPos near end of file, forget_user inside interval, day boundary
  const uRates = "u_97817";
  // 2x: 240s in 120s -> valid (<= 254s)
  sync.apply(uRates, {
    watchAnchors: [{ key: "97817|Speed2x.mkv", pos: 0, len: 3_600_000, at: serverNow + 3 * MIN }],
    watch: [{ key: "97817|Speed2x.mkv", pos: 240_000, len: 3_600_000, at: serverNow + 5 * MIN }]
  }, serverNow);
  // Huge jump: 600s in 120s -> 0s
  sync.apply(uRates, {
    watchAnchors: [{ key: "97827|Jump.mkv", pos: 0, len: 3_600_000, at: serverNow + 3 * MIN }],
    watch: [{ key: "97827|Jump.mkv", pos: 600_000, len: 3_600_000, at: serverNow + 5 * MIN }]
  }, serverNow);
  // Near EOF with playbackPos: credits playbackPos delta (115s), not synthetic pos=len (120s)
  sync.apply(uRates, {
    watchAnchors: [{ key: "97837|Eof.mkv", pos: 3_480_000, playbackPos: 3_480_000, len: 3_600_000, at: serverNow + 3 * MIN }],
    watch: [{ key: "97837|Eof.mkv", pos: 3_600_000, playbackPos: 3_595_000, len: 3_600_000, at: serverNow + 5 * MIN }]
  }, serverNow);

  // Reset history inside normalized interval -> conflict, 0s credited
  const uReset = "u_97818";
  await stats.forgetUser(uReset, serverNow - MIN);
  sync.apply(uReset, {
    watchAnchors: [{ key: "97818|Reset.mkv", pos: 0, len: 3_600_000, at: serverNow + 3 * MIN }],
    watch: [{ key: "97818|Reset.mkv", pos: 120_000, len: 3_600_000, at: serverNow + 5 * MIN }]
  }, serverNow);

  // Day boundary in Europe/Moscow: serverNow = 00:10 MSK, normalized = 23:50 -> 00:10 (20 min span, 600s per day)
  const uBoundary = "u_97819";
  const mskAfterMidnight = Date.UTC(year, 4, 11, 21, 10, 0); // 00:10 MSK May 12
  sync.apply(uBoundary, {
    watchAnchors: [{ key: "97819|Midnight.mkv", pos: 0, len: 3_600_000, at: mskAfterMidnight - 15 * MIN }],
    watch: [{ key: "97819|Midnight.mkv", pos: 1_200_000, len: 3_600_000, at: mskAfterMidnight + 5 * MIN }]
  }, mskAfterMidnight, { dev: "desktop-qt", tz: "Europe/Moscow" });

  stats.flushStatsSync();
  const byUid = uid => events(year).filter(e => e.type === "watch" && e.uid === uid);

  assert.equal(byUid(uSingle).length, 0);
  assert.equal(byUid(uOver).length, 0);
  assert.deepEqual(byUid(uMixed).map(e => [e.fileKey, e.watchedSec]), [
    ["97812|Fast.mkv", 120],
    ["97812|Normal.mkv", 120]
  ]);
  assert.equal(byUid(uMirror).length, 0);
  // Existing active session from 11:55 absorbs non-seek anchor; endTs is normalized 12:02 and watchedSec is 120
  assert.deepEqual(byUid(uOldBefore).map(e => [e.ts, e.endTs, e.watchedSec]), [[serverNow - 7 * MIN, serverNow, 120]]);
  assert.equal(byUid(uOldInside).length, 0);
  assert.equal(byUid(uOldAfter).length, 0);
  assert.deepEqual(byUid(uRates).map(e => [e.fileKey, e.watchedSec]), [
    ["97817|Speed2x.mkv", 240],
    ["97837|Eof.mkv", 115]
  ]);
  assert.equal(byUid(uReset).length, 0);

  const midAgg = recap.aggregate(byUid(uBoundary), uBoundary, year, "Europe/Moscow");
  assert.equal(midAgg.totalWatchedSec, 1200);
  assert.equal(midAgg.hours[23], 600);
  assert.equal(midAgg.hours[0], 600);
  assert.equal(midAgg.months[4], 1200);
});

test("V-A6.2: спешащие часы +5 мин с цепочкой A7 [open?, progress, seek] -> watch сохраняют просмотр до и после перемотки и дедуплицируются при повторе", () => {
  const year = 2057;
  const serverNow = Date.UTC(year, 4, 15, 12, 0, 30);
  const MIN = 60_000;
  const SKEW = 5 * MIN;

  // 1. Batch with [progress, seek] (same raw ms, ordered by seq) -> watch (+30s after seek)
  const u1 = "u_97851";
  const k1 = "97851|FastClockSeek.mkv";
  const batch1 = {
    watchAnchors: [
      { key: k1, pos: 15_000, playbackPos: 15_000, len: 3_600_000, at: serverNow - 30_000 + SKEW, progress: true, seq: 1 },
      { key: k1, pos: 25_000, playbackPos: 25_000, len: 3_600_000, at: serverNow - 30_000 + SKEW, seek: true, seq: 2 }
    ],
    watch: [
      { key: k1, pos: 55_000, playbackPos: 55_000, len: 3_600_000, at: serverNow + SKEW, seq: 3 }
    ]
  };
  assert.deepEqual(sync.apply(u1, batch1, serverNow, { dev: "android" }), { watch: 1, tracks: 0 });
  assert.equal(sync.getProgress(u1, k1).at, serverNow);
  assert.equal(sync.getProgress(u1, k1).pos, 55_000);
  // Retry 1 minute later must be deduplicated
  assert.deepEqual(sync.apply(u1, batch1, serverNow + MIN, { dev: "android" }), { watch: 0, tracks: 0 });

  // 2. Full batch [open, progress, seek] -> watch (20s before seek + 30s after seek = 50s, skipped 10s = 0s)
  const u2 = "u_97852";
  const k2 = "97852|FastClockFullChain.mkv";
  sync.apply(u2, {
    watchAnchors: [
      { key: k2, pos: 30_000, playbackPos: 30_000, len: 3_600_000, at: serverNow - 30_000 + SKEW, seek: true, seq: 3 },
      { key: k2, pos: 0, playbackPos: 0, len: 3_600_000, at: serverNow - 50_000 + SKEW, seq: 1 },
      { key: k2, pos: 20_000, playbackPos: 20_000, len: 3_600_000, at: serverNow - 30_000 + SKEW, progress: true, seq: 2 }
    ],
    watch: [
      { key: k2, pos: 60_000, playbackPos: 60_000, len: 3_600_000, at: serverNow + SKEW, seq: 4 }
    ]
  }, serverNow, { dev: "desktop-qt" });

  // 3. Equal-ms [progress, seek] WITHOUT seq is ambiguous -> conservative (0s credited)
  const u3 = "u_97853";
  const k3 = "97853|FastClockAmbiguous.mkv";
  sync.apply(u3, {
    watchAnchors: [
      { key: k3, pos: 15_000, playbackPos: 15_000, len: 3_600_000, at: serverNow - 30_000 + SKEW, progress: true },
      { key: k3, pos: 25_000, playbackPos: 25_000, len: 3_600_000, at: serverNow - 30_000 + SKEW, seek: true }
    ],
    watch: [
      { key: k3, pos: 55_000, playbackPos: 55_000, len: 3_600_000, at: serverNow + SKEW }
    ]
  }, serverNow, { dev: "android" });

  stats.flushStatsSync();
  const byUid = uid => events(year).filter(e => e.uid === uid && e.type === "watch");
  assert.deepEqual(byUid(u1).map(e => [e.ts, e.endTs, e.watchedSec, e.maxPosSec]), [
    [serverNow - 30_000, serverNow, 30, 55]
  ]);
  assert.deepEqual(byUid(u2).map(e => [e.ts, e.endTs, e.watchedSec, e.maxPosSec]), [
    [serverNow - 50_000, serverNow - 30_000, 20, 20],
    [serverNow - 30_000, serverNow, 30, 60]
  ]);
  assert.equal(byUid(u3).length, 0);
});

test("A7: pre-seek progress -> seek anchor -> watch after (включая одинаковую мс по seq, повтор и playbackPos у конца)", () => {
  const year = 2058;
  const uid = "u_97901";
  const key = "97901|SeekChain.1080p.mkv";
  const t0 = Date.UTC(year, 5, 1, 12, 0, 0);

  // Batch 1: open at 0s, watch 18s -> seek +10s (same ms at=t0+18s ordered by seq!), watch 12s -> EOF with playbackPos
  const payload = {
    watchAnchors: [
      { key, pos: 0, playbackPos: 0, len: 3_600_000, at: t0, seq: 1 },
      { key, pos: 18_000, playbackPos: 18_000, len: 3_600_000, at: t0 + 18_000, progress: true, seq: 2 },
      { key, pos: 28_000, playbackPos: 28_000, len: 3_600_000, at: t0 + 18_000, seek: true, seq: 3 },
      { key, pos: 40_000, playbackPos: 40_000, len: 3_600_000, at: t0 + 30_000, progress: true, seq: 4 },
      { key, pos: 50_000, playbackPos: 50_000, len: 3_600_000, at: t0 + 30_200, seek: true, seq: 5 }
    ],
    watch: [
      { key, pos: 3_600_000, playbackPos: 60_000, len: 3_600_000, at: t0 + 40_200, seq: 6 }
    ]
  };
  sync.apply(uid, payload, t0 + 40_200, { dev: "android", tz: "Europe/Moscow" });
  // Duplicate retry of exact same payload must not double-credit anything
  sync.apply(uid, payload, t0 + 41_000, { dev: "android", tz: "Europe/Moscow" });

  // Verify near-EOF synthetic completion does NOT inflate watchedSec when playbackPos is present
  const uEof = "u_97902";
  const eofKey = "97902|NearEof.mkv";
  sync.apply(uEof, {
    watchAnchors: [{ key: eofKey, pos: 3_580_000, playbackPos: 3_580_000, len: 3_600_000, at: t0, seq: 1 }],
    watch: [{ key: eofKey, pos: 3_600_000, playbackPos: 3_590_000, len: 3_600_000, at: t0 + 10_000, seq: 2 }]
  }, t0 + 10_000, { dev: "desktop-qt" });

  stats.flushStatsSync();
  const evs = events(year).filter(e => e.uid === uid && e.type === "watch");
  assert.deepEqual(evs.map(e => [e.watchedSec, e.maxPosSec]), [
    [18, 18], // 0..18s before seek 1 (skipped 18..28 contributes 0)
    [12, 40], // 28..40s between seek 1 and seek 2 (skipped 40..50 contributes 0)
    [10, 60]  // 50..60s after seek 2 (uses playbackPos=60, not synthetic pos=3600)
  ]);
  assert.equal(evs.reduce((s, e) => s + e.watchedSec, 0), 40);

  const eofEvs = events(year).filter(e => e.uid === uEof && e.type === "watch");
  assert.deepEqual(eofEvs.map(e => [e.watchedSec, e.maxPosSec]), [[10, 3590]]);
});

test("A1 Stage 4: фактические субтитры, приоритет над предпочтением, разбиение ru -> off -> en и HTTP /api/sync сквозной тест", async t => {
  const express = require("express");
  const year = 2059;
  const t0 = Date.UTC(year, 6, 1, 12, 0, 0);

  // 1. smart preference -> actually off => sub: null, cloud spu stays "__smart__"
  const u1 = "u_97911";
  sync.apply(u1, {
    tracks: [{ key: "m97911", spu: "__smart__", at: t0 }],
    watchAnchors: [{ key: "97911|SmartOff.mkv", pos: 0, len: 3_600_000, at: t0, subState: { state: "off" } }],
    watch: [{ key: "97911|SmartOff.mkv", pos: 60_000, len: 3_600_000, at: t0 + 60_000, subState: { state: "off" } }]
  }, t0 + 60_000);
  assert.equal(sync.getTracks(u1, "m97911").spu, "__smart__");

  // 2. smart preference -> actually ru (forced track active = enabled!) => sub: "ru"
  const u2 = "u_97912";
  sync.apply(u2, {
    tracks: [{ key: "m97912", spu: "__smart__", at: t0 }],
    watchAnchors: [{ key: "97912|SmartRu.mkv", pos: 0, len: 3_600_000, at: t0, subState: { state: "on", lang: "ru", label: "Форсированные [rus]" } }],
    watch: [{ key: "97912|SmartRu.mkv", pos: 60_000, len: 3_600_000, at: t0 + 60_000, subState: { state: "on", lang: "ru", label: "Форсированные [rus]" } }]
  }, t0 + 60_000);
  assert.equal(sync.getTracks(u2, "m97912").spu, "__smart__");

  // 3. manual preference "Русские" diverging from actual confirmed OFF => sub: null
  const u3 = "u_97913";
  sync.apply(u3, {
    tracks: [{ key: "m97913", spu: "Русские", at: t0 }],
    watchAnchors: [{ key: "97913|ManualVsActual.mkv", pos: 0, len: 3_600_000, at: t0, subState: { state: "off" } }],
    watch: [{ key: "97913|ManualVsActual.mkv", pos: 60_000, len: 3_600_000, at: t0 + 60_000, subState: { state: "off" } }]
  }, t0 + 60_000);
  assert.equal(sync.getTracks(u3, "m97913").spu, "Русские");

  // 4. unknown state at open + ru -> off -> en transition observed on ticks (credit prior interval, then switch)
  const u4 = "u_97914";
  const k4 = "97914|SwitchSubs.mkv";
  sync.apply(u4, {
    watchAnchors: [{ key: k4, pos: 0, len: 3_600_000, at: t0, subState: { state: "unknown" } }]
  }, t0);
  sync.apply(u4, {
    watch: [{ key: k4, pos: 60_000, len: 3_600_000, at: t0 + 60_000, subState: { state: "on", lang: "ru", label: "Русские" } }]
  }, t0 + 60_000);
  sync.apply(u4, {
    watch: [{ key: k4, pos: 120_000, len: 3_600_000, at: t0 + 120_000, subState: { state: "off" } }]
  }, t0 + 120_000);
  sync.apply(u4, {
    watch: [{ key: k4, pos: 180_000, len: 3_600_000, at: t0 + 180_000, subState: { state: "on", lang: "en", label: "English" } }]
  }, t0 + 180_000);
  sync.apply(u4, {
    watch: [{ key: k4, pos: 240_000, len: 3_600_000, at: t0 + 240_000, subState: { state: "on", lang: "en", label: "English" } }]
  }, t0 + 240_000);

  // 5. Validation: oversized/control strings ignored safely, enabled with unknown lang/label -> "other"
  assert.equal(stats.normalizeSubState({ state: "bogus" }), null);
  assert.equal(stats.normalizeSubState({ state: "on", lang: "bad\nlang", label: "a".repeat(301) }).lang, undefined);
  assert.equal(stats.classifySubtitleLang(null, null), "other");

  stats.flushStatsSync();
  const byUid = uid => events(year).filter(e => e.uid === uid && e.type === "watch");
  assert.deepEqual(byUid(u1).map(e => e.sub), [null]);
  assert.deepEqual(byUid(u2).map(e => e.sub), ["ru"]);
  assert.deepEqual(byUid(u3).map(e => e.sub), [null]);
  const ev4 = byUid(u4);
  assert.deepEqual(ev4.map(e => [e.watchedSec, e.sub]), [
    [60, null], // 0..60s while state was unknown
    [60, "ru"], // 60..120s under ru
    [60, null], // 120..180s under off
    [60, "en"]  // 180..240s under en
  ]);
  assert.equal(ev4.reduce((s, e) => s + e.watchedSec, 0), 240);
  const agg4 = recap.aggregate(ev4, u4, year);
  assert.equal(agg4.totalWatchedSec, 240);
  assert.equal(agg4.subtitleShare, 120 / 240);
  assert.deepEqual(agg4.subtitles.map(x => [x.key, x.watchedSec]), [["en", 60], ["ru", 60]]);

  // 6. End-to-end raw HTTP POST /api/sync with old request (sidecar: null, no new fields) + new request -> recap
  const e2eUser = users.findOrCreateUser({ id: "97915", username: "E2E" }).id;
  const e2eNow = Date.now();
  const e2eYear = new Date(e2eNow).getUTCFullYear();
  const e2eStart = e2eNow - 120_000;
  const e2eMid = e2eNow - 60_000;
  const app = express();
  app.use(express.json({ limit: "20kb" }));
  app.use((req, res, next) => { req.session = { authenticated: true, uid: e2eUser }; req.activity = true; next(); });
  app.use(require("../src/routes/sync"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/sync`;
  const postRaw = async body => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Suslik-Client": "desktop-qt", "X-Suslik-Tz": "Europe/Moscow" },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const oldResp = await postRaw({
    since: 0,
    tracks: [{ key: "m97915", audio: "Дубляж", spu: "__smart__", sidecar: null, at: e2eStart }],
    watch: [{ key: "97915|OldClient.mkv", pos: 0, len: 3_600_000, at: e2eStart }]
  });
  assert.deepEqual(oldResp.accepted, { watch: 1, tracks: 1 });
  assert.equal(oldResp.tracks[0].spu, "__smart__");
  // First observation of confirmed en-US at e2eMid attributes prior 60s to unknown (null) and opens en segment
  const midResp = await postRaw({
    since: oldResp.now,
    watch: [{ key: "97915|OldClient.mkv", pos: 60_000, len: 3_600_000, at: e2eMid, subState: { state: "on", lang: "en-US" } }]
  });
  assert.deepEqual(midResp.accepted, { watch: 1, tracks: 0 });
  const newResp = await postRaw({
    since: midResp.now,
    watch: [{ key: "97915|OldClient.mkv", pos: 120_000, len: 3_600_000, at: e2eNow, subState: { state: "on", lang: "en-US" } }]
  });
  assert.deepEqual(newResp.accepted, { watch: 1, tracks: 0 });
  stats.flushStatsSync();
  const ev5 = events(e2eYear).filter(e => e.uid === e2eUser && e.type === "watch");
  assert.deepEqual(ev5.map(e => [e.watchedSec, e.sub]), [[60, null], [60, "en"]]);
  assert.equal(recap.aggregate(ev5, e2eUser, e2eYear).subtitleShare, 0.5);
});

test("A1 регрессия: атрибуция субтитров [0,20] ru + [20,30] off, общий лимит 23с при чередовании и неизменность при 2x", () => {
  const year = 2060;
  const t0 = Date.UTC(year, 0, 10, 12, 0, 0);

  // 1a. Explicit subBoundary at t=20: ru [0, 20] = 20s, off [20, 30] = 10s
  const u1 = "u_98001";
  const k1 = "98001|SubBoundary.mkv";
  sync.apply(u1, {
    watchAnchors: [{ key: k1, pos: 0, len: 3_600_000, at: t0, seq: 1, subState: { state: "on", lang: "ru" } }]
  }, t0);
  sync.apply(u1, {
    watch: [{ key: k1, pos: 10_000, len: 3_600_000, at: t0 + 10_000, seq: 2, subState: { state: "on", lang: "ru" } }]
  }, t0 + 10_000);
  sync.apply(u1, {
    watchAnchors: [{ key: k1, pos: 20_000, len: 3_600_000, at: t0 + 20_000, seq: 3, progress: true, subBoundary: true, subState: { state: "off" } }]
  }, t0 + 20_000);
  // Duplicate boundary retry must not create extra segment or seconds
  sync.apply(u1, {
    watchAnchors: [{ key: k1, pos: 20_000, len: 3_600_000, at: t0 + 20_000, seq: 3, progress: true, subBoundary: true, subState: { state: "off" } }]
  }, t0 + 20_000);
  sync.apply(u1, {
    watch: [{ key: k1, pos: 30_000, len: 3_600_000, at: t0 + 30_000, seq: 4, subState: { state: "off" } }]
  }, t0 + 30_000);

  // 1b. Without separate boundary (observed on ordinary tick at t=20): ru [0, 20] = 20s, off [20, 30] = 10s
  const u2 = "u_98002";
  const k2 = "98002|SubTick.mkv";
  sync.apply(u2, {
    watchAnchors: [{ key: k2, pos: 0, len: 3_600_000, at: t0, seq: 1, subState: { state: "on", lang: "ru" } }]
  }, t0);
  sync.apply(u2, {
    watch: [{ key: k2, pos: 10_000, len: 3_600_000, at: t0 + 10_000, seq: 2, subState: { state: "on", lang: "ru" } }]
  }, t0 + 10_000);
  sync.apply(u2, {
    watch: [{ key: k2, pos: 20_000, len: 3_600_000, at: t0 + 20_000, seq: 3, subState: { state: "off" } }]
  }, t0 + 20_000);
  sync.apply(u2, {
    watch: [{ key: k2, pos: 30_000, len: 3_600_000, at: t0 + 30_000, seq: 4, subState: { state: "off" } }]
  }, t0 + 30_000);

  // 2. Continuous rate limit: 10 ticks of 1s advancing pos by 4s/tick with alternating ru/off must cap at floor(2.1*10+2)=23
  const uConst = "u_98003";
  const uAlt = "u_98004";
  const kConst = "98003|ConstRate.mkv";
  const kAlt = "98004|AltRate.mkv";
  sync.apply(uConst, { watchAnchors: [{ key: kConst, pos: 0, len: 3_600_000, at: t0, seq: 1, subState: { state: "on", lang: "ru" } }] }, t0);
  sync.apply(uAlt, { watchAnchors: [{ key: kAlt, pos: 0, len: 3_600_000, at: t0, seq: 1, subState: { state: "on", lang: "ru" } }] }, t0);
  for (let i = 1; i <= 10; i++) {
    sync.apply(uConst, { watch: [{ key: kConst, pos: i * 4_000, len: 3_600_000, at: t0 + i * 1_000, seq: i + 1, subState: { state: "on", lang: "ru" } }] }, t0 + i * 1_000);
    const sub = i % 2 === 1 ? { state: "off" } : { state: "on", lang: "ru" };
    sync.apply(uAlt, { watch: [{ key: kAlt, pos: i * 4_000, len: 3_600_000, at: t0 + i * 1_000, seq: i + 1, subState: sub }] }, t0 + i * 1_000);
  }

  // 2x normal playback with alternating subs still credits 100% (20s in 10s)
  const u2x = "u_98005";
  const k2x = "98005|Rate2x.mkv";
  sync.apply(u2x, { watchAnchors: [{ key: k2x, pos: 0, len: 3_600_000, at: t0, seq: 1, subState: { state: "on", lang: "ru" } }] }, t0);
  for (let i = 1; i <= 10; i++) {
    const sub = i % 2 === 1 ? { state: "off" } : { state: "on", lang: "ru" };
    sync.apply(u2x, { watch: [{ key: k2x, pos: i * 2_000, len: 3_600_000, at: t0 + i * 1_000, seq: i + 1, subState: sub }] }, t0 + i * 1_000);
  }

  // Missing subState inside active session must NOT turn off subs; ru -> off -> en splits cleanly
  const uGap = "u_98006";
  const kGap = "98006|SubGap.mkv";
  sync.apply(uGap, { watchAnchors: [{ key: kGap, pos: 0, len: 3_600_000, at: t0, seq: 1, subState: { state: "on", lang: "ru" } }] }, t0);
  sync.apply(uGap, { watch: [{ key: kGap, pos: 10_000, len: 3_600_000, at: t0 + 10_000, seq: 2 }] }, t0 + 10_000);
  sync.apply(uGap, { watch: [{ key: kGap, pos: 20_000, len: 3_600_000, at: t0 + 20_000, seq: 3, subState: { state: "off" } }] }, t0 + 20_000);
  sync.apply(uGap, { watch: [{ key: kGap, pos: 30_000, len: 3_600_000, at: t0 + 30_000, seq: 4, subState: { state: "on", lang: "en" } }] }, t0 + 30_000);
  sync.apply(uGap, { watch: [{ key: kGap, pos: 40_000, len: 3_600_000, at: t0 + 40_000, seq: 5, subState: { state: "on", lang: "en" } }] }, t0 + 40_000);

  // Rewind protection survives subtitle split
  const uRew = "u_98007";
  const kRew = "98007|SubRewind.mkv";
  sync.apply(uRew, { watchAnchors: [{ key: kRew, pos: 0, len: 3_600_000, at: t0, seq: 1, subState: { state: "on", lang: "ru" } }] }, t0);
  sync.apply(uRew, { watch: [{ key: kRew, pos: 60_000, len: 3_600_000, at: t0 + 60_000, seq: 2, subState: { state: "off" } }] }, t0 + 60_000);
  sync.apply(uRew, { watch: [{ key: kRew, pos: 30_000, len: 3_600_000, at: t0 + 70_000, seq: 3, subState: { state: "on", lang: "en" } }] }, t0 + 70_000);
  sync.apply(uRew, { watch: [{ key: kRew, pos: 60_000, len: 3_600_000, at: t0 + 100_000, seq: 4, subState: { state: "on", lang: "en" } }] }, t0 + 100_000);

  stats.flushStatsSync();
  const byUid = uid => events(year).filter(e => e.uid === uid && e.type === "watch");
  const shape = uid => byUid(uid).map(e => [e.ts - t0, e.endTs - t0, e.watchedSec, e.sub]);

  assert.deepEqual(shape(u1), [[0, 20_000, 20, "ru"], [20_000, 30_000, 10, null]]);
  assert.deepEqual(shape(u2), [[0, 20_000, 20, "ru"], [20_000, 30_000, 10, null]]);

  const constTotal = byUid(uConst).reduce((s, e) => s + e.watchedSec, 0);
  const altTotal = byUid(uAlt).reduce((s, e) => s + e.watchedSec, 0);
  assert.equal(constTotal, 23);
  assert.equal(altTotal, 23);
  assert.equal(byUid(u2x).reduce((s, e) => s + e.watchedSec, 0), 20);
  assert.deepEqual(shape(uGap), [[0, 20_000, 20, "ru"], [20_000, 30_000, 10, null], [30_000, 40_000, 10, "en"]]);
  assert.equal(byUid(uRew).reduce((s, e) => s + e.watchedSec, 0), 60);
});

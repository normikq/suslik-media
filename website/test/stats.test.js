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
process.env.SITE_PASSWORD = "test-password";
process.env.PASSWORD_AUTH_ENABLED = "true";
process.env.DISCORD_BOT_TOKEN = "";
process.env.DISCORD_RECAP_WEBHOOK_URL = "https://discord.com/api/webhooks/123/test";

const config = require("../src/config");
const stats = require("../src/services/stats");
const recap = require("../src/services/recap");
const sync = require("../src/services/sync");
const rooms = require("../src/services/rooms");
const users = require("../src/services/users");
const recapRouter = require("../src/routes/recap");
const { validPng } = recapRouter;
const { pendingWriters } = require("../src/utils/json-writer");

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
  const tid = "magnet:8";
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

test("часовые слоты, Новый год, gzip и битые строки", async () => {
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
  assert.equal((await recap.getRecap(uid, 2027)).totalWatchedSec, 2400);
  assert.equal(stats.counters.stats_parse_skipped_lines, skipped + 1);
  assert.deepEqual(await recap.getYears(uid, null), []);
  fs.writeFileSync(file, JSON.stringify(rows[0]) + "\n");
  assert.equal(stats.validateTz("Europe/Moscow"), "Europe/Moscow");
  assert.equal(stats.validateTz("A".repeat(65)), null);
  assert.equal(stats.requestMeta({ get: key => ({ "User-Agent": "Android BRAVIA" })[key] }).dev, "android-tv");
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

test("API рекапа проверяет аккаунт и публикует серверную подпись через multipart", async t => {
  const express = require("express");
  const uid = users.findOrCreateUser({ id: "509", username: "Viewer" }, "admin").id;
  const ts = Date.UTC(2030, 0, 5);
  const fixture = Array.from({ length: 3 }, (_, i) =>
    watch("magnet:" + (510 + i), ts + i * 2400_000, 2400, { uid, tz: "Europe/Moscow" }));
  fs.writeFileSync(path.join(config.STATS_DIR, "events-2030.jsonl"), fixture.map(event => JSON.stringify(event)).join("\n") + "\n");
  const app = express();
  app.use(express.json({ limit: "20kb" }));
  app.use((req, res, next) => {
    if (req.get("X-Test-Session") === "discord") req.session = { authenticated: true, uid };
    if (req.get("X-Test-Session") === "shared") req.session = { authenticated: true };
    next();
  });
  app.use(recapRouter);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = globalThis.fetch;
  let sent;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, config.DISCORD_RECAP_WEBHOOK_URL);
    assert.ok(options.body instanceof FormData);
    sent = JSON.parse(options.body.get("payload_json"));
    assert.equal(options.body.get("files[0]").type, "image/png");
    return new Response(null, { status: 204 });
  });
  const session = { "X-Test-Session": "discord" };
  assert.equal((await client(base + "/api/recap/years")).status, 401);
  assert.equal((await client(base + "/api/recap/years", { headers: { "X-Test-Session": "shared" } })).status, 403);
  const years = await client(base + "/api/recap/years", { headers: session });
  assert.deepEqual(await years.json(), { years: [2030] });
  const response = await client(base + "/api/recap?year=2030", { headers: session });
  const result = await response.json();
  assert.equal(result.totalHours, 2);
  assert.ok(result.archetype.title);
  assert.equal((await client(base + "/api/admin/stats-health", { headers: session })).status, 200);

  const png = Buffer.alloc(33);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12);
  png.writeUInt32BE(1280, 16);
  png.writeUInt32BE(720, 20);
  const share = () => client(base + "/api/recap/share?year=2030", {
    method: "POST", headers: { ...session, "Content-Type": "image/png" }, body: png
  });
  assert.equal((await share()).status, 200);
  assert.match(sent.content, /Итоги 2030 года от <@509>: \*\*2 ч\*\*/);
  assert.deepEqual(sent.allowed_mentions, { parse: [], users: ["509"] });
  assert.equal((await share()).status, 429);
  await stats.flushJournal();
  assert.equal(events(new Date().getUTCFullYear()).filter(e => e.uid === uid && e.act === "recap_share").length, 1);

  const opt = await client(base + "/api/recap/opt-out", {
    method: "POST", headers: { ...session, "Content-Type": "application/json" }, body: '{"enabled":true}'
  });
  assert.deepEqual(await opt.json(), { enabled: true });
  assert.equal(users.getUser(uid).recap_opt_out, true);
  assert.equal((await client(base + "/api/recap/history", { method: "DELETE", headers: session })).status, 204);
});

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-history-"));
process.env.STATS_ENABLED = "false";
process.env.TMDB_API_KEY = "test-tmdb-key";

const config = require("../src/config");
const releaseName = "Пылающий.2018.Dub.1080p.BluRay. .x264.mkv";
fs.writeFileSync(path.join(config.STATS_DIR, "titles.json"), JSON.stringify({
  items: {
    "magnet:110": { title: releaseName, kind: "movie", year: 2018, updatedAt: 0 },
    "tmdb:movie:111": { title: "Blade Runner 2049", kind: "movie", year: 2017, updatedAt: 1 }
  }
}));
const stats = require("../src/services/stats");
const titles = require("../src/services/titles");
const history = require("../src/services/history");
const { metadata } = require("../src/routes/watch-common");
const sync = require("../src/services/sync");
const cleanup = require("../src/services/cleanup");
const { treeCache } = require("../src/services/alldebrid");
const { searchPoster } = require("../src/services/posters");

const now = Date.UTC(2026, 0, 1);
const len = 6_000_000;
function send(uid, key, pos, at, cid, length = len) {
  sync.apply(uid, { watch: [{ key, pos, len: length, at, cid }] }, at);
}

test("history records the first normal sync, keeps metadata after cleanup and works with stats disabled", () => {
  const uid = "u_1";
  assert.equal(stats.enabled, false);
  assert.ok(fs.existsSync(config.STATS_DIR));
  send(uid, "101|Northern.Lights.2024.1080p.mkv", 120_000, now);
  const item = history.get(uid, "magnet:101");
  assert.equal(item.watchedSec, 120);
  assert.equal(titles.titles.items[item.tid].year, 2024);
  cleanup.forget(101);
  assert.equal(history.get(uid, item.tid), item);
  assert.equal(titles.titles.items[item.tid].title, "Northern Lights");
});

test("history cleans provisional titles from new releases and saved metadata", () => {
  const tid = "magnet:112";
  titles.snapshot(tid, { name: releaseName, kind: "movie" });
  assert.deepEqual(titles.titles.items[tid], { title: "Пылающий", kind: "movie", year: 2018, updatedAt: 0 });

  titles.snapshot("magnet:113", { name: "Northern_Lights.Dub.WEB-DL.x264.mkv" });
  assert.equal(titles.titles.items["magnet:113"].title, "Northern Lights");

  const legacy = metadata("magnet:110");
  assert.equal(legacy.title, "Пылающий");
  assert.equal(legacy.year, 2018);
  assert.equal(titles.titles.items["magnet:110"].title, releaseName);
  assert.equal(metadata("tmdb:movie:111").title, "Blade Runner 2049");

  assert.equal(titles.releaseYear("Blade Runner 2099"), null);
  assert.equal(titles.releaseYear("Blade Runner 2099 (2026)"), 2026);
  assert.equal(titles.releaseYear("Blade Runner 2049 (2017)"), 2017);
  assert.equal(titles.fallbackTitle("Blade Runner 2099"), "Blade Runner 2099");
  assert.equal(titles.fallbackTitle("Blade Runner 2099 (2026)"), "Blade Runner 2099");
  assert.equal(titles.fallbackTitle("Blade.Runner.2099.S01E02.1080p.mkv"), "Blade Runner 2099");
  assert.equal(titles.rawTid("Blade Runner 2099"), titles.rawTid("Blade Runner 2099 (2026)"));
  assert.notEqual(titles.rawTid("Blade Runner 2099"), titles.rawTid("Blade Runner"));
});

test("a resumed seek waits for two minutes and mirrored release progress counts once", () => {
  const uid = "u_2";
  const cid = "m:sky";
  send(uid, "201|Sky.mkv", 3_000_000, now, cid);
  send(uid, "202|Sky.4K.mkv", 3_000_000, now + 500, cid);
  send(uid, "201|Sky.mkv", 3_060_000, now + 60_000, cid);
  send(uid, "202|Sky.4K.mkv", 3_060_000, now + 60_500, cid);
  assert.equal(history.get(uid, "cid:" + cid), null);
  send(uid, "201|Sky.mkv", 3_120_000, now + 120_000, cid);
  send(uid, "202|Sky.4K.mkv", 3_120_000, now + 120_500, cid);
  assert.equal(history.get(uid, "cid:" + cid).watchedSec, 120);
});

test("a localized poster lookup unifies mirrored Blade Runner 2099 season releases without a CID", async t => {
  const uid = "u_22";
  const tid = "tmdb:tv:2099";
  const original = "Blade Runner 2099";
  const localized = "Бегущий по лезвию 2099";
  const fullHd = "Blade.Runner.2099.S01.1080p.WEB-DL";
  const ultraHd = "Blade.Runner.2099.S01.2160p.WEB-DL";
  const file1080 = fullHd + "/Blade.Runner.2099.S01E02.1080p.mkv";
  const file2160 = ultraHd + "/Blade.Runner.2099.S01E02.2160p.mkv";
  for (const [id, file] of [[221, file1080], [222, file2160]]) {
    treeCache.set(id, [{ path: file }]);
    t.after(() => treeCache.delete(id));
  }
  const library = require("../src/services/library");
  const watchMagnet = library.watchMagnet;
  t.mock.method(library, "watchMagnet", id => {
    const magnet = watchMagnet(id);
    if (Number(id) === 221) return { ...magnet, name: localized + " / " + fullHd };
    if (Number(id) === 222) return { ...magnet, name: ultraHd };
    return magnet;
  });
  const show = {
    id: 2099, media_type: "tv", name: localized, original_name: original,
    first_air_date: "2026-01-01", poster_path: "/blade-runner-2099.jpg"
  };
  t.mock.method(require("axios"), "get", async url => ({
    data: url.endsWith("/search/multi") ? { results: [show] } : show
  }));
  assert.equal(titles.rawTid(fullHd), titles.rawTid(ultraHd));
  assert.equal(titles.rawTid(fullHd), titles.rawTid(original));
  assert.equal((await searchPoster(localized, { magnetId: 221, type: "tv" })).tid, tid);
  assert.equal(titles.resolveTid(titles.rawTid(fullHd)), tid);

  // The mirrored update can arrive before the one for the original file.
  send(uid, "222|" + file2160, 120_000, now);
  send(uid, "221|" + file1080, 120_000, now + 500);
  assert.deepEqual(history.all(uid).map(item => item.tid), [tid]);
  assert.equal(history.get(uid, tid).episodes.S1E2.watchedSec, 120);
  assert.equal(titles.resolveTid("magnet:222"), tid);
});

test("a known series raw alias promotes an existing intermediate CID and merges its history", () => {
  const uid = "u_23";
  const tid = "tmdb:tv:230";
  const magnet = "magnet:231";
  const oldCid = "s:alias_show_s1:old";
  const newCid = "s:alias_show_s1:new";
  const key = "231|Alias.Show.S01E02.2160p.mkv";
  send(uid, "231|Локальное.Название.S01E02.2160p.mkv", 120_000, now, oldCid);
  send(uid, "232|Другой.Алиас.S01E02.1080p.mkv", 150_000, now + 500);
  titles.linkAlias("magnet:232", tid);
  assert.equal(history.all(uid).length, 2);

  // This represents a verified raw alias with a different CID on the next sync.
  titles.identify({ name: "Alias Show", kind: "tv", tmdbId: 230 });
  assert.equal(titles.resolveTid(magnet), "cid:" + oldCid);
  send(uid, key, 160_000, now + 40_000, newCid);
  assert.deepEqual(history.all(uid).map(item => item.tid), [tid]);
  assert.equal(titles.resolveTid(magnet), tid);
  assert.equal(titles.resolveTid("cid:" + oldCid), tid);
  assert.equal(titles.resolveTid("cid:" + newCid), tid);
  assert.equal(history.get(uid, tid).episodes.S1E2.posMs, 160_000);
});

test("a desktop seek anchor counts the first two minutes without counting the seek", () => {
  const uid = "u_20";
  const key = "211|Reprise.mkv";
  const tid = "magnet:211";
  const duration = 7_200_000;
  const position = 6_660_000;
  const watchAnchors = [{ key, pos: position, len: duration, at: now }];
  sync.apply(uid, { watchAnchors }, now);
  assert.equal(history.get(uid, tid), null);
  assert.equal(sync.getProgress(uid, key), null);
  send(uid, key, position + 60_000, now + 60_000, undefined, duration);
  assert.equal(history.get(uid, tid), null);
  send(uid, key, position + 120_000, now + 120_000, undefined, duration);
  assert.equal(history.get(uid, tid).watchedSec, 120);
  assert.equal(history.get(uid, tid).completed, true);
});

test("an anchor inside the legacy first-sync window does not create history", () => {
  const uid = "u_21";
  const key = "212|Nocturne.mkv";
  const tid = "magnet:212";
  sync.apply(uid, {
    watchAnchors: [{ key, pos: 180_000, len, at: now }],
    watch: [{ key, pos: 190_000, len, at: now + 10_000 }]
  }, now + 10_000);
  assert.equal(history.get(uid, tid), null);
  send(uid, key, 300_000, now + 120_000);
  assert.equal(history.get(uid, tid).watchedSec, 120);
});

test("completion thresholds, episodes and a rewatch cycle", () => {
  const uid = "u_3";
  const key = "301|Signal.S01E02.mkv";
  const cid = "s:signal_s1";
  const duration = 1_200_000;
  const item = () => history.get(uid, "cid:" + cid);
  send(uid, key, 120_000, now, cid, duration);
  send(uid, key, 1_080_000, now + 960_000, cid, duration);
  assert.equal(item().episodes.S1E2.completed, true);
  assert.equal(item().watchCount, 1);
  assert.equal(history.markPrompt(uid, item().tid, false), true);
  assert.equal(history.markPrompt(uid, item().tid, false), false);
  send(uid, key, 10_000, now + 970_000, cid, duration);
  send(uid, key, 130_000, now + 1_090_000, cid, duration);
  assert.equal(item().rewatching, true);
  send(uid, key, 1_080_000, now + 2_040_000, cid, duration);
  assert.equal(item().watchCount, 2);
  assert.equal(history.markPrompt(uid, item().tid, false), false);
  assert.equal(history.isCompletedPos(3_300_000, 3_600_000, "movie"), true);
  assert.equal(history.isCompletedPos(1_000_000, 1_180_000, "tv"), false);
});

test("alias promotion preserves position, both watch totals and tombstones", () => {
  const uid = "u_4";
  send(uid, "401|First Title.mkv", 120_000, now);
  send(uid, "402|Other Title.mkv", 140_000, now + 10, "m:future");
  titles.linkAlias("magnet:401", "cid:m:future", now + 20);
  const item = history.get(uid, "cid:m:future");
  assert.equal(item.firstWatchedAt, now);
  assert.equal(item.posMs, 140_000);
  assert.equal(item.watchedSec, 260);
  history.remove(uid, "magnet:401", now + 100);
  titles.linkAlias("cid:m:future", "tmdb:movie:401", now + 200);
  send(uid, "402|Other Title.mkv", 240_000, now + 99, "m:future");
  assert.equal(history.get(uid, "tmdb:movie:401"), null);
  history.remove(uid, null, now + 300);
  send(uid, "403|Unseen Film.mkv", 180_000, now + 299);
  assert.equal(history.all(uid).length, 0);
});

test("different films in a collection have independent title IDs", () => {
  const uid = "u_5";
  const first = "Orion.2012.mkv";
  const second = "Orion.Returns.2015.mkv";
  treeCache.set(501, [{ path: first }, { path: second }]);
  send(uid, "501|" + first, 120_000, now, "m:collection");
  send(uid, "501|" + second, 150_000, now + 100, "m:collection");
  assert.equal(history.all(uid).length, 2);
  const tid = titles.rawTid(first, true);
  titles.linkAlias(tid, "tmdb:movie:501", now + 200);
  assert.equal(history.get(uid, "tmdb:movie:501").posMs, 120_000);
  assert.equal(history.get(uid, titles.rawTid(second, true)).posMs, 150_000);
});

test("seeking near the end cannot complete an existing history entry without real viewing", () => {
  const uid = "u_7";
  const key = "701|Exosphere.mkv";
  send(uid, key, 120_000, now);
  send(uid, key, 5_700_000, now + 20_000);
  assert.equal(history.get(uid, "magnet:701").posMs, 120_000);
  send(uid, key, 5_820_000, now + 140_000);
  assert.equal(history.get(uid, "magnet:701").completed, true);
});

test("series prompts remain one-time after history is cleared", () => {
  const uid = "u_8";
  const tid = "tmdb:tv:801";
  history.markWatched(uid, tid, { completed: true, s: 1, e: 1 }, now);
  assert.equal(history.markPrompt(uid, tid, false), true);
  assert.equal(history.markPrompt(uid, tid, true), true);
  history.remove(uid, null, now + 1);
  history.markWatched(uid, tid, { completed: true, s: 1, e: 2 }, now + 2);
  assert.equal(history.markPrompt(uid, tid, false), false);
  assert.deepEqual(history.prompted(uid)[tid], { count: 1, dismissed: true });
});

test("same-named remakes in a collection stay independent even when the ordinary title key ignores years", () => {
  const uid = "u_9";
  const first = "Reactor.1981.1080p.mkv";
  const second = "Reactor.2014.1080p.mkv";
  assert.equal(titles.rawTid(first), titles.rawTid(second));
  treeCache.set(901, [{ path: first }, { path: second }]);
  send(uid, "901|" + first, 120_000, now, "m:reactor_collection");
  send(uid, "901|" + second, 150_000, now + 100, "m:reactor_collection");
  assert.deepEqual(history.all(uid).map(item => item.tid), [titles.rawTid(first, true), titles.rawTid(second, true)]);
});

test("legacy collection history merges into the dated entry for each account", () => {
  const film = "History.Remake.1984.mkv";
  const recent = "History.Remake.1984-Group.mkv";
  const remake = "History.Remake.2021.mkv";
  const pack = name => [name, "History.Sequel.2024.mkv"].map(path => ({ path }));
  treeCache.set(910, pack(film));
  treeCache.set(911, pack(recent));
  treeCache.set(912, pack(remake));
  const oldTid = titles.rawTid(film);
  const oldSuffixTid = titles.rawTid(recent, true);
  const oldProgress = (uid, key, tid, p, a) => history.onWatchProgress(uid, key, null,
    { p, l: len, a, c: a }, { tid, kind: "movie" });

  oldProgress("u_910", `910|${film}`, oldTid, 120_000, now);
  oldProgress("u_910", `911|${recent}`, oldSuffixTid, 180_000, now + 60_000);
  oldProgress("u_910", `910|${film}`, titles.rawTid(film, true), 240_000, now + 120_000);
  oldProgress("u_912", `912|${remake}`, oldTid, 180_000, now);

  treeCache.delete(910);
  const items = history.all("u_910");
  assert.equal(items.length, 1);
  assert.equal(items[0].tid, titles.rawTid(film, true));
  assert.equal(items[0].posMs, 240_000);
  assert.equal(items[0].firstWatchedAt, now);
  assert.equal(history.all("u_912")[0].tid, titles.rawTid(remake, true));
  assert.equal(titles.resolveTid(oldTid), oldTid);

  oldProgress("u_911", `910|${film}`, oldTid, 120_000, now);
  send("u_911", `911|${recent}`, 240_000, now + 120_000);
  assert.equal(history.all("u_911").length, 1);
  assert.equal(history.get("u_911", titles.rawTid(film, true)).posMs, 240_000);
});

test("collection subtitles from the same year have independent history", () => {
  const uid = "u_918";
  const first = "Матрица (2003) - Перезагрузка.mkv";
  const second = "Матрица (2003) - Революция.mkv";
  treeCache.set(918, [first, second].map(path => ({ path })));
  const old = titles.rawTid("Матрица (2003)", true);
  const a = titles.rawTid("Матрица - Перезагрузка (2003)", true);
  const b = titles.rawTid("Матрица - Революция (2003)", true);
  history.onWatchProgress(uid, `918|${first}`, null, { p: 120_000, l: len, a: now }, { tid: old, kind: "movie" });
  send(uid, `918|${second}`, 150_000, now + 30_000);
  assert.equal(history.get(uid, a)?.posMs, 120_000);
  assert.equal(history.get(uid, b)?.posMs, 150_000);
  assert.equal(history.all(uid).length, 2);
  assert.equal(titles.resolveTid(old), old);
});

test("collection history migrates before unmark, prompts, removal and room watch status", () => {
  const ratings = require("../src/services/ratings");
  const rooms = require("../src/services/rooms");
  const { findOrCreateUser } = require("../src/services/users");
  const file = "Legacy.Prompt.1984.mkv";
  const other = "Legacy.Prompt (1984) 2160p HDR - Group.mkv";
  const key = `919|${file}`, otherKey = `920|${other}`;
  treeCache.set(919, [{ path: file }, { path: "Legacy.Sequel.1987.mkv" }]);
  treeCache.set(920, [{ path: other }, { path: "Legacy.Sequel.1987.mkv" }]);
  const old = titles.rawTid(file), tid = titles.rawTid(file, true);
  const start = Date.now() - 300_000;
  const seed = uid => history.onWatchProgress(uid, key, null,
    { p: 190_000, l: 200_000, a: start, c: start }, { tid: old, kind: "movie" });

  seed("u_919");
  sync.apply("u_919", { watchAnchors: [{ key: otherKey, pos: 20_000, len: 200_000, at: start + 1 }] }, start + 1);
  send("u_919", otherKey, 30_000, start + 10_001, null, 200_000);
  assert.equal(history.markWatched("u_919", tid, { completed: false }, start + 40_000)?.completed, false);
  assert.equal(history.all("u_919").length, 1);
  assert.equal(history.all("u_919")[0].posMs, 0);
  assert.equal(sync.getProgress("u_919", key).pos, 0);
  assert.equal(sync.getProgress("u_919", otherKey).pos, 0);

  seed("u_920");
  assert.equal(history.promptBlockReason("u_920", tid), null);
  assert.equal(history.markPrompt("u_920", tid, true), true);
  assert.equal(history.promptBlockReason("u_920", tid), "already_prompted");
  assert.equal(history.prompted("u_920")[old], undefined);

  seed("u_921");
  history.remove("u_921", tid, start + 40_000);
  assert.equal(history.all("u_921").length, 0);

  const member = findOrCreateUser({ id: 92201, username: "Collection viewer" });
  const spectator = "u_92202";
  ratings.set(member.id, old, 9);
  ratings.set(spectator, old, 5);
  seed(member.id);
  const room = rooms.createRoom(member, { key, name: file }, "all", "history_client");
  rooms.joinRoom(room.id, member, "history_client");
  const viewer = rooms.getRoomPublicData(room).watch_activity.current.viewers.find(v => v.id === member.id);
  assert.equal(viewer?.score, 9);
  assert.equal(viewer?.watched, true);
  assert.equal(ratings.all(member.id).has(old), false);
  assert.equal(ratings.get(spectator, old)?.s, 5);
  assert.equal(titles.resolveTid(old), old);
  rooms.leaveRoom(room.id, "history_client", true);
});

test("collection progress merges earlier sessions and can anchor to a legacy key", () => {
  const film = "Legacy.Anchor.1984-Group.mkv";
  const key = "922|" + film;
  treeCache.set(922, [{ path: film }, { path: "Legacy.Anchor.Sequel.1987.mkv" }]);
  const old = titles.rawTid(film, true);
  const tid = titles.rawTid("Legacy Anchor (1984)", true);
  const start = Date.now() - 300_000;

  history.onWatchProgress("u_922", key, { tid: old, p: 120_000, l: len, a: start },
    { p: 240_000, l: len, a: start + 120_000 });
  assert.equal(history.get("u_922", tid)?.watchedSec, 120);

  history.onWatchProgress("u_923", key, null, { p: 150_000, l: len, a: start + 30_000 }, { tid, kind: "movie" });
  history.onWatchProgress("u_923", key, null, { p: 180_000, l: len, a: start + 60_000 }, { tid: old, kind: "movie" });
  history.onWatchProgress("u_923", key, null, { p: 240_000, l: len, a: start + 120_000 });
  assert.equal(history.get("u_923", tid)?.watchedSec, 390);
  assert.equal(history.all("u_923").length, 1);
});

test("watching a standalone release starts a rewatch of the migrated collection film", () => {
  const uid = "u_924";
  const film = "Legacy.Standalone.1984.mkv";
  const old = titles.rawTid(film);
  const tid = "tmdb:movie:924";
  const standalone = "Standalone.Localized.Title.1984.mkv";
  const key = "924|" + standalone;
  const start = Date.now() - 300_000;
  titles.linkAlias(titles.rawTid(film, true), tid);
  titles.linkAlias("magnet:924", tid);
  treeCache.set(924, [{ path: standalone }]);
  history.onWatchProgress(uid, "925|" + film, null,
    { p: 190_000, l: 200_000, a: start, c: start }, { tid: old, kind: "movie" });

  sync.apply(uid, { watchAnchors: [{ key, pos: 0, len: 200_000, at: start + 1 }] }, start + 1);
  send(uid, key, 120_000, start + 120_001, null, 200_000);
  const watched = history.get(uid, tid);
  assert.equal(watched?.completed, true);
  assert.equal(watched.rewatching, true);
  assert.equal(watched.posMs, 120_000);
  assert.equal(history.all(uid).length, 1);
  assert.equal(titles.resolveTid(old), old);
});

test("ratings include a different user's legacy collection vote on the first read after restart", t => {
  const { spawnSync } = require("node:child_process");
  const file = "Legacy.Restart.1984-Group.mkv";
  const old = titles.rawTid(file, true);
  const target = titles.rawTid("Legacy Restart (1984)", true);
  const voter = "u_92501", spectator = "u_92502", at = Date.now();
  const entry = {
    tid: old, kind: "movie", lastFileKey: "92501|" + file, firstWatchedAt: at,
    lastWatchedAt: at, watchedSec: 160, posMs: 160_000, lenMs: len, episodes: {}
  };
  for (const method of ["serverRating", "summary", "detail"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-collection-ratings-restart-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify({
      v: 1, users: { [voter]: { activeAt: at, clearedAllAt: 0, deletedAt: {}, items: { [old]: entry } } }
    }));
    fs.writeFileSync(path.join(dir, "ratings.json"), JSON.stringify({
      v: 1, items: { [old]: { [voter]: { s: 7, ca: at, ua: at }, [spectator]: { s: 5, ca: at, ua: at } } }
    }));
    const result = spawnSync(process.execPath, ["-e", `
      const assert = require("node:assert/strict");
      const ratings = require("./src/services/ratings");
      const titles = require("./src/services/titles");
      const [method, voter, spectator, old, target] = process.argv.slice(1);
      const vote = method === "serverRating" ? ratings.serverRating(target)
        : method === "summary" ? ratings.summary(spectator).server[target]
        : ratings.detail(spectator, target).serverRating;
      assert.equal(vote?.avg, 7);
      assert.equal(vote.count, 1);
      assert.equal(ratings.get(voter, old), null);
      assert.equal(ratings.get(spectator, old).s, 5);
      assert.equal(titles.resolveTid(old), old);
    `, method, voter, spectator, old, target], {
      cwd: path.join(__dirname, ".."), encoding: "utf8", env: { ...process.env, DATA_DIR: dir }
    });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("GET history restores metadata for a removed collection and returns its migrated rating", async t => {
  const users = require("../src/services/users");
  const ratings = require("../src/services/ratings");
  const user = users.findOrCreateUser({ id: 92203, username: "Legacy History" });
  const allowed = config.DISCORD_ALLOWED_USERS;
  config.DISCORD_ALLOWED_USERS = [...allowed, "92203"];
  t.after(() => { config.DISCORD_ALLOWED_USERS = allowed; });
  const file = "Unavailable (2008) - Part Two.mkv";
  const old = titles.rawTid("Unavailable (2008)", true);
  const tid = titles.rawTid("Unavailable - Part Two (2008)", true);
  assert.equal(treeCache.has(92203), false);
  assert.equal(titles.titles.items[tid], undefined);
  ratings.set(user.id, old, 8);
  history.onWatchProgress(user.id, `92203|${file}`, null, { p: 180_000, l: len, a: now }, { tid: old, kind: "movie" });
  t.mock.method(require("../src/services/library"), "getCachedLibrary", async () => ({ data: { magnets: [] } }));
  const app = require("../src/app").createApp();
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const pairing = users.createDevicePairing();
  users.authorizeDevicePairing(pairing.user_code, user.id);
  const token = users.pollDevicePairing(pairing.code).device_token;
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/history", {
    headers: { "X-Device-Token": token }
  });
  assert.equal(response.status, 200);
  const { items } = await response.json();
  assert.equal(items.length, 1);
  assert.equal(items[0].tid, tid);
  assert.equal(items[0].title, "Unavailable - Part Two");
  assert.equal(items[0].year, 2008);
  assert.equal(items[0].myRating, 8);
  assert.equal(items[0].inLibrary, false);
});

test("the first watched request updates the migrated collection entry for either completion value", async t => {
  const users = require("../src/services/users");
  const ids = ["92204", "92205"];
  const allowed = config.DISCORD_ALLOWED_USERS;
  config.DISCORD_ALLOWED_USERS = [...allowed, ...ids];
  t.after(() => { config.DISCORD_ALLOWED_USERS = allowed; });
  const server = require("../src/app").createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const file = "Watched.Route.1984.mkv";
  const old = titles.rawTid(file), tid = titles.rawTid(file, true);
  const at = Date.now() - 300_000;

  for (const [index, completed] of [true, false].entries()) {
    const user = users.findOrCreateUser({ id: ids[index], username: "Collection viewer" });
    const key = `${ids[index]}|${file}`;
    history.onWatchProgress(user.id, key, null,
      { p: completed ? 120_000 : 190_000, l: 200_000, a: at }, { tid: old, kind: "movie" });
    const pairing = users.createDevicePairing();
    users.authorizeDevicePairing(pairing.user_code, user.id);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/history/${old}/watched`, {
      method: "POST",
      headers: { "X-Device-Token": users.pollDevicePairing(pairing.code).device_token, "Content-Type": "application/json" },
      body: JSON.stringify({ completed })
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual([result.watched.tid, result.watched.completed, result.progressReset], [tid, completed, !completed]);
    assert.deepEqual(history.all(user.id).map(item => item.tid), [tid]);
  }
});

test("GET history counts a manual whole-series mark even with a partial current episode", async t => {
  const users = require("../src/services/users");
  const user = users.findOrCreateUser({ id: "92206", username: "Series viewer" });
  const allowed = config.DISCORD_ALLOWED_USERS;
  config.DISCORD_ALLOWED_USERS = [...allowed, "92206"];
  t.after(() => { config.DISCORD_ALLOWED_USERS = allowed; });
  t.mock.method(require("../src/services/library"), "getCachedLibrary", async () => ({ data: { magnets: [] } }));
  const tid = "tmdb:tv:92206";
  const key = "92206|Series.S01E01.mkv";
  titles.linkAlias("magnet:92206", tid);
  history.markWatched(user.id, tid, { completed: true }, now);
  send(user.id, key, 120_000, now + 120_000);
  const item = history.get(user.id, tid);
  assert.equal(item.episodes.S1E1.completed, false);
  assert.equal(item.manualTitleAt, now);

  const server = require("../src/app").createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const pairing = users.createDevicePairing();
  users.authorizeDevicePairing(pairing.user_code, user.id);
  const headers = { "X-Device-Token": users.pollDevicePairing(pairing.code).device_token };
  for (const [filter, expected] of [["completed", [[tid, true]]], ["in_progress", []]]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/history?filter=${filter}`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).items.map(item => [item.tid, item.currentCompleted]), expected);
  }
});

test("unmarking drops a manual-only title and syncs zero for watched versions", () => {
  const uid = "u_60";
  const manual = "tmdb:movie:600";
  history.markWatched(uid, manual, { completed: true }, now);
  assert.equal(history.markWatched(uid, manual, { completed: false }, now + 1), null);
  assert.equal(history.get(uid, manual), null);

  const first = "601|Azimuth.mkv";
  const other = "602|Azimuth.4k.mkv";
  const cid = "m:azimuth";
  const tid = "cid:" + cid;
  send(uid, first, 120_000, now, cid);
  send(uid, first, 2_900_000, now + 1_300_000, cid);
  send(uid, first, 5_700_000, now + 2_650_000, cid);
  send(uid, other, 5_700_000, now + 2_650_500, cid);
  assert.equal(history.get(uid, tid)?.completed, true);
  const at = now + 2_651_000;
  const item = history.markWatched(uid, tid, { completed: false }, at);
  assert.equal(item.completed, false);
  assert.equal(item.posMs, 0);
  assert.equal(item.progress, 0);
  assert.ok(item.watchedSec > 0);
  assert.deepEqual(sync.changesSince(uid, at, at).watch.map(({ key, pos }) => [key, pos]), [[first, 0], [other, 0]]);
  send(uid, first, 5_700_000, at, cid);
  assert.equal(sync.getProgress(uid, first).pos, 0);
});

test("unmarking one manually marked episode leaves other episodes intact", () => {
  const uid = "u_61";
  const tid = "tmdb:tv:610";
  history.markWatched(uid, tid, { completed: true, s: 1, e: 1 }, now);
  history.markWatched(uid, tid, { completed: true, s: 1, e: 2 }, now + 1);
  const item = history.markWatched(uid, tid, { completed: false, s: 1, e: 2 }, now + 2);
  assert.equal(item.e, 1);
  assert.equal(item.episodes.S1E2, undefined);
  assert.equal(item.episodes.S1E1.completed, true);
});

test("old deletion tombstones expire with the sync acceptance window", () => {
  const uid = "u_62";
  const key = "621|Zenith.mkv";
  send(uid, key, 120_000, now);
  history.remove(uid, "magnet:621", now + 1);
  history.sweep(now + config.SYNC_IDLE_DAYS * 86_400_000 + 2);
  history.onWatchProgress(uid, key, null, { p: 120_000, l: len, a: now }, { tid: "magnet:621" });
  assert.equal(history.get(uid, "magnet:621").posMs, 120_000);
});

test("marking a series without episode numbers only changes the latest known episode", () => {
  const uid = "u_301";
  const tid = "tmdb:tv:3011";
  history.markWatched(uid, tid, { completed: true, s: 1, e: 1 }, now);
  history.markWatched(uid, tid, { completed: true, s: 1, e: 2 }, now + 1);
  const item = history.markWatched(uid, tid, { completed: false }, now + 2);
  assert.equal(item.episodes.S1E1.completed, true);
  assert.equal(item.episodes.S1E2, undefined);
  assert.equal(item.completed, true);
});

test("a manual title-only series completion survives progress on the first episode", () => {
  const uid = "u_302";
  const tid = "tmdb:tv:3021";
  titles.linkAlias("magnet:3021", tid);
  history.markWatched(uid, tid, { completed: true }, now);
  send(uid, "3021|Signal.S01E01.mkv", 120_000, now + 120_000);
  const item = history.get(uid, tid);
  assert.equal(item.episodes.S1E1.completed, false);
  assert.equal(item.completed, true);
  assert.equal(item.completedAt, now);
  assert.equal(item.watchCount, 1);
});

test("unmark publishes a zero position even after sync has evicted the file", async t => {
  const users = require("../src/services/users");
  const user = users.findOrCreateUser({ id: 30301, username: "Expired resume" });
  const allowed = config.DISCORD_ALLOWED_USERS;
  config.DISCORD_ALLOWED_USERS = [...allowed, "30301"];
  t.after(() => { config.DISCORD_ALLOWED_USERS = allowed; });
  const uid = user.id;
  const tid = "magnet:3031";
  const key = "3031|Expired.mkv";
  const at = Date.now() - 1_200_000;
  send(uid, key, 120_000, at, "m:expired", 1_200_000);
  send(uid, key, 1_150_000, at + 1_030_000, "m:expired", 1_200_000);
  const canonical = titles.resolveTid(tid);
  assert.equal(history.get(uid, canonical).completed, true);
  const resetAt = at + (config.SYNC_IDLE_DAYS + 1) * 86_400_000;
  sync.sweep(resetAt);
  assert.equal(sync.getProgress(uid, key), null);

  t.mock.method(Date, "now", () => resetAt);
  const app = require("../src/app").createApp();
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const pairing = users.createDevicePairing();
  users.authorizeDevicePairing(pairing.user_code, uid);
  const token = users.pollDevicePairing(pairing.code).device_token;
  const post = (route, body) => fetch("http://127.0.0.1:" + server.address().port + route, {
    method: "POST",
    headers: { "X-Device-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  assert.equal((await post("/api/history/" + canonical + "/watched", { completed: false })).status, 200);
  const stale = { key, pos: 1_150_000, at: resetAt - 100, len: 1_200_000, cid: "m:expired" };
  const response = await post("/api/sync", { since: resetAt, watch: [stale] });
  const synced = await response.json();
  assert.equal(response.status, 200, JSON.stringify(synced));
  assert.equal(synced.accepted.watch, 0);
  assert.deepEqual(synced.watch, [{ key, pos: 0, len: 1_200_000, at: resetAt, cid: "m:expired" }]);
});

test("legacy title metadata is migrated out of the stats directory", () => {
  const saved = JSON.parse(fs.readFileSync(path.join(config.DATA_DIR, "titles.json"), "utf8"));
  assert.equal(saved.v, 1);
  assert.equal(saved.items["tmdb:movie:111"].title, "Blade Runner 2049");
});

test("newer data files are backed up before an older server writes them", t => {
  const { spawnSync } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-newer-data-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = JSON.stringify({ v: 2, future: ["preserve me"] });
  for (const file of ["history.json", "ratings.json", "titles.json"]) fs.writeFileSync(path.join(dir, file), original);
  const result = spawnSync(process.execPath, ["-e", `
    const titles = require("./src/services/titles");
    const history = require("./src/services/history");
    const ratings = require("./src/services/ratings");
    titles.snapshot("tmdb:movie:1", { name: "One" });
    history.markWatched("u_1", "tmdb:movie:1", { completed: true });
    ratings.set("u_1", "tmdb:movie:1", 6);
    for (const writer of require("./src/utils/json-writer").pendingWriters) writer.flush();
  `], { cwd: path.join(__dirname, ".."), env: { ...process.env, DATA_DIR: dir }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const files = fs.readdirSync(dir);
  for (const file of ["history.json", "ratings.json", "titles.json"]) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")).v, 1);
    const backup = files.find(name => name.startsWith(file + ".v2-") && name.endsWith(".bak"));
    assert.ok(backup, file);
    assert.equal(fs.readFileSync(path.join(dir, backup), "utf8"), original);
  }
});

test("unmarking S1E1 never clears an identically numbered episode in S2", () => {
  const uid = "u_304";
  const tid = "tmdb:tv:3041";
  titles.linkAlias("magnet:3041", tid);
  const second = "3041|Show.S02E01.mkv";
  history.markWatched(uid, tid, { completed: true, s: null, e: 1 }, now);
  send(uid, second, 120_000, now + 120_000);
  history.markWatched(uid, tid, { completed: false, s: 1, e: 1 }, now + 125_000);
  assert.equal(sync.getProgress(uid, second).pos, 120_000);
  assert.equal(history.get(uid, tid).episodes.S1E1, undefined);
});

test("clearing a whole-series mark preserves the episodes and their resume positions", () => {
  const uid = "u_305";
  const tid = "tmdb:tv:3051";
  const key = "3051|Show.S01E01.mkv";
  titles.linkAlias("magnet:3051", tid);
  history.markWatched(uid, tid, { completed: true }, now);
  send(uid, key, 120_000, now + 120_000);
  const before = structuredClone(history.get(uid, tid));
  const result = history.markWatched(uid, tid, { completed: false }, now + 125_000);
  assert.equal(result.manualTitleAt, undefined);
  assert.equal(result.completed, false);
  assert.equal(result.posMs, before.posMs);
  assert.deepEqual(result.episodes, before.episodes);
  assert.equal(sync.getProgress(uid, key).pos, 120_000);
  history.markWatched(uid, tid, { completed: true }, now + 130_000);
  assert.equal(history.get(uid, tid).manualTitleAt, now + 130_000);
  assert.equal(history.get(uid, tid).episodes.S1E1.completed, false);
});

test("real playback right after a manual film mark counts as another viewing", () => {
  const uid = "u_306";
  const tid = "tmdb:movie:3061";
  const key = "3061|Airship.mkv";
  titles.linkAlias("magnet:3061", tid);
  history.markWatched(uid, tid, { completed: true }, now);
  sync.apply(uid, { watchAnchors: [{ key, pos: 0, len, at: now + 1000 }] }, now + 1000);
  send(uid, key, 120_000, now + 121_000);
  assert.equal(history.get(uid, tid).rewatching, true);
  assert.equal(history.get(uid, tid).manual, false);
  for (let pos = 1_000_000; pos <= 5_000_000; pos += 1_000_000)
    send(uid, key, pos, now + pos + 1000);
  send(uid, key, 5_700_000, now + 5_701_000);
  assert.equal(history.get(uid, tid).watchCount, 2);
  assert.equal(history.get(uid, tid).rewatching, false);
});

test("new partial playback after unmark cannot erase completed playback on an alias", () => {
  const uid = "u_307";
  const alias = "magnet:3071";
  const target = "tmdb:movie:3071";
  const key = "3071|Compass.mkv";
  const identity = { tid: alias, kind: "movie" };
  history.markWatched(uid, target, { completed: true }, now);
  history.onWatchProgress(uid, key, null, { p: 120_000, l: len, a: now + 120_000 }, identity);
  history.markWatched(uid, alias, { completed: false }, now + 121_000);
  history.onWatchProgress(uid, key, null, { p: 120_000, l: len, a: now + 250_000 }, identity);
  assert.equal(history.get(uid, alias).manual, false);
  titles.linkAlias(alias, target);
  assert.equal(history.get(uid, target).completed, true);
});

test("a later seek anchor does not discard earlier playback queued in the same push", () => {
  const uid = "u_308";
  const key = "3081|Compass.mkv";
  const tid = "magnet:3081";
  sync.apply(uid, {
    watchAnchors: [{ key, pos: 700_000, len, at: now + 130_000 }, { key, pos: 0, len, at: now }],
    watch: [{ key, pos: 120_000, len, at: now + 120_000 }]
  }, now + 130_000);
  assert.equal(history.get(uid, tid).posMs, 120_000);
  assert.equal(history.get(uid, tid).watchedSec, 120);
  assert.equal(sync.getProgress(uid, key).pos, 120_000);
});

test("continuous 4x playback qualifies for server history", () => {
  const uid = "u_309";
  const key = "3091|Airship.mkv";
  sync.apply(uid, { watchAnchors: [{ key, pos: 0, len, at: now }] }, now);
  send(uid, key, 120_000, now + 30_000);
  assert.equal(history.get(uid, "magnet:3091").watchedSec, 120);
});

test("alias promotion preserves a newer whole-series clear", () => {
  const uid = "u_310";
  const alias = "cid:s:observatory";
  const target = "tmdb:tv:3101";
  history.markWatched(uid, alias, { completed: true }, now);
  history.markWatched(uid, target, { completed: true }, now + 1);
  history.onWatchProgress(uid, "3101|Show.S01E01.mkv", null,
    { p: 120_000, l: len, a: now + 120_000 }, { tid: target, kind: "tv", s: 1, e: 1 });
  history.markWatched(uid, target, { completed: false }, now + 125_000);
  titles.linkAlias(alias, target);
  assert.equal(history.get(uid, target).manualTitleAt, undefined);
  assert.equal(history.get(uid, target).completed, false);
});

test("unlink leaves the old title history and pending playback with their original title", () => {
  const uid = "u_311";
  const old = "tmdb:movie:3111";
  const next = "magnet:3111";
  const key = "3111|Unlinked Observatory.mkv";
  const rejectedCid = "m:unrelated-film";
  const correctedCid = "m:unlinked-observatory";
  titles.snapshot(old, { name: "Unrelated Film", kind: "movie" });
  titles.linkAlias(next, old);
  titles.linkAlias("cid:" + rejectedCid, old);
  send(uid, key, 120_000, now, rejectedCid);
  history.markPrompt(uid, old, true);
  titles.unlinkRejectedTitle({ id: 3111, name: "Unlinked Observatory" }, rejectedCid, "movie", "Unlinked Observatory.mkv");
  send(uid, key, 245_000, now + 125_000, correctedCid);
  assert.equal(history.get(uid, next), null);
  assert.equal(history.get(uid, old).posMs, 120_000);
  assert.equal(history.prompted(uid)[old].dismissed, true);
  send(uid, key, 365_000, now + 245_000, correctedCid);
  assert.equal(history.get(uid, next).watchedSec, 120);
});

test("history deletion suppresses stale anchors while retaining independent resume data", () => {
  const uid = "u_312";
  const key = "3121|Horizon.mkv";
  const tid = "magnet:3121";
  send(uid, key, 120_000, now);
  history.remove(uid, tid, now + 130_000);
  sync.apply(uid, { watchAnchors: [{ key, pos: 120_000, len, at: now + 125_000 }],
    watch: [{ key, pos: 125_000, len, at: now + 129_000 }] }, now + 131_000);
  assert.equal(history.get(uid, tid), null);
  assert.equal(sync.getProgress(uid, key).pos, 125_000);
});

test("history locates the requested episode across ready releases and defaults unknown season to one", async t => {
  const { libraryLocations } = require("../src/services/watch-titles");
  const tid = "tmdb:tv:3131";
  t.mock.method(require("../src/services/library"), "getCachedLibrary", async () => ({ data: { magnets: [
    { id: 3132, tid, statusCode: 4, files: [{ path: "Show.S02E01.mkv" }] },
    { id: 3131, tid, statusCode: 4, files: [{ path: "Show.E01.mkv" }] }
  ] } }));
  const locate = await libraryLocations();
  assert.equal(locate(tid, null, null, 1).magnetId, 3131);
  assert.equal(locate(tid, "3130|Missing.S02E01.mkv", 2, 1).magnetId, 3132);
});

test("POST /api/history/:tid/watched reports progressReset from actual unmark outcome and GET /api/history exposes friendsRating", async t => {
  const { createApp } = require("../src/app");
  const ratings = require("../src/services/ratings");
  const { findOrCreateUser, createDevicePairing, authorizeDevicePairing, pollDevicePairing } = require("../src/services/users");
  const tokenFor = uid => {
    const pairing = createDevicePairing();
    authorizeDevicePairing(pairing.user_code, uid);
    return pollDevicePairing(pairing.code).device_token;
  };
  t.mock.method(require("../src/services/library"), "getLibrary", async () => ({ data: { magnets: [] } }));
  const user = findOrCreateUser({ id: 3141, username: "Unmark User" });
  const friend = findOrCreateUser({ id: 3142, username: "Friend User" });
  const token = tokenFor(user.id);
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const address = "http://127.0.0.1:" + server.address().port;
  const req = (url, method = "GET", body) => fetch(address + url, {
    method,
    headers: { "X-Device-Token": token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  // Case 1a: series with manualTitleAt, empty episodes, non-zero watchedSec/posMs -> resetWatch called & progressReset: true
  const tidA = "tmdb:tv:31410";
  const keyA = "31410|ManualShow.mkv";
  sync.apply(user.id, { watchAnchors: [{ key: keyA, pos: 0, len, at: now }] }, now);
  send(user.id, keyA, 180_000, now + 180_000);
  titles.snapshot(tidA, { name: "Manual Show", kind: "tv" });
  history.onWatchProgress(user.id, keyA, null, { p: 180_000, l: len, a: now + 180_000 }, { tid: tidA, kind: "tv", s: null, e: null });
  history.markWatched(user.id, tidA, { completed: true }, now + 181_000);
  const itemA = history.get(user.id, tidA);
  assert.ok(itemA.manualTitleAt);
  assert.deepEqual(itemA.episodes, {});
  assert.ok(itemA.watchedSec > 0 && itemA.posMs > 0);
  let resetCalls = 0;
  const origResetWatch = sync.resetWatch;
  t.mock.method(sync, "resetWatch", (...args) => { resetCalls++; return origResetWatch(...args); });
  const respA = await (await req(`/api/history/${tidA}/watched`, "POST", { completed: false })).json();
  assert.equal(resetCalls, 1);
  assert.equal(respA.progressReset, true);

  // Case 1b: series without manualTitleAt, non-empty episodes, e == null -> sync NOT reset & progressReset: false
  const tidB = "tmdb:tv:31420";
  const keyB = "31420|EpisodesShow.S01E01.mkv";
  sync.apply(user.id, { watchAnchors: [{ key: keyB, pos: 0, len, at: now }] }, now);
  history.onWatchProgress(user.id, keyB, null, { p: 240_000, l: len, a: now + 240_000 }, { tid: tidB, kind: "tv", s: 1, e: 1 });
  const itemB = history.get(user.id, tidB);
  itemB.s = null;
  itemB.e = null;
  assert.equal(itemB.manualTitleAt, undefined);
  assert.ok(Object.keys(itemB.episodes).length > 0);
  resetCalls = 0;
  const respB = await (await req(`/api/history/${tidB}/watched`, "POST", { completed: false })).json();
  assert.equal(resetCalls, 0);
  assert.equal(respB.progressReset, false);
  assert.ok(respB.watched.manualTitleClearedAt);

  // DEF-06: GET /api/history returns friendsRating excluding the current user
  ratings.set(user.id, tidB, 10);
  ratings.set(friend.id, tidB, 6);
  const list = await (await req("/api/history?limit=10")).json();
  const rowB = list.items.find(it => it.tid === tidB);
  assert.ok(rowB);
  assert.deepEqual(rowB.serverRating, { avg: 8, count: 2 });
  assert.deepEqual(rowB.friendsRating, { avg: 6, count: 1 });
});

test("GET /api/history keeps rewatching movies in completed with progress and preserves episode filtering", async t => {
  const users = require("../src/services/users");
  const user = users.findOrCreateUser({ id: 31500, username: "Rewatch History User" });
  const allowed = config.DISCORD_ALLOWED_USERS;
  config.DISCORD_ALLOWED_USERS = [...allowed, "31500"];
  t.after(() => { config.DISCORD_ALLOWED_USERS = allowed; });
  t.mock.method(require("../src/services/library"), "getCachedLibrary", async () => ({ data: { magnets: [] } }));
  const uid = user.id;

  // 1. Completed movie with active rewatch
  const rewatchingMovieTid = "tmdb:movie:31501";
  const rewatchingKey = "31501|Rewatch.Movie.mkv";
  titles.linkAlias("magnet:31501", rewatchingMovieTid);
  titles.snapshot(rewatchingMovieTid, { name: "Rewatch Movie", kind: "movie" });
  send(uid, rewatchingKey, 120_000, now);
  send(uid, rewatchingKey, 2_900_000, now + 1_300_000);
  send(uid, rewatchingKey, 5_700_000, now + 2_650_000);
  const firstCompletedAt = history.get(uid, rewatchingMovieTid).completedAt;
  const firstWatchCount = history.get(uid, rewatchingMovieTid).watchCount;
  assert.equal(firstWatchCount, 1);
  const rewatchStart = now + 3_000_000;
  sync.apply(uid, { watchAnchors: [{ key: rewatchingKey, pos: 0, len, at: rewatchStart }] }, rewatchStart);
  send(uid, rewatchingKey, 180_000, rewatchStart + 180_000);
  const rewatchingState = history.get(uid, rewatchingMovieTid);
  assert.equal(rewatchingState.completed, true);
  assert.equal(rewatchingState.rewatching, true);
  assert.equal(rewatchingState.completedAt, firstCompletedAt);
  assert.equal(rewatchingState.watchCount, firstWatchCount);

  // 2. Completed movie without rewatch
  const completedMovieTid = "tmdb:movie:31502";
  const completedKey = "31502|Completed.Movie.mkv";
  titles.linkAlias("magnet:31502", completedMovieTid);
  titles.snapshot(completedMovieTid, { name: "Completed Movie", kind: "movie" });
  send(uid, completedKey, 120_000, now);
  send(uid, completedKey, 2_900_000, now + 1_300_000);
  send(uid, completedKey, 5_700_000, now + 2_650_000);
  assert.equal(history.get(uid, completedMovieTid).completed, true);
  assert.equal(history.get(uid, completedMovieTid).rewatching, false);

  // 3. First-time started movie
  const inProgressMovieTid = "tmdb:movie:31503";
  const inProgressKey = "31503|Started.Movie.mkv";
  titles.linkAlias("magnet:31503", inProgressMovieTid);
  titles.snapshot(inProgressMovieTid, { name: "Started Movie", kind: "movie" });
  send(uid, inProgressKey, 180_000, now + 180_000);
  assert.equal(history.get(uid, inProgressMovieTid).completed, false);
  assert.equal(history.get(uid, inProgressMovieTid).rewatching, false);

  // 4. Rewatch after manual completion
  const manualRewatchTid = "tmdb:movie:31504";
  const manualKey = "31504|Manual.Movie.mkv";
  titles.linkAlias("magnet:31504", manualRewatchTid);
  titles.snapshot(manualRewatchTid, { name: "Manual Movie", kind: "movie" });
  history.markWatched(uid, manualRewatchTid, { completed: true }, now);
  const manualCompletedAt = history.get(uid, manualRewatchTid).completedAt;
  const manualWatchCount = history.get(uid, manualRewatchTid).watchCount;
  assert.equal(manualWatchCount, 1);
  sync.apply(uid, { watchAnchors: [{ key: manualKey, pos: 0, len, at: now + 1000 }] }, now + 1000);
  send(uid, manualKey, 240_000, now + 241_000);
  const manualRewatchState = history.get(uid, manualRewatchTid);
  assert.equal(manualRewatchState.completed, true);
  assert.equal(manualRewatchState.rewatching, true);
  assert.equal(manualRewatchState.completedAt, manualCompletedAt);
  assert.equal(manualRewatchState.watchCount, manualWatchCount);

  // 5. Series with completed earlier episode and partial current episode (top-level completed is true)
  const seriesTid = "tmdb:tv:31505";
  const ep1Key = "31505|Series.S01E01.mkv";
  const ep2Key = "31505|Series.S01E02.mkv";
  titles.linkAlias("magnet:31505", seriesTid);
  titles.snapshot(seriesTid, { name: "Partial Current Ep Series", kind: "tv" });
  send(uid, ep1Key, 120_000, now, null, 1_200_000);
  send(uid, ep1Key, 1_100_000, now + 980_000, null, 1_200_000);
  send(uid, ep2Key, 180_000, now + 1_200_000, null, 1_200_000);
  const seriesItem = history.get(uid, seriesTid);
  assert.equal(seriesItem.completed, true);
  assert.equal(seriesItem.e, 2);
  assert.equal(seriesItem.episodes.S1E2.completed, false);

  // 6. Legacy movie entry without kind and without e
  const legacyMovieTid = "magnet:31506";
  const legacyKey = "31506|Legacy.Movie.mkv";
  send(uid, legacyKey, 120_000, now);
  send(uid, legacyKey, 2_900_000, now + 1_300_000);
  send(uid, legacyKey, 5_700_000, now + 2_650_000);
  sync.apply(uid, { watchAnchors: [{ key: legacyKey, pos: 0, len, at: rewatchStart }] }, rewatchStart);
  send(uid, legacyKey, 300_000, rewatchStart + 300_000);
  const legacyItem = history.get(uid, legacyMovieTid);
  delete legacyItem.kind;
  assert.equal(legacyItem.kind, undefined);
  assert.equal(legacyItem.e, null);
  assert.equal(legacyItem.completed, true);
  assert.equal(legacyItem.rewatching, true);

  const server = require("../src/app").createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const pairing = users.createDevicePairing();
  users.authorizeDevicePairing(pairing.user_code, uid);
  const headers = { "X-Device-Token": users.pollDevicePairing(pairing.code).device_token };
  const getFilter = async filter => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/history?filter=${filter}`, { headers });
    assert.equal(response.status, 200);
    return (await response.json()).items;
  };

  const allItems = await getFilter("all");
  const completedItems = await getFilter("completed");
  const inProgressItems = await getFilter("in_progress");

  const sorted = ids => [...ids].sort();
  assert.deepEqual(
    sorted(allItems.map(item => item.tid)),
    sorted([rewatchingMovieTid, completedMovieTid, inProgressMovieTid, manualRewatchTid, seriesTid, legacyMovieTid])
  );
  assert.deepEqual(
    sorted(completedItems.map(item => item.tid)),
    sorted([rewatchingMovieTid, completedMovieTid, manualRewatchTid, legacyMovieTid])
  );
  assert.deepEqual(
    sorted(inProgressItems.map(item => item.tid)),
    sorted([inProgressMovieTid, seriesTid])
  );

  const rewatchRow = completedItems.find(item => item.tid === rewatchingMovieTid);
  assert.equal(rewatchRow.currentCompleted, true);
  assert.equal(rewatchRow.completed, true);
  assert.equal(rewatchRow.rewatching, true);
  assert.equal(rewatchRow.progress, 180_000 / len);

  const manualRow = completedItems.find(item => item.tid === manualRewatchTid);
  assert.equal(manualRow.currentCompleted, true);
  assert.equal(manualRow.completed, true);
  assert.equal(manualRow.rewatching, true);
  assert.equal(manualRow.progress, 240_000 / len);

  const seriesRow = inProgressItems.find(item => item.tid === seriesTid);
  assert.equal(seriesRow.completed, true);
  assert.equal(seriesRow.currentCompleted, false);

  const legacyRow = completedItems.find(item => item.tid === legacyMovieTid);
  assert.equal(legacyRow.currentCompleted, true);
  assert.equal(legacyRow.completed, true);
  assert.equal(legacyRow.rewatching, true);
  assert.equal(legacyRow.progress, 300_000 / len);

  // Completing the rewatch updates completedAt, increments watchCount once, clears rewatching, stays in completed
  let finishAt = rewatchStart + 1_000_000;
  for (let pos = 1_000_000; pos <= 5_000_000; pos += 1_000_000) {
    send(uid, rewatchingKey, pos, finishAt);
    finishAt += 1_000_000;
  }
  send(uid, rewatchingKey, 5_700_000, finishAt);
  const finished = history.get(uid, rewatchingMovieTid);
  assert.ok(finished.completedAt > firstCompletedAt);
  assert.equal(finished.watchCount, 2);
  assert.equal(finished.rewatching, false);
  const completedAfter = await getFilter("completed");
  const inProgressAfter = await getFilter("in_progress");
  const finishedRow = completedAfter.find(item => item.tid === rewatchingMovieTid);
  assert.ok(finishedRow);
  assert.equal(finishedRow.currentCompleted, true);
  assert.equal(finishedRow.completed, true);
  assert.equal(finishedRow.rewatching, false);
  assert.equal(inProgressAfter.some(item => item.tid === rewatchingMovieTid), false);
});

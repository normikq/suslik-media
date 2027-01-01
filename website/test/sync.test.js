"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-sync-test-"));

const test = require("node:test");
const assert = require("node:assert/strict");

const { apply, changesSince, getProgress, sweep, dropMagnet, _reset } = require("../src/services/sync");

const DAY = 24 * 3600 * 1000;
const U = "u_100";

test("sync: progress and tracks go to the account and come back", () => {
  _reset();
  const now = 1_000 * DAY;
  const r = apply(U, {
    watch: [{ key: "42|Season 1/E01.mkv", pos: 60_000, len: 2_400_000, at: now - 1000 }],
    tracks: [{ key: "m42", audio: "Дубляж [Russian]", spu: "__off__", at: now - 1000 }]
  }, now);
  assert.deepEqual(r, { watch: 1, tracks: 1 });
  const all = changesSince(U, 0, now);
  assert.deepEqual(all.watch, [{ key: "42|Season 1/E01.mkv", pos: 60_000, len: 2_400_000, at: now - 1000 }]);
  assert.deepEqual(all.tracks, [{ key: "m42", audio: "Дубляж [Russian]", spu: "__off__", sidecar: null, at: now - 1000 }]);
  // Другой пользователь ничего не видит, вход по паролю — тоже
  assert.equal(changesSince("u_200", 0, now).watch.length, 0);
  assert.deepEqual(apply("shared", { watch: [{ key: "1|a", pos: 1, at: now }] }, now), { watch: 0, tracks: 0 });
});

test("sync: the later choice wins, an older one is ignored, missing fields stay", () => {
  _reset();
  const now = 1_000 * DAY;
  apply(U, { watch: [{ key: "7|f.mkv", pos: 500_000, len: 900_000, at: now - 10 }] }, now);
  apply(U, { watch: [{ key: "7|f.mkv", pos: 100_000, len: 900_000, at: now - 20 }] }, now);
  assert.equal(changesSince(U, 0, now).watch[0].pos, 500_000);
  apply(U, { tracks: [{ key: "m7", audio: "A", spu: "S", at: now - 10 }] }, now);
  apply(U, { tracks: [{ key: "m7", sidecar: "rus 1", at: now - 5 }] }, now);
  assert.deepEqual(changesSince(U, 0, now).tracks[0], { key: "m7", audio: "A", spu: "S", sidecar: "rus 1", at: now - 5 });
  // Время клиента из будущего не закрепляет запись навсегда
  apply(U, { watch: [{ key: "7|f.mkv", pos: 1, len: 900_000, at: now + 10 * DAY }] }, now);
  assert.equal(changesSince(U, 0, now).watch[0].at, now);
});

test("sync: only what changed since the last answer", () => {
  _reset();
  const t0 = 1_000 * DAY;
  apply(U, { watch: [{ key: "1|a.mkv", pos: 10_000, len: 0, at: t0 }] }, t0);
  const first = changesSince(U, 0, t0 + 5);
  assert.equal(first.watch.length, 1);
  apply(U, { watch: [{ key: "2|b.mkv", pos: 20_000, len: 0, at: t0 + 100 }] }, t0 + 100);
  const next = changesSince(U, first.now, t0 + 200);
  assert.deepEqual(next.watch.map(w => w.key), ["2|b.mkv"]);
});

test("sync: bad entries are skipped", () => {
  _reset();
  const now = 1_000 * DAY;
  const r = apply(U, {
    watch: [
      { key: "no-id", pos: 1, at: now },
      { key: "1|a", pos: -5, at: now },
      { key: "1|a", pos: 5 },
      { key: 5, pos: 5, at: now }
    ],
    tracks: [
      { key: "title", audio: "x", at: now },
      { key: "m1", audio: 12, at: now },
      { key: "m1", audio: "bad\nline", at: now },
      { key: "m1", at: now }
    ]
  }, now);
  assert.deepEqual(r, { watch: 0, tracks: 0 });
});

test("sync: unused for 10 days is removed; watching a film keeps its tracks", () => {
  _reset();
  const t0 = 1_000 * DAY;
  apply(U, {
    watch: [{ key: "5|old.mkv", pos: 10_000, len: 0, at: t0 }],
    tracks: [
      { key: "m5", audio: "A", at: t0 },
      { key: "m9", audio: "B", at: t0 },
      { key: "*", audio: "A", at: t0 }
    ]
  }, t0);
  // Через 6 дней смотрят другую серию того же сериала: его дорожки и общий выбор продлеваются
  apply(U, { watch: [{ key: "5|new.mkv", pos: 20_000, len: 0, at: t0 + 6 * DAY }] }, t0 + 6 * DAY);
  assert.equal(sweep(t0 + 11 * DAY), 2); // 5|old.mkv и m9
  const left = changesSince(U, 0, t0 + 11 * DAY);
  assert.deepEqual(left.watch.map(w => w.key), ["5|new.mkv"]);
  assert.deepEqual(left.tracks.map(t => t.key).sort(), ["*", "m5"]);
  assert.equal(sweep(t0 + 17 * DAY), 3);
  assert.equal(changesSince(U, 0, t0 + 17 * DAY).watch.length, 0);
  // Устаревшее не принимается вовсе (первая выгрузка старого прогресса с клиента)
  assert.equal(apply(U, { watch: [{ key: "5|x.mkv", pos: 1, len: 0, at: t0 }] }, t0 + 17 * DAY).watch, 0);
});

test("sync: a removed torrent leaves the account", () => {
  _reset();
  const now = 1_000 * DAY;
  apply(U, {
    watch: [{ key: "3|a.mkv", pos: 1, len: 0, at: now }, { key: "33|a.mkv", pos: 1, len: 0, at: now }],
    tracks: [{ key: "m3", audio: "A", at: now }]
  }, now);
  dropMagnet(3);
  const left = changesSince(U, 0, now);
  assert.deepEqual(left.watch.map(w => w.key), ["33|a.mkv"]);
  assert.equal(left.tracks.length, 0);
});

test("sync: канонический прогресс fallback по canonical_id (cid)", () => {
  _reset();
  const now = 1_000 * DAY;
  // Смотрели 30 минут 1080p Remux на ПК
  apply(U, {
    watch: [{
      key: "101|Dune.2021.1080p.BDRemux.mkv",
      pos: 1800_000,
      len: 9000_000,
      cid: "m:dune_2021:theatrical",
      at: now
    }]
  }, now);

  const changes = changesSince(U, 0, now);
  assert.equal(changes.watch[0].cid, "m:dune_2021:theatrical");

  // Открываем тот же файл: прямое совпадение
  const direct = getProgress(U, "101|Dune.2021.1080p.BDRemux.mkv", "m:dune_2021:theatrical");
  assert.equal(direct.pos, 1800_000);

  // Открываем лёгкий 1080p BDRip на смартфоне: ключ другой, но cid совпадает
  const fallback = getProgress(U, "102|Dune.2021.1080p.BDRip.mkv", "m:dune_2021:theatrical");
  assert.ok(fallback);
  assert.equal(fallback.pos, 1800_000);
  assert.equal(fallback.cid, "m:dune_2021:theatrical");
});

test("sync: качество и дорожки сериала с fallback по canonical_id (cid)", () => {
  const { getTracks } = require("../src/services/sync");
  const now = 1700_000_000_000;
  apply(U, {
    tracks: [{
      key: "m101",
      audio: "HDRezka",
      spu: "__off__",
      quality: "2160p",
      cid: "s:fallout_2024:season_1",
      at: now
    }]
  }, now);

  const changes = changesSince(U, 0, now);
  assert.equal(changes.tracks[0].audio, "HDRezka");
  assert.equal(changes.tracks[0].quality, "2160p");
  assert.equal(changes.tracks[0].cid, "s:fallout_2024:season_1");

  // Открываем раздачу 1080p того же сериала (m102): fallback по cid
  const res = getTracks(U, "m102", "s:fallout_2024:season_1");
  assert.ok(res);
  assert.equal(res.audio, "HDRezka");
  assert.equal(res.quality, "2160p");
  assert.equal(res.cid, "s:fallout_2024:season_1");
});

test("sync: поиск по cid видит новые записи и забывает удалённые раздачи", () => {
  _reset();
  const { getTracks } = require("../src/services/sync");
  const now = 1_000 * DAY;
  apply(U, { watch: [{ key: "101|a.mkv", pos: 10, len: 100, at: now - 5, cid: "m:x_2020:default" }] }, now);
  assert.equal(getProgress(U, "202|b.mkv", "m:x_2020:default").key, "101|a.mkv");
  // более свежая запись с тем же cid должна вытеснить прежний результат из индекса
  apply(U, { watch: [{ key: "202|b.mkv", pos: 50, len: 100, at: now - 1, cid: "m:x_2020:default" }] }, now);
  assert.equal(getProgress(U, "303|c.mkv", "m:x_2020:default").key, "202|b.mkv");
  apply(U, { tracks: [{ key: "m101", at: now - 2, audio: "ru", spu: null, sidecar: null, cid: "m:x_2020:default" }] }, now);
  assert.equal(getTracks(U, "m999", "m:x_2020:default").key, "m101");
  dropMagnet(202);
  assert.equal(getProgress(U, "303|c.mkv", "m:x_2020:default").key, "101|a.mkv");
});

test("resume lookup shares a CID only with the same episode and season", () => {
  _reset();
  const now = 1_000 * DAY;
  const cid = "s:observatory";
  const first = { key: "421|Show.E01.mkv", pos: 30_000, len: 90_000, cid, at: now - 1 };
  const second = { ...first, key: "422|Show.S02E01.mkv", pos: 50_000, at: now };
  apply(U, { watch: [first, second] }, now);
  assert.equal(getProgress(U, "423|Show.S01E01.mkv", cid).pos, 30_000);
  assert.equal(getProgress(U, "423|Show.S02E01.mkv", cid).pos, 50_000);
  assert.equal(getProgress(U, "423|Show.S01E02.mkv", cid), null);
  assert.equal(getProgress(U, "423|Show.mkv", cid), null);
});

test("A2: tracks[].sidecar three-state semantics and isolation from * and other cid releases", () => {
  _reset();
  const { getTracks } = require("../src/services/sync");
  const now = 1_000 * DAY;
  const cid = "m:sidecar_test:default";

  // Initial choice on m50, another release m51 with same cid, and global *
  apply(U, {
    tracks: [
      { key: "m50", audio: "Оригинал", sidecar: "voice1.mka", cid, at: now - 100 },
      { key: "m51", audio: "Дубляж", sidecar: "other.mka", cid, at: now - 100 },
      { key: "*", audio: "Оригинал", sidecar: "global.mka", at: now - 100 }
    ]
  }, now);
  assert.equal(getTracks(U, "m50").sidecar, "voice1.mka");

  // Absent, null, and "" preserve previous sidecar value
  apply(U, { tracks: [{ key: "m50", audio: "Оригинал 2", at: now - 90 }] }, now);
  assert.equal(getTracks(U, "m50").sidecar, "voice1.mka");
  apply(U, { tracks: [{ key: "m50", sidecar: null, audio: "Оригинал 3", at: now - 80 }] }, now);
  assert.equal(getTracks(U, "m50").sidecar, "voice1.mka");
  apply(U, { tracks: [{ key: "m50", sidecar: "", audio: "Оригинал 4", at: now - 70 }] }, now);
  assert.equal(getTracks(U, "m50").sidecar, "voice1.mka");

  // Standalone sidecar: "__none__" is a meaningful update and resets only m50
  const r = apply(U, { tracks: [{ key: "m50", sidecar: "__none__", at: now - 60 }] }, now);
  assert.deepEqual(r, { watch: 0, tracks: 1 });
  assert.equal(getTracks(U, "m50").sidecar, "__none__");
  assert.equal(getTracks(U, "m50").audio, "Оригинал 4");
  assert.equal(changesSince(U, 0, now).tracks.find(t => t.key === "m50").sidecar, "__none__");
  assert.equal(getTracks(U, "m51").sidecar, "other.mka");
  assert.equal(getTracks(U, "*").sidecar, "global.mka");

  // Stale file choice cannot overwrite newer __none__
  apply(U, { tracks: [{ key: "m50", sidecar: "stale.mka", at: now - 65 }] }, now);
  assert.equal(getTracks(U, "m50").sidecar, "__none__");

  // Newer file choice overwrites __none__
  apply(U, { tracks: [{ key: "m50", sidecar: "voice2.mka", at: now - 50 }] }, now);
  assert.equal(getTracks(U, "m50").sidecar, "voice2.mka");

  // Stale __none__ cannot overwrite newer file choice
  apply(U, { tracks: [{ key: "m50", sidecar: "__none__", at: now - 55 }] }, now);
  assert.equal(getTracks(U, "m50").sidecar, "voice2.mka");
});

test("A1: spu __smart__ round-trips unchanged between devices", () => {
  _reset();
  const { getTracks } = require("../src/services/sync");
  const now = 1_000 * DAY;
  const r = apply(U, { tracks: [{ key: "m60", spu: "__smart__", at: now - 10 }] }, now);
  assert.deepEqual(r, { watch: 0, tracks: 1 });
  assert.equal(getTracks(U, "m60").spu, "__smart__");
  const delta = changesSince(U, 0, now);
  assert.equal(delta.tracks[0].spu, "__smart__");
});

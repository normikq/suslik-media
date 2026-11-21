"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-tmdb-index-test-"));
process.env.ORDER_TICKER = "false";

const test = require("node:test");
const assert = require("node:assert/strict");
const index = require("../src/services/tmdb-index");
const eta = require("../src/services/order-eta");

test("tmdb-index: add/lookup/remove, одна раздача — один фильм", () => {
  index._reset();
  assert.equal(index.add("movie", 45958, 12345), true);
  assert.equal(index.add("movie", 45958, "12345"), false, "повтор — не новая запись");
  index.add("movie", 45958, 777);
  assert.deepEqual(index.lookup("movie", 45958).sort(), ["12345", "777"]);
  // ИИ поправил название: раздача 777 — другой фильм
  index.add("tv", 95396, 777);
  assert.deepEqual(index.lookup("movie", 45958), ["12345"]);
  assert.deepEqual(index.filmOf(777), { type: "tv", id: 95396 });
  assert.equal(index.add("series", 1, 1), false, "неизвестный тип");
  assert.equal(index.add("movie", 1, "abc"), false, "неверный ad_id");
  index.remove(12345);
  assert.deepEqual(index.lookup("movie", 45958), []);
});

test("tmdb-index: фоновый проход — не больше max раздач, удалённые убираются", async () => {
  index._reset();
  index.add("movie", 1, 999); // раздачи 999 больше нет
  const magnets = [];
  for (let i = 1; i <= 30; i++) magnets.push({ id: i, statusCode: 4, files: [{ path: `f${i}.mkv` }] });
  magnets.push({ id: 31, statusCode: 1, files: [] }); // ещё качается — не трогаем
  let asked = 0;
  const r = await index.backgroundPass({
    library: async () => magnets,
    details: async m => {
      asked++;
      return { found: true, type: "movie", tmdb_id: 1000 + m.id };
    }
  }, 5);
  assert.equal(r.pruned, 1);
  assert.equal(asked, 5);
  assert.equal(r.added, 5);
  assert.deepEqual(index.lookup("movie", 1), []);
  assert.deepEqual(index.lookup("movie", 1001), ["1"]);
  // второй проход берёт следующие, уже известные пропускает
  await index.backgroundPass({ library: async () => magnets, details: async m => ({ found: true, type: "movie", tmdb_id: 1000 + m.id }) }, 5);
  assert.deepEqual(index.lookup("movie", 1006), ["6"]);
});

test("hls: encode_speed и upload_bps из progress/done попадают в прогноз заказов", () => {
  eta._reset();
  const hls = require("../src/services/hls");
  const store = require("../src/services/hls-store");
  const r = hls.enqueue({ ad_id: "42", path: "Film.mkv", size: 1000, priority: 1 });
  const job = r.job;
  Object.assign(job, { state: "running", profile: "v1", leased_until: Math.floor(Date.now() / 1000) + 600 });
  store.putJob(job.job_id, job);
  // старый воркер без поля — умолчания
  hls.progress({ job_id: job.job_id, stage: "encode", progress: 0.1 });
  assert.equal(eta.encodeSpeed("v1"), eta.DEFAULT_ENCODE_SPEED);
  hls.progress({ job_id: job.job_id, stage: "encode", progress: 0.2, encode_speed: 4 });
  assert.equal(eta.encodeSpeed("v1"), 4, "первый замер — как есть");
  assert.equal(eta.encodeSpeed("v1-copy"), eta.DEFAULT_ENCODE_SPEED, "v1-copy отдельно");
});

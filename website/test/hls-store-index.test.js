"use strict";

// Индексы очереди hls-store: задание, у которого hls_id сменился на месте (startEncode: совпал отпечаток с другим
// ассетом), не остаётся под прежним id — иначе jobsForHls(старый) отдавал бы чужое задание (requestDelete удалил бы его)
const os = require("os");
const fs = require("fs");
const path = require("path");
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-hls-store-index-"));

const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/services/hls-store");

test("hls-store: смена hls_id на месте — задание только под новым id, после удаления индексы пусты", () => {
  store._reset();
  const A = "a".repeat(16), B = "b".repeat(16);
  store.putJob("j1", { job_id: "j1", ad_id: "1", path: "a.mkv", hls_id: A, state: "queued" });
  store.putJob("j2", { job_id: "j2", type: "audio", hls_id: A, keys: ["x0"], state: "queued" });
  const j = store.getJob("j1");
  j.hls_id = B; // как startEncode
  store.putJob("j1", j);
  assert.deepEqual(store.jobsForHls(A).map(x => x.job_id), ["j2"], "под старым id — только звук этого ассета");
  assert.equal(store.jobForHls(A), null);
  assert.deepEqual(store.jobsForHls(B).map(x => x.job_id), ["j1"]);
  assert.equal(store.jobForHls(B).job_id, "j1");
  assert.equal(store.jobForFile("1", "a.mkv").job_id, "j1");
  store.deleteJob("j1");
  store.deleteJob("j2");
  assert.equal(store._indexes.jobsByHls.size, 0);
  assert.equal(store._indexes.jobByHls.size, 0);
  assert.equal(store._indexes.jobByFile.size, 0);
});

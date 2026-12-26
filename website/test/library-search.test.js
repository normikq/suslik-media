"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-library-"));
const { fetchMagnetTrees, getMagnetFileList, treeCache } = require("../src/services/alldebrid");

test("AllDebrid: до трёх пакетов одновременно, все id запрошены по одному разу", async t => {
  const ids = Array.from({ length: 83 }, (_, i) => i + 1);
  let active = 0, peak = 0;
  const seen = [];
  t.mock.method(axios, "post", async (_, form) => {
    const batch = form.getAll("id[]").map(Number);
    assert.ok(batch.length <= 25);
    seen.push(...batch);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { status: 200, data: { data: { magnets: batch.map(id => ({ id, files: [] })) } } };
  });
  const result = await fetchMagnetTrees(ids);
  assert.equal(peak, 3);
  assert.deepEqual(seen, ids);
  assert.equal(result.size, ids.length);
});

test("AllDebrid: одновременные запросы объединяются, после ошибки можно повторить", async t => {
  let calls = 0;
  t.mock.method(axios, "post", async () => {
    if (++calls === 1) throw new Error("offline");
    return { status: 200, data: { data: { magnets: [{ id: 123, files: [] }] } } };
  });
  await assert.rejects(Promise.all([getMagnetFileList(123), getMagnetFileList(123)]), /offline/);
  assert.equal(calls, 1);
  assert.deepEqual(await getMagnetFileList(123), []);
  assert.equal(calls, 2);
});

test("AllDebrid: ответ без поля magnets не очищает кэш файлов", async t => {
  const { buildLibrary } = require("../src/services/library");
  treeCache.set(456, []);
  t.after(() => treeCache.delete(456));
  t.mock.method(axios, "post", async () => ({ status: 200, data: { data: {} } }));
  await buildLibrary();
  assert.ok(treeCache.has(456));
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-library-"));
process.env.KINOZAL_COOKIE = "pass=test";
process.env.KINOZAL_URL = "https://tracker.example.org";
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

test("Kinozal: отдельный запрос хеша, кэш и запасной путь через страницу", async t => {
  const hash = "0123456789abcdef".repeat(2) + "01234567";
  const { kinozal } = require("../search-ru").make({ normHash: h => h.toLowerCase() });
  const calls = [];
  t.mock.method(axios, "request", async ({ url }) => {
    const u = new URL(url);
    calls.push(u.pathname);
    if (u.pathname === "/get_srv_details.php" && u.searchParams.get("id") === "2") {
      return { status: 404, headers: {}, data: "" };
    }
    return { status: 200, headers: {}, data: "<li>Hash: " + hash + "</li>" };
  });
  for (const id of ["1", "1", "2"]) {
    assert.equal((await kinozal.resolve({ lazy: { id } })).infoHash, hash);
  }
  assert.deepEqual(calls, ["/get_srv_details.php", "/get_srv_details.php", "/details.php"]);
});

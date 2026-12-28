"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-playlist-test-"));

const { createApp } = require("../src/app");
const users = require("../src/services/users");
const { getMagnetFileList, treeCache } = require("../src/services/alldebrid");

test("playlist API validates the snapshot and serves complete M3U in requested order", async t => {
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/api/playlist`;
  const user = users.findOrCreateUser({ id: "playlist_user", username: "playlist" }, "allow");
  const pairing = users.createDevicePairing("Desktop Tester");
  users.authorizeDevicePairing(pairing.user_code, user.id);
  const token = users.pollDevicePairing(pairing.code).device_token;

  const first = { type: "file", path: "Season/Серия #1 + 100%.mkv", sourceLink: "https://alldebrid.com/f/one" };
  const second = { type: "file", path: "Season/Серия 🎞️ #2\uD800\n.mkv", sourceLink: "https://alldebrid.com/f/two" };
  const id = 1234;
  treeCache.set(id, [first, second]);
  t.after(() => treeCache.delete(id));
  t.mock.method(axios, "post", async (_url, data) => {
    if (data.get("id[]") === "1236") return { status: 503 };
    return { status: 200, data: { data: { magnets: [] } } };
  });
  const items = [{ index: 1, link: second.sourceLink }, { index: 0, link: first.sourceLink }];
  const body = { magnetId: id, title: "Сезон #1 + 100%\uD800", items };
  const post = (values = body, auth = true) => fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(auth && { "X-Device-Token": token }) },
    body: JSON.stringify(values)
  });

  assert.equal((await post(body, false)).status, 401);
  assert.equal((await post({ ...body, items: [] })).status, 400);
  assert.equal((await post({ ...body, items: Array(201).fill(items[0]) })).status, 400);
  assert.equal((await post({ ...body, items: [{ index: "0", link: first.sourceLink }] })).status, 400);
  assert.equal((await post({ ...body, magnetId: 1235 })).status, 404);
  assert.equal((await post({ ...body, magnetId: 1236 })).status, 502);
  assert.equal((await post({ ...body, items: [{ index: 0, link: second.sourceLink }] })).status, 409);

  const prepared = await post();
  assert.equal(prepared.status, 200);
  const { url, count } = await prepared.json();
  assert.equal(count, 2);
  assert.equal(decodeURIComponent(new URL(url).pathname.split("/").pop()), "Сезон #1 + 100%�.m3u");

  const playlist = await fetch(url);
  assert.equal(playlist.status, 200);
  assert.match(playlist.headers.get("content-type"), /audio\/x-mpegurl/);
  assert.match(playlist.headers.get("content-disposition"), /filename\*=UTF-8''/);
  const [header, secondTitle, secondUrl, firstTitle, firstUrl, end] = (await playlist.text()).split("\r\n");
  assert.deepEqual([header, secondTitle, firstTitle, end], ["#EXTM3U", "#EXTINF:-1,Серия 🎞️ #2�_", "#EXTINF:-1,Серия #1 + 100%", ""]);
  const names = [secondUrl, firstUrl].map(value => decodeURIComponent(new URL(value).pathname.split("/").pop()));
  assert.deepEqual(names, ["Серия 🎞️ #2�_.mkv", "Серия #1 + 100%.mkv"]);
  assert.deepEqual([secondUrl, firstUrl].map(value => new URL(value).searchParams.get("link")),
    [second.sourceLink, first.sourceLink]);

  const malformed = new URL(url);
  malformed.searchParams.set("sig", "invalid");
  assert.equal((await fetch(malformed)).status, 401);
  treeCache.set(id, [first, { type: "folder" }]);
  assert.equal((await fetch(url)).status, 409);

  const clock = t.mock.method(Date, "now", () => (Number(new URL(url).searchParams.get("exp")) + 1) * 1000);
  try {
    assert.equal((await fetch(url)).status, 401);
  } finally {
    clock.mock.restore();
  }
});

test("getMagnetFileList uses cached trees, coalesces requests and retries after a failure", async t => {
  const id = 4321;
  const cached = [{ type: "file" }];
  treeCache.set(id, cached);
  t.after(() => treeCache.delete(id));
  let release;
  const upstream = t.mock.method(axios, "post", () => new Promise(resolve => { release = resolve; }));
  assert.equal(await getMagnetFileList(id), cached);
  assert.equal(upstream.mock.callCount(), 0);

  const a = getMagnetFileList(id + 1);
  const b = getMagnetFileList(id + 1);
  assert.equal(upstream.mock.callCount(), 1);
  release({ status: 503 });
  await Promise.all([assert.rejects(a), assert.rejects(b)]);

  const retry = getMagnetFileList(id + 1);
  const concurrentRetry = getMagnetFileList(id + 1);
  assert.equal(upstream.mock.callCount(), 2);
  release({ status: 200, data: { data: { magnets: [{ id: id + 1, files: [] }] } } });
  const results = await Promise.all([retry, concurrentRetry]);
  assert.deepEqual(results[0], []);
  assert.equal(results[0], results[1]);
});

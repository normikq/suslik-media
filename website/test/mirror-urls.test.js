"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-mirror-test-"));

const { createApp } = require("../src/app");
const users = require("../src/services/users");
const { cleanFileName } = require("../src/utils/helpers");

test("mirror-urls signs one video and keeps the positions of invalid sidecars", async t => {
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/api/file/mirror-urls`;
  const video = { link: "https://alldebrid.com/f/video", name: "Season/video.mkv" };
  const post = (body, headers = {}) => fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  assert.equal((await post({ video })).status, 401);

  const user = users.findOrCreateUser({ id: "mirror_user", username: "mirror" }, "allow");
  const pairing = users.createDevicePairing("Desktop Tester");
  users.authorizeDevicePairing(pairing.user_code, user.id);
  const headers = { "X-Device-Token": users.pollDevicePairing(pairing.code).device_token };
  const invalid = { link: "https://example.com/f/file", name: "invalid.mka" };
  assert.equal((await post({ video: invalid }, headers)).status, 400);
  assert.equal((await post({ video, audio: {} }, headers)).status, 400);

  const response = await post({
    video,
    audio: [
      { link: "https://alldebrid.com/f/audio1", name: "Audio/first.mka" },
      invalid,
      { link: "https://alldebrid.com/f/audio2", name: "Audio/second.mka" }
    ],
    subtitles: [{ link: "https://alldebrid.com/f/sub", name: "subs\uD800.srt" }]
  }, headers);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const data = await response.json();
  assert.equal(new URL(data.url).pathname, "/api/file/proxy/video.mkv");
  assert.deepEqual(data.audio.map(url => url && new URL(url).pathname), [
    "/api/file/proxy/first.mka",
    null,
    "/api/file/proxy/second.mka"
  ]);
  assert.deepEqual(data.subtitles.map(url => decodeURIComponent(new URL(url).pathname)), ["/api/file/proxy/subs�.srt"]);

  const single = await (await post({ video }, headers)).json();
  assert.equal(new URL(single.url).pathname, "/api/file/proxy/video.mkv");
  assert.deepEqual(single.audio, []);
  assert.deepEqual(single.subtitles, []);

  assert.equal(cleanFileName("a".repeat(149) + "🎞"), "a".repeat(149) + "�");
  const getEndpoint = endpoint.replace(/s$/, "");
  const query = new URLSearchParams({ link: video.link, name: "Season/Серия #1 + %🎞\uD800.mkv" });
  const get = await fetch(`${getEndpoint}?${query}`, { headers });
  assert.equal(get.status, 200);
  assert.equal(decodeURIComponent(new URL((await get.json()).url).pathname), "/api/file/proxy/Серия #1 + %🎞�.mkv");
});

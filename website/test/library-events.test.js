"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const http = require("http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const dataDir = mkdtempSync(join(tmpdir(), "suslik-library-events-test-"));
process.env.DATA_DIR = dataDir;
// Keep the directory available to debounced writers until the test process exits.
process.once("exit", () => rmSync(dataDir, { recursive: true, force: true }));

const {
  libraryChanged,
  noteMagnetReady,
  getLibraryRevision,
  onLibraryChanged
} = require("../src/services/library");
const rooms = require("../src/services/rooms");
const users = require("../src/services/users");
const { issueActivityToken, revokeActivityToken } = require("../src/services/activity");
const { createApp } = require("../src/app");

function openSse(port, pathOrHeaders = "/api/library/events", headersArg = {}) {
  const path = typeof pathOrHeaders === "string" ? pathOrHeaders : "/api/library/events";
  const headers = typeof pathOrHeaders === "string" ? headersArg : pathOrHeaders;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers
    }, res => {
      const events = [];
      let buf = "";
      let waiters = [];
      let ended = false;
      const notify = () => {
        const current = waiters;
        waiters = [];
        for (const fn of current) fn();
      };
      res.setEncoding("utf8");
      res.on("data", chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.startsWith("data:")) {
            events.push(JSON.parse(line.slice(5).trim()));
            notify();
          }
        }
      });
      res.on("end", () => {
        ended = true;
        notify();
      });
      const waitForCount = (count, timeoutMs = 2000) => new Promise((resWait, rejWait) => {
        if (events.length >= count) return resWait();
        const timer = setTimeout(() => rejWait(new Error(`Timed out waiting for ${count} SSE events (got ${events.length})`)), timeoutMs);
        const check = () => {
          if (events.length >= count) {
            clearTimeout(timer);
            resWait();
          } else if (ended) {
            clearTimeout(timer);
            rejWait(new Error(`Stream ended before ${count} events (got ${events.length})`));
          } else {
            waiters.push(check);
          }
        };
        waiters.push(check);
      });
      const waitForEnd = (timeoutMs = 2000) => new Promise((resWait, rejWait) => {
        if (ended) return resWait();
        const timer = setTimeout(() => rejWait(new Error("Timed out waiting for SSE stream end")), timeoutMs);
        const check = () => {
          if (ended) {
            clearTimeout(timer);
            resWait();
          } else {
            waiters.push(check);
          }
        };
        waiters.push(check);
      });
      const waitForEvent = (pred, timeoutMs = 2000) => new Promise((resWait, rejWait) => {
        const found = events.find(pred);
        if (found) return resWait(found);
        const timer = setTimeout(() => rejWait(new Error(`Timed out waiting for matching SSE event (got ${events.map(e => e.event).join(",")})`)), timeoutMs);
        const check = () => {
          const match = events.find(pred);
          if (match) {
            clearTimeout(timer);
            resWait(match);
          } else if (ended) {
            clearTimeout(timer);
            rejWait(new Error(`Stream ended before matching SSE event (got ${events.map(e => e.event).join(",")})`));
          } else {
            waiters.push(check);
          }
        };
        waiters.push(check);
      });
      resolve({ req, res, events, waitForCount, waitForEvent, waitForEnd, close: () => req.destroy() });
    });
    req.on("error", reject);
    req.end();
  });
}

async function pollActivityRoom(port, path, headers) {
  const res = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path, headers }, resolve).on("error", reject);
  });
  let body = "";
  res.setEncoding("utf8");
  for await (const chunk of res) body += chunk;
  assert.equal(res.statusCode, 200);
  return JSON.parse(body);
}

describe("library change notifications", () => {
  it("notifies listeners with incremented revision on libraryChanged and noteMagnetReady", async () => {
    const seen = [];
    const unsubscribe = onLibraryChanged(rev => seen.push(rev));
    try {
      const startRev = getLibraryRevision();
      libraryChanged();
      const afterChanged = getLibraryRevision();
      assert.ok(afterChanged > startRev);

      await new Promise(resolve => setTimeout(resolve, 400));
      assert.deepEqual(seen, [afterChanged]);

      noteMagnetReady(987654321);
      const afterReady = getLibraryRevision();
      assert.ok(afterReady > afterChanged);

      await new Promise(resolve => setTimeout(resolve, 400));
      assert.deepEqual(seen, [afterChanged, afterReady]);
    } finally {
      unsubscribe();
    }
  });

  it("coalesces rapid libraryChanged calls into a single notification", async () => {
    const seen = [];
    const unsubscribe = onLibraryChanged(rev => seen.push(rev));
    try {
      libraryChanged();
      libraryChanged({ metadataOnly: true });
      libraryChanged();
      const finalRev = getLibraryRevision();

      await new Promise(resolve => setTimeout(resolve, 400));
      assert.deepEqual(seen, [finalRev]);
    } finally {
      unsubscribe();
    }
  });
});

describe("GET /api/library/events SSE endpoint", () => {
  it("rejects unauthenticated requests with 401 and streams init + library_changed for authenticated clients", async t => {
    const server = createApp().listen(0, "127.0.0.1");
    t.after(() => server.close());
    await new Promise(resolve => server.once("listening", resolve));
    const port = server.address().port;

    // 1. Без авторизации — 401
    const unauth = await fetch(`http://127.0.0.1:${port}/api/library/events`);
    assert.equal(unauth.status, 401);

    // 2. Авторизованный клиент получает init и library_changed
    const user = users.findOrCreateUser({ id: "lib_ev_user_1", username: "libtester" }, "allow");
    const pairing = users.createDevicePairing("Lib Tester");
    users.authorizeDevicePairing(pairing.user_code, user.id);
    const token = users.pollDevicePairing(pairing.code).device_token;

    const sse = await openSse(port, { "X-Device-Token": token });
    t.after(() => sse.close());

    assert.equal(sse.res.statusCode, 200);
    assert.match(String(sse.res.headers["content-type"]), /^text\/event-stream/);
    assert.equal(sse.res.headers["x-accel-buffering"], "no");

    await sse.waitForCount(1);
    assert.equal(sse.events[0].event, "init");
    assert.equal(sse.events[0].rev, getLibraryRevision());

    libraryChanged();
    const expectedRev = getLibraryRevision();
    await sse.waitForCount(2);
    assert.deepEqual(sse.events[1], { event: "library_changed", rev: expectedRev });

    // 3. При отзыве доступа поток закрывается при следующем событии без утечки данных
    user.role = "denied";
    t.after(() => { user.role = "allow"; });
    libraryChanged();
    await sse.waitForEnd();
    assert.equal(sse.events.length, 2);
  });
});

describe("Activity SSE and polling library revision sync", () => {
  it("sends library_rev in init, pushes library_changed, updates polling rev, and closes cleanly on denied", async t => {
    const server = createApp().listen(0, "127.0.0.1");
    t.after(() => server.close());
    await new Promise(resolve => server.once("listening", resolve));
    const port = server.address().port;

    const host = users.findOrCreateUser({ id: "act_lib_ev_1", username: "actlibhost" }, "allow");
    const poller = users.findOrCreateUser({ id: "act_lib_ev_poller", username: "actlibpoller" }, "allow");
    const room = rooms.getOrCreateChannelRoom("999000111222333444", host);
    const { token } = issueActivityToken(host.id);
    const { token: pollToken } = issueActivityToken(poller.id);
    t.after(() => {
      host.role = "allow";
      revokeActivityToken(token);
      revokeActivityToken(pollToken);
      rooms.leaveWatcherPolling(room.id, poller.id);
      rooms.closeRoom(room.id, host);
    });

    const authHeaders = { Authorization: `Bearer ${token}` };
    const pollHeaders = { Authorization: `Bearer ${pollToken}` };
    const sse = await openSse(port, `/api/activity/rooms/${room.id}/events?invite=1`, authHeaders);
    t.after(() => sse.close());

    assert.equal(sse.res.statusCode, 200);
    assert.match(String(sse.res.headers["content-type"]), /^text\/event-stream/);
    assert.equal(sse.res.headers["x-accel-buffering"], "no");

    await sse.waitForCount(1);
    const initEvent = sse.events[0];
    assert.equal(initEvent.event, "init");
    assert.equal(initEvent.library_rev, getLibraryRevision());

    // Polling endpoint returns matching library_rev (use a separate user so SSE watcher state is isolated)
    const pollPath = `/api/activity/rooms/${room.id}?invite=1`;
    const poll1Json = await pollActivityRoom(port, pollPath, pollHeaders);
    assert.equal(poll1Json.library_rev, initEvent.library_rev);

    // libraryChanged delivers event to Activity SSE and increments polling library_rev
    libraryChanged();
    const expectedRev = getLibraryRevision();
    assert.ok(expectedRev > initEvent.library_rev);

    const libEvent = await sse.waitForEvent(e => e.event === "library_changed");
    assert.deepEqual(libEvent, { event: "library_changed", rev: expectedRev });

    const poll2Json = await pollActivityRoom(port, pollPath, pollHeaders);
    assert.equal(poll2Json.library_rev, expectedRev);

    // Revoking access closes the stream on the next libraryChanged without sending data or leaking watcher
    const countBeforeDeny = sse.events.length;
    host.role = "denied";
    libraryChanged();
    await sse.waitForEnd();
    assert.equal(sse.events.length, countBeforeDeny);

    // Wait briefly so close/cleanup handlers finish running on the server
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(room.watchers.has(host.id), false);
    // Subsequent libraryChanged must not throw or deliver anything to the closed stream
    libraryChanged();
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(sse.events.length, countBeforeDeny);
  });

  it("cleans up watcher, room listener, and library subscription when client closes Activity SSE", async t => {
    const origAddListener = rooms.addListener;
    let roomUnsubCalled = 0;
    t.mock.method(rooms, "addListener", (roomId, fn) => {
      const unsub = origAddListener(roomId, fn);
      return () => { roomUnsubCalled++; unsub(); };
    });

    const server = createApp().listen(0, "127.0.0.1");
    t.after(() => server.close());
    await new Promise(resolve => server.once("listening", resolve));
    const port = server.address().port;

    const host = users.findOrCreateUser({ id: "act_lib_ev_2", username: "actlibclose" }, "allow");
    const room = rooms.getOrCreateChannelRoom("999000111222333555", host);
    const { token } = issueActivityToken(host.id);
    t.after(() => {
      revokeActivityToken(token);
      rooms.closeRoom(room.id, host);
    });

    const sse = await openSse(port, `/api/activity/rooms/${room.id}/events?invite=1`, {
      Authorization: `Bearer ${token}`
    });
    await sse.waitForCount(1);
    assert.equal(room.watchers.has(host.id), true);

    sse.close();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(room.watchers.has(host.id), false);
    assert.equal(roomUnsubCalled, 1);
  });
});

describe("room variant_change edge cases", () => {
  it("appends a new variant even when room.file.variants was omitted and deduplicates repeats", () => {
    const host = { id: "u1", name: "Host", avatar: "" };
    const room = rooms.createRoom(host, { key: "100|movie.mkv", name: "Movie" }, "all", "dev-1");
    rooms.joinRoom(room.id, host, "dev-1");
    try {
      const payload = {
        type: "variant_change",
        client_id: "dev-1",
        variant_key: "200|movie_1080p.mkv",
        variant: { key: "200|movie_1080p.mkv", label: "1080p", quality: "1080p", bitrate: 8.5, score: 80 }
      };
      const res1 = rooms.handleRoomAction(room.id, host, payload);
      assert.equal(res1.ok, true);
      assert.equal(res1.room.file.variants.length, 1);
      assert.equal(res1.room.file.variants[0].key, "200|movie_1080p.mkv");

      const res2 = rooms.handleRoomAction(room.id, host, payload);
      assert.equal(res2.ok, true);
      assert.equal(res2.room.file.variants.length, 1);

      const bad = rooms.handleRoomAction(room.id, host, {
        type: "variant_change",
        client_id: "dev-1",
        variant_key: "invalid-without-pipe",
        variant: { key: "invalid-without-pipe", label: "bad" }
      });
      assert.equal(bad.ok, false);
    } finally {
      rooms.leaveRoom(room.id, "dev-1", true);
    }
  });

  it("appends variant metadata when variant_key matches room.file.key and deduplicates repeats", () => {
    const host = { id: "u1", name: "Host", avatar: "" };
    const room = rooms.createRoom(host, { key: "100|movie.mkv", name: "Movie" }, "all", "dev-1");
    rooms.joinRoom(room.id, host, "dev-1");
    try {
      const payload = {
        type: "variant_change",
        client_id: "dev-1",
        variant_key: "100|movie.mkv",
        variant: { key: "100|movie.mkv", label: "4K", quality: "2160p", bitrate: 24, score: 120 }
      };
      const first = rooms.handleRoomAction(room.id, host, payload);
      assert.equal(first.ok, true);
      assert.equal(first.room.file.variants.length, 1);
      assert.equal(first.room.file.variants[0].key, "100|movie.mkv");

      const second = rooms.handleRoomAction(room.id, host, payload);
      assert.equal(second.ok, true);
      assert.equal(second.room.file.variants.length, 1);
    } finally {
      rooms.leaveRoom(room.id, "dev-1", true);
    }
  });
});

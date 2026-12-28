"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const axios = require("axios");
const express = require("express");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-downloads-"));
process.env.PASSWORD_AUTH_ENABLED = "true";
process.env.SITE_PASSWORD = "downloads-test";
process.env.ALLDEBRID_API_KEY = "downloads-test";
const { cleanupFinishedDownloads, recordOwner, reserveDownloadSlot } = require("../src/services/downloads");
const routes = require("../src/routes/magnets");
const searchRoutes = require("../src/routes/search");
const search = require("../search");

test("Завершение общей раздачи освобождает слот у каждого пользователя", () => {
  const res = {
    status(code) { assert.equal(code, 429); return this; },
    json() {}
  };
  const users = ["u_1001", "u_1002"].map(id => ({
    user: { id },
    ip: "127.0.0.1"
  }));
  const downloadId = 301;

  for (const req of users) {
    reserveDownloadSlot(req, res).attach(downloadId, false);
    const pending = reserveDownloadSlot(req, res);
    assert.ok(pending);
    assert.equal(reserveDownloadSlot(req, res), null);
    pending.release();
  }

  cleanupFinishedDownloads(new Map([[String(downloadId), 4]]));

  for (const req of users) {
    const first = reserveDownloadSlot(req, res);
    const second = reserveDownloadSlot(req, res);
    assert.ok(first);
    assert.ok(second);
    first.release();
    second.release();
  }
});

test("Личная очередь: реальные счётчики, повтор по тому же ID и проверка владельца", async t => {
  const owner = "a".repeat(32);
  const other = "b".repeat(32);
  recordOwner(102, owner, "127.0.0.1");
  recordOwner(201, other, "127.0.0.1");
  const stopped = { id: 101, filename: "noname", statusCode: 15, size: 1000, downloaded: 180 };
  const magnets = [{ id: 102, statusCode: 4 }, { id: 201, statusCode: 1, downloadSpeed: 123 }];
  const actions = [];
  t.mock.method(search, "getResult", id => id === "example" && { title: "Example Film 2026", magnet: "magnet:?xt=urn:btih:example" });
  t.mock.method(axios, "post", async (url, form) => {
    if (url.endsWith("/magnet/status")) return { status: 200, data: { data: { magnets: structuredClone(magnets) } } };
    if (url.endsWith("/magnet/upload")) {
      magnets.unshift(stopped);
      return { status: 200, data: { data: { magnets: [{ id: 101, name: stopped.filename, ready: false }] } } };
    }
    const id = Number(form.get("id"));
    actions.push([url.split("/").at(-1), id]);
    if (url.endsWith("/magnet/restart") && id === 101) {
      stopped.statusCode = 1;
      stopped.downloadSpeed = 40;
      stopped.seeders = 5;
    } else if (url.endsWith("/magnet/delete") && id === 101) {
      magnets.shift();
    } else {
      assert.fail(`Unexpected upstream operation ${url}`);
    }
    return { status: 200, data: { status: "success" } };
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.get("cookie")) req.session = { authenticated: true };
    next();
  });
  app.use(searchRoutes, routes);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const request = (url, dev, method = "GET", json) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method, headers: dev ? { cookie: `sdev=${dev}`, "content-type": "application/json" } : {},
    body: JSON.stringify(json)
  });

  assert.equal((await request("/api/downloads")).status, 401);
  assert.deepEqual((await (await request("/api/downloads", owner)).json()).downloads, []);
  const added = await request("/api/search/add", owner, "POST", { id: "example" });
  assert.equal(added.status, 200);
  assert.equal((await added.json()).id, 101);
  const initial = await request("/api/downloads", owner);
  assert.equal(initial.headers.get("cache-control"), "private, no-store");
  assert.deepEqual((await initial.json()).downloads.map(d => [d.id, d.name, d.submittedName, d.statusCode, d.downloaded, d.downloadSpeed]),
    [[101, "noname", "Example Film 2026", 15, 180, null]]);
  assert.equal((await request("/api/downloads/101/retry", other, "POST")).status, 403);
  assert.equal((await request("/api/downloads/102/cancel", owner, "POST")).status, 409);
  assert.equal((await request("/api/downloads/101/retry", owner, "POST")).status, 200);
  const { downloads } = await (await request("/api/downloads", owner)).json();
  assert.deepEqual(downloads.map(d => [d.id, d.statusCode, d.downloaded, d.downloadSpeed, d.seeders]), [[101, 1, 180, 40, 5]]);
  assert.equal((await request("/api/downloads/101/retry", owner, "POST")).status, 409);
  assert.deepEqual(actions, [["restart", 101]]);
  assert.equal((await request("/api/downloads/101/cancel", owner, "POST")).status, 200);
  assert.deepEqual((await (await request("/api/downloads", owner)).json()).downloads, []);
  assert.deepEqual(actions, [["restart", 101], ["delete", 101]]);
});

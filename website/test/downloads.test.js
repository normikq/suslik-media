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
const libraryRoutes = require("../src/routes/library");
const routes = require("../src/routes/magnets");
const { withRemovable } = require("../src/services/favorites");
const searchRoutes = require("../src/routes/search");
const search = require("../search");

test("Чужая уже качающаяся раздача не занимает слот второго пользователя и не ограничивает его загрузки", () => {
  const res = {
    status(code) { assert.equal(code, 429); return this; },
    json() {}
  };
  const [ownerReq, otherReq] = ["u_1001", "u_1002"].map(id => ({
    user: { id },
    ip: "127.0.0.1"
  }));
  const downloadId = 301;

  // Первый пользователь начал загрузку — у него занят 1 из 2 слотов.
  reserveDownloadSlot(ownerReq, res).attach(downloadId, false);
  const ownerSecond = reserveDownloadSlot(ownerReq, res);
  assert.ok(ownerSecond);
  assert.equal(reserveDownloadSlot(ownerReq, res), null);
  ownerSecond.release();

  // Второй пользователь добавил ту же раздачу — его слот не занят, он всё ещё может начать две свои загрузки.
  reserveDownloadSlot(otherReq, res).attach(downloadId, false);
  const otherFirst = reserveDownloadSlot(otherReq, res);
  const otherSecond = reserveDownloadSlot(otherReq, res);
  assert.ok(otherFirst);
  assert.ok(otherSecond);
  assert.equal(reserveDownloadSlot(otherReq, res), null);
  otherFirst.release();
  otherSecond.release();

  // После завершения раздачи слот первого пользователя освобождается.
  cleanupFinishedDownloads(new Map([[String(downloadId), 4]]));

  for (const req of [ownerReq, otherReq]) {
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

test("Завершение загрузки сбрасывает кеш медиатеки и сразу показывает фильм в /api/library", async t => {
  const owner = "c".repeat(32);
  recordOwner(401, owner, "127.0.0.1");
  recordOwner(402, owner, "127.0.0.1");
  const magnets = [
    { id: 401, filename: "Film.One.2026.1080p.mkv", statusCode: 1, size: 1000, downloaded: 500 },
    { id: 402, filename: "Film.Two.2026.1080p.mkv", statusCode: 1, size: 2000, downloaded: 1000 }
  ];
  t.mock.method(axios, "post", async (url, form) => {
    if (url.endsWith("/magnet/status")) {
      const id = form?.get?.("id");
      if (id) {
        const hit = magnets.find(m => String(m.id) === String(id));
        return { status: 200, data: { data: { magnets: hit ? [structuredClone(hit)] : [] } } };
      }
      return { status: 200, data: { data: { magnets: structuredClone(magnets) } } };
    }
    if (url.endsWith("/magnet/files")) {
      const ids = form?.getAll?.("id[]") || [];
      return {
        status: 200,
        data: {
          data: {
            magnets: ids.map(id => {
              const hit = magnets.find(m => String(m.id) === String(id));
              return {
                id: Number(id),
                files: hit && hit.statusCode === 4 ? [{ n: hit.filename, s: hit.size, l: `https://example.com/${id}` }] : []
              };
            })
          }
        }
      };
    }
    assert.fail(`Unexpected upstream operation ${url}`);
  });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.get("cookie")) req.session = { authenticated: true };
    next();
  });
  app.use(libraryRoutes, routes);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const request = url => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    headers: { cookie: `sdev=${owner}` }
  });

  // Прогреваем кеш /api/library, пока обе раздачи ещё качаются
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const libBefore = await (await request("/api/library")).json();
  assert.equal(libBefore.magnets.find(m => m.id === 401).statusCode, 1);
  assert.equal(libBefore.magnets.find(m => m.id === 402).statusCode, 1);

  // 401 завершилась (спустя 5 с, когда /api/downloads опрашивает AllDebrid, но /api/library ещё в кеше 20 с)
  now += 5000;
  magnets[0].statusCode = 4;
  magnets[0].downloaded = 1000;
  const dl1 = await (await request("/api/downloads")).json();
  assert.deepEqual(dl1.downloads.map(d => d.id), [402]);

  const libAfter401 = await (await request("/api/library")).json();
  const ready401 = libAfter401.magnets.find(m => m.id === 401);
  assert.equal(ready401.statusCode, 4);
  assert.equal(ready401.files.length, 1);

  // 402 завершилась: опрос /api/magnets/402 тоже сбрасывает кеш библиотеки (даже внутри LIBRARY_CACHE_MS)
  now += 1000;
  magnets[1].statusCode = 4;
  magnets[1].downloaded = 2000;
  const status402 = await (await request("/api/magnets/402")).json();
  assert.equal(status402.ready, true);

  const libAfter402 = await (await request("/api/library")).json();
  const ready402 = libAfter402.magnets.find(m => m.id === 402);
  assert.equal(ready402.statusCode, 4);
  assert.equal(ready402.files.length, 1);
});

test("Участник может выйти из общей загрузки, а отмена владельцем передаёт её оставшимся участникам", async t => {
  const userA = "d".repeat(32);
  const userB = "e".repeat(32);
  const userC = "9".repeat(32);
  const magnets = [];
  const deleted = [];
  t.mock.method(axios, "post", async (url, form) => {
    if (url.endsWith("/magnet/upload")) {
      if (!magnets.length) {
        magnets.push({ id: 505, filename: "Shared.Movie.2026.mkv", statusCode: 1, size: 1000, downloaded: 200 });
      }
      return { status: 200, data: { data: { magnets: [{ id: 505, name: "Shared.Movie.2026.mkv", ready: false }] } } };
    }
    if (url.endsWith("/magnet/status")) {
      return { status: 200, data: { data: { magnets: structuredClone(magnets) } } };
    }
    if (url.endsWith("/magnet/delete")) {
      deleted.push(Number(form.get("id")));
      magnets.pop();
      return { status: 200, data: { status: "success" } };
    }
    assert.fail(`Unexpected upstream operation ${url}`);
  });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.get("cookie")) req.session = { authenticated: true };
    next();
  });
  app.use(routes);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const request = (url, dev, method = "GET", json) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method,
    headers: { cookie: `sdev=${dev}`, "content-type": "application/json" },
    body: json ? JSON.stringify(json) : undefined
  });

  const magnet = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Shared+Movie";
  assert.equal((await request("/api/magnets", userA, "POST", { magnet })).status, 200);
  assert.equal((await request("/api/magnets", userB, "POST", { magnet })).status, 200);

  const dlA = await (await request("/api/downloads", userA)).json();
  const dlB = await (await request("/api/downloads", userB)).json();
  assert.deepEqual(dlA.downloads.map(d => [d.id, d.canManage]), [[505, true]]);
  assert.deepEqual(dlB.downloads.map(d => [d.id, d.canManage]), [[505, false]]);
  assert.equal((await request("/api/downloads/505/retry", userB, "POST")).status, 403);
  assert.equal((await request("/api/downloads/505/cancel", "a".repeat(32), "POST")).status, 403);
  assert.equal((await request("/api/downloads/505/cancel", userB, "POST")).status, 200);
  assert.deepEqual((await (await request("/api/downloads", userB)).json()).downloads, []);
  assert.deepEqual((await (await request("/api/downloads", userA)).json()).downloads.map(d => d.id), [505]);

  const readyLibrary = { magnets: [{ ...magnets[0], name: "Shared Movie 2026", statusCode: 4, files: [] }] };
  const personalLibrary = dev => withRemovable(readyLibrary, { headers: { cookie: "sdev=" + dev } });
  assert.equal(personalLibrary(userA).magnets[0].mine, true);
  assert.equal(personalLibrary(userB).magnets[0].mine, false);

  assert.equal((await request("/api/magnets", userB, "POST", { magnet })).status, 200);
  assert.equal((await request("/api/magnets", userC, "POST", { magnet })).status, 200);
  assert.equal((await request("/api/downloads/505/cancel", userA, "POST")).status, 200);
  assert.equal((await request("/api/downloads/505/cancel", userA, "POST")).status, 403);
  assert.deepEqual((await (await request("/api/downloads", userA)).json()).downloads, []);
  const afterTransfer = await (await request("/api/downloads", userB)).json();
  assert.deepEqual(afterTransfer.downloads.map(d => [d.id, d.canManage, d.downloaded, d.submittedName]),
    [[505, true, 200, "Shared Movie"]]);
  assert.deepEqual((await (await request("/api/downloads", userC)).json()).downloads.map(d => d.canManage), [false]);

  assert.equal((await request("/api/magnets/505/cancel", userB, "POST")).status, 200);
  assert.equal((await request("/api/magnets/505/cancel", userB, "POST")).status, 403);
  assert.deepEqual((await (await request("/api/downloads", userB)).json()).downloads, []);
  const afterLegacyTransfer = await (await request("/api/downloads", userC)).json();
  assert.deepEqual(afterLegacyTransfer.downloads.map(d => [d.id, d.canManage, d.downloaded]), [[505, true, 200]]);
  assert.deepEqual(deleted, []);

  assert.equal((await request("/api/downloads/505/cancel", userC, "POST")).status, 200);
  assert.deepEqual(deleted, [505]);
});

test("Чужую загрузку можно отменить через /api/magnets при наличии прав на удаление", async t => {
  const config = require("../src/config");
  const { findOrCreateUser } = require("../src/services/users");
  const { setOnShelf } = require("../src/services/shelf");
  const admin = findOrCreateUser({ id: 506, username: "Library admin" }, "admin");
  const member = findOrCreateUser({ id: 507, username: "Library member" });
  const lock = config.OWNER_LOCK;
  config.OWNER_LOCK = true;
  t.after(() => { config.OWNER_LOCK = lock; });
  const ids = [506, 507, 508];
  for (const id of ids) recordOwner(id, "u_508", "127.0.0.1");
  setOnShelf(admin.id, 507, true);
  const deleted = [];
  t.mock.method(axios, "post", async (url, form) => {
    if (url.endsWith("/magnet/status")) {
      return { status: 200, data: { data: { magnets: ids.map(id => ({ id, statusCode: 1 })) } } };
    }
    assert.ok(url.endsWith("/magnet/delete"), url);
    deleted.push(Number(form.get("id")));
    return { status: 200, data: { status: "success" } };
  });
  const app = express();
  app.use((req, res, next) => {
    req.session = { authenticated: true, uid: req.get("X-Test-User") };
    next();
  });
  app.use(routes);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const cancel = (id, user) => fetch(`http://127.0.0.1:${server.address().port}/api/magnets/${id}/cancel`, {
    method: "POST", headers: { "X-Test-User": user.id }
  });

  assert.equal((await cancel(506, member)).status, 403);
  assert.equal((await cancel(506, admin)).status, 200);
  assert.equal((await cancel(507, admin)).status, 200);
  config.OWNER_LOCK = false;
  assert.equal((await cancel(508, member)).status, 200);
  assert.deepEqual(deleted, ids);
});

test("Участник не теряет фильм с полки при завершении загрузки во время отмены", async t => {
  const owner = "7".repeat(32);
  const participant = "8".repeat(32);
  const ready = { id: 602, statusCode: 1 };
  const busy = { id: 603, statusCode: 1 };
  const magnets = [ready, busy];
  const { setOnShelf, shelfOf } = require("../src/services/shelf");
  for (const { id } of magnets) {
    recordOwner(id, owner, "127.0.0.1");
    setOnShelf(participant, id, true);
  }
  const statusRequested = Promise.withResolvers();
  const releaseStatus = Promise.withResolvers();
  let pauseNextStatus = false;
  t.mock.method(axios, "post", async url => {
    assert.ok(url.endsWith("/magnet/status"), url);
    if (pauseNextStatus) {
      pauseNextStatus = false;
      statusRequested.resolve();
      await releaseStatus.promise;
    }
    return { status: 200, data: { data: { magnets: structuredClone(magnets) } } };
  });
  const app = express();
  app.use((req, res, next) => {
    req.session = { authenticated: true };
    next();
  });
  app.use(routes);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const request = (route, dev, method = "GET") => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method, headers: { cookie: `sdev=${dev}` }
  });
  const { downloads } = await (await request("/api/downloads", participant)).json();
  assert.deepEqual(downloads.map(item => [item.id, item.canManage]), [[busy.id, false], [ready.id, false]]);
  const cancel = (id, dev) => request(`/api/downloads/${id}/cancel`, dev, "POST");
  ready.statusCode = 4;
  const readyResponse = await cancel(ready.id, participant);

  pauseNextStatus = true;
  const ownerCancel = cancel(busy.id, owner);
  let busyResponse;
  try {
    await Promise.race([statusRequested.promise, ownerCancel]);
    busyResponse = await cancel(busy.id, participant);
  } finally {
    busy.statusCode = 4;
    releaseStatus.resolve();
  }
  assert.equal((await ownerCancel).status, 409);
  assert.equal(readyResponse.status, 409);
  assert.equal(busyResponse.status, 409);
  assert.deepEqual(shelfOf({ headers: { cookie: `sdev=${participant}` } }), new Set(["602", "603"]));
});

test("POST /api/downloads/:id/cancel с ответом 409 при завершившейся раздаче тоже сбрасывает кеш /api/library", async t => {
  const owner = "f".repeat(32);
  recordOwner(601, owner, "127.0.0.1");
  const magnets = [
    { id: 601, filename: "Action.Movie.2026.1080p.mkv", statusCode: 1, size: 1000, downloaded: 900 }
  ];
  t.mock.method(axios, "post", async (url, form) => {
    if (url.endsWith("/magnet/status")) {
      return { status: 200, data: { data: { magnets: structuredClone(magnets) } } };
    }
    if (url.endsWith("/magnet/files")) {
      const ids = form?.getAll?.("id[]") || [];
      return {
        status: 200,
        data: {
          data: {
            magnets: ids.map(id => ({
              id: Number(id),
              files: [{ n: "Action.Movie.2026.1080p.mkv", s: 1000, l: "https://example.com/601" }]
            }))
          }
        }
      };
    }
    assert.fail(`Unexpected upstream operation ${url}`);
  });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.get("cookie")) req.session = { authenticated: true };
    next();
  });
  app.use(libraryRoutes, routes);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const request = (url, method = "GET") => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method,
    headers: { cookie: `sdev=${owner}` }
  });

  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const libBefore = await (await request("/api/library")).json();
  assert.equal(libBefore.magnets.find(m => m.id === 601).statusCode, 1);

  now += 1000;
  magnets[0].statusCode = 4;
  magnets[0].downloaded = 1000;
  assert.equal((await request("/api/downloads/601/cancel", "POST")).status, 409);

  // В пределах STATUS_CACHE_MS и LIBRARY_CACHE_MS: /api/library уже должен пересобраться
  now += 500;
  const libAfter = await (await request("/api/library")).json();
  const ready601 = libAfter.magnets.find(m => m.id === 601);
  assert.equal(ready601.statusCode, 4);
  assert.equal(ready601.files.length, 1);
});

test("повторные статусы готовой раздачи не запускают вторую загрузку её дерева файлов", async t => {
  const { getLibrary, getMagnetStatuses, libraryChanged, noteMagnetReady } = require("../src/services/library");
  const magnet = { id: 700, filename: "Film.2026.mkv", statusCode: 1 };
  let fileRequests = 0;
  let finishFiles;
  const heldFiles = new Promise(resolve => { finishFiles = resolve; });
  let filesRequested;
  const requested = new Promise(resolve => { filesRequested = resolve; });
  t.mock.method(axios, "post", async url => {
    const reply = magnets => ({ status: 200, data: { data: { magnets } } });
    if (url.endsWith("/magnet/status")) return reply([{ ...magnet }]);
    assert.ok(url.endsWith("/magnet/files"));
    if (magnet.statusCode !== 4) return reply([{ id: magnet.id, files: [] }]);
    fileRequests++;
    filesRequested();
    await heldFiles;
    return reply([{ id: magnet.id, files: [{ n: magnet.filename, s: 1000, l: "https://example.com/700" }] }]);
  });

  libraryChanged();
  assert.equal((await getLibrary()).data.magnets[0].statusCode, 1);
  magnet.statusCode = 4;
  await getMagnetStatuses(true);
  const first = getLibrary();
  await requested;
  let second;
  try {
    await getMagnetStatuses();
    await getMagnetStatuses(true);
    noteMagnetReady(magnet.id);
    second = getLibrary();
    await new Promise(setImmediate);
    assert.equal(fileRequests, 1);
  } finally {
    finishFiles();
  }
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.data, b.data);
  assert.equal(b.data.magnets[0].statusCode, 4);
  assert.equal(b.data.magnets[0].files.length, 1);
});

test("после сетевого сбоя фоновая загрузка не блокирует обновление готовой раздачи", async t => {
  const { getLibrary, getMagnetStatuses, libraryChanged } = require("../src/services/library");
  const config = require("../src/config");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const magnet = { id: 701, filename: "Film.2026.mkv", statusCode: 1 };
  let fail = true;
  t.mock.method(axios, "post", async url => {
    const reply = magnets => ({ status: 200, data: { data: { magnets } } });
    if (url.endsWith("/magnet/status")) return reply([{ ...magnet }]);
    assert.ok(url.endsWith("/magnet/files"));
    if (magnet.statusCode !== 4) return reply([{ id: magnet.id, files: [] }]);
    if (fail) throw new Error("test: upstream connection timed out");
    return reply([{ id: magnet.id, files: [{ n: magnet.filename, s: 1000, l: "https://example.com/701" }] }]);
  });

  libraryChanged();
  assert.equal((await getLibrary()).data.magnets[0].statusCode, 1);
  now += config.LIBRARY_CACHE_MS + 1;
  magnet.statusCode = 4;
  assert.equal((await getLibrary()).data.magnets[0].statusCode, 1);
  await new Promise(setImmediate);

  fail = false;
  await getMagnetStatuses();
  const recovered = await getLibrary();
  assert.equal(recovered.stale, false);
  assert.equal(recovered.data.magnets[0].statusCode, 4);
  assert.equal(recovered.data.magnets[0].files.length, 1);
});

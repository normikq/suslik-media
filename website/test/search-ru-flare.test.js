"use strict";

const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const util = require("util");
const assert = require("node:assert/strict");
const { test, before, after } = require("node:test");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-search-flare-"));
process.env.TRACKER_MIN_GAP_MS = "0";
process.env.SEARCH_TIMEOUT_MS = "3000";
process.env.TRACKER_PROXY_TIMEOUT_MS = "300";
delete process.env.KINOZAL_COOKIE;
delete process.env.KINOZAL_USER;
delete process.env.KINOZAL_PASS;
for (const k of Object.keys(process.env)) {
  if (k.startsWith("NNMCLUB_")) delete process.env[k];
}
delete process.env.TORAPI_URL;
delete process.env.SEARCH_PROVIDERS;
process.env.SEARCH_PROVIDERS = "rutracker";

const logs = [];
const allLogs = [];
const origLog = console.log;
const origWarn = console.warn;
const origError = console.error;
function capture(...args) {
  const line = util.format(...args);
  logs.push(line);
  allLogs.push(line);
}
console.log = capture;
console.warn = capture;
console.error = capture;

const SECRET_SESSION = "0-SECRETSESSION123";
const SECRET_PASS = "SECRETPASS99";
const FLARE_UA = "Mozilla/5.0 (X11; Linux x86_64) FakeFlare/1.0";

const FX = path.join(__dirname, "fixtures", "trackers");
const searchHtml = fs.readFileSync(path.join(FX, "rutracker-search.html"), "utf8");
const topicHtml = fs.readFileSync(path.join(FX, "rutracker-topic.html"), "utf8");
const captchaHtml = fs.readFileSync(path.join(FX, "rutracker-login-captcha.html"), "utf8");

function cp1251(str) {
  const buf = Buffer.alloc(str.length);
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) buf[i] = c;
    else if (c >= 0x410 && c <= 0x44f) buf[i] = c - 0x410 + 0xc0;
    else if (c === 0x401) buf[i] = 0xa8;
    else if (c === 0x451) buf[i] = 0xb8;
    else buf[i] = 0x3f;
  }
  return buf;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(server.address().port);
    });
  });
}

let ru;
let search;
let rt;

let fakeNow = Date.parse("2026-11-22T12:00:00Z");
function useClock() {
  ru._setClock({ now: () => fakeNow });
}

const tracker = { validToken: null, hits: [], challenges: 0, topicHits: 0 };
const socks = { conns: 0, hosts: [] };
const flare = {
  mode: "ok",
  calls: [],
  inFlight: 0,
  maxInFlight: 0,
  solves: 0,
  creates: 0,
  destroys: [],
  posts: 0,
  expiresSec: null,
  lastGetSession: null,
  torapi: 0
};

function resetAll() {
  ru._reset();
  try {
    fs.unlinkSync(ru._stateFile());
  } catch {}
  search._resetForTests();
  useClock();
  tracker.validToken = null;
  tracker.hits = [];
  tracker.challenges = 0;
  tracker.topicHits = 0;
  socks.conns = 0;
  socks.hosts = [];
  flare.mode = "ok";
  flare.calls = [];
  flare.inFlight = 0;
  flare.maxInFlight = 0;
  flare.solves = 0;
  flare.creates = 0;
  flare.destroys = [];
  flare.posts = 0;
  flare.expiresSec = null;
  flare.lastGetSession = null;
  flare.torapi = 0;
}

const trackerServer = http.createServer((req, res) => {
  const url = req.url || "/";
  const cookie = req.headers.cookie || "";
  const ua = req.headers["user-agent"] || "";
  tracker.hits.push({ url, cookie, ua });
  const ok =
    tracker.validToken !== null &&
    cookie.includes(`cf_clearance=${tracker.validToken}`) &&
    ua === FLARE_UA;
  if (!ok) {
    tracker.challenges++;
    res.writeHead(403, { "Content-Type": "text/html" });
    res.end(
      "<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={}</script></body></html>"
    );
    return;
  }
  if (url.startsWith("/forum/viewtopic.php")) {
    tracker.topicHits++;
    res.writeHead(200, { "Content-Type": "text/html; charset=windows-1251" });
    res.end(cp1251(topicHtml));
    return;
  }
  if (url.startsWith("/forum/tracker.php")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=windows-1251" });
    res.end(cp1251(searchHtml));
    return;
  }
  res.writeHead(404);
  res.end();
});

const socksSockets = new Set();
const socksServer = net.createServer(client => {
  socksSockets.add(client);
  client.on("close", () => socksSockets.delete(client));
  let buf = Buffer.alloc(0);
  let state = 0;
  let upstream = null;

  const destroyBoth = () => {
    if (upstream && !upstream.destroyed) upstream.destroy();
    if (!client.destroyed) client.destroy();
  };
  client.on("error", destroyBoth);

  function onData(chunk) {
    if (state === 2) return;
    buf = Buffer.concat([buf, chunk]);
    if (state === 0) {
      if (buf.length < 2) return;
      const nmethods = buf[1];
      if (buf.length < 2 + nmethods) return;
      buf = buf.slice(2 + nmethods);
      state = 1;
      client.write(Buffer.from([0x05, 0x00]));
    }
    if (state === 1) {
      if (buf.length < 4) return;
      const atyp = buf[3];
      let hostname;
      let port;
      let headerLen;
      if (atyp === 0x03) {
        if (buf.length < 5) return;
        const len = buf[4];
        if (buf.length < 5 + len + 2) return;
        hostname = buf.slice(5, 5 + len).toString("utf8");
        port = buf.readUInt16BE(5 + len);
        headerLen = 5 + len + 2;
      } else if (atyp === 0x01) {
        if (buf.length < 10) return;
        hostname = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        port = buf.readUInt16BE(8);
        headerLen = 10;
      } else {
        destroyBoth();
        return;
      }
      socks.hosts.push(hostname);
      socks.conns++;
      const leftover = buf.slice(headerLen);
      buf = Buffer.alloc(0);
      state = 2;
      client.removeListener("data", onData);
      upstream = net.connect(port, "127.0.0.1", () => {
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        if (leftover.length) upstream.write(leftover);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      socksSockets.add(upstream);
      upstream.on("close", () => socksSockets.delete(upstream));
      upstream.on("error", destroyBoth);
    }
  }
  client.on("data", onData);
});

const flareServer = http.createServer((req, res) => {
  const url = req.url || "/";
  if (req.method === "GET" && url === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ msg: "FlareSolverr is ready!", version: "3.3.21", userAgent: FLARE_UA }));
    return;
  }
  if (req.method === "GET" && url.startsWith("/api/search/title/rutracker")) {
    flare.torapi = (flare.torapi || 0) + 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify([
        {
          Name: "Бьютифул / Biutiful [2010, BDRip 1080p] (TorAPI)",
          Id: "3330001",
          Size: "9.8 GB",
          Seeds: "48",
          Peers: "3",
          Date: "08.04.2011"
        }
      ])
    );
    return;
  }
  if (req.method === "POST" && url === "/v1") {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      flare.calls.push(body.cmd);
      flare.inFlight++;
      if (flare.inFlight > flare.maxInFlight) flare.maxInFlight = flare.inFlight;
      setTimeout(() => {
        flare.inFlight--;
        let payload;
        if (body.cmd === "sessions.create") {
          flare.creates++;
          payload = { status: "ok", session: body.session };
        } else if (body.cmd === "sessions.destroy") {
          flare.destroys.push(body.session);
          payload = { status: "ok" };
        } else if (body.cmd === "request.get") {
          flare.lastGetSession = body.session;
          if (flare.mode === "error") {
            payload = {
              status: "error",
              message: `Error solving the challenge. Cookies: bb_session=${SECRET_SESSION}; cf_clearance=tok-SECRET-LEAK`
            };
          } else {
            flare.solves++;
            const token = `tok-${flare.solves}`;
            tracker.validToken = token;
            const html = String(body.url || "").includes("viewtopic") ? topicHtml : searchHtml;
            const expires = flare.expiresSec ?? Math.floor(fakeNow / 1000) + 3600;
            payload = {
              status: "ok",
              solution: {
                url: body.url,
                status: 200,
                response: html,
                userAgent: FLARE_UA,
                cookies: [
                  {
                    name: "cf_clearance",
                    value: token,
                    expires,
                    domain: "rutracker.test"
                  }
                ]
              }
            };
          }
        } else if (body.cmd === "request.post") {
          flare.posts++;
          payload = {
            status: "ok",
            solution: {
              url: body.url,
              status: 200,
              response: captchaHtml,
              userAgent: FLARE_UA,
              cookies: []
            }
          };
        } else {
          payload = { status: "error", message: "unknown cmd" };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      }, 30);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

let trackerPort;
let socksPort;
let flarePort;

before(async () => {
  trackerPort = await listen(trackerServer);
  socksPort = await listen(socksServer);
  flarePort = await listen(flareServer);
  process.env.RUTRACKER_URL = `http://rutracker.test:${trackerPort}`;
  process.env.TRACKER_PROXY = `socks5h://127.0.0.1:${socksPort}`;
  process.env.FLARESOLVERR_URL = `http://127.0.0.1:${flarePort}`;
  process.env.RUTRACKER_COOKIE = `bb_session=${SECRET_SESSION}`;
  ru = require("../search-ru");
  search = require("../search");
  rt = search.providers.rutracker;
});

after(async () => {
  if (ru) ru._reset();
  trackerServer.closeAllConnections?.();
  flareServer.closeAllConnections?.();
  for (const s of socksSockets) {
    if (!s.destroyed) s.destroy();
  }
  await Promise.all([
    new Promise(r => trackerServer.close(r)),
    new Promise(r => socksServer.close(r)),
    new Promise(r => flareServer.close(r))
  ]);
  console.log = origLog;
  console.warn = origWarn;
  console.error = origError;
});

test("одна проверка Cloudflare на 5 параллельных запросов", async () => {
  resetAll();
  const results = await Promise.all([0, 1, 2, 3, 4].map(i => rt.search(`biutiful ${i}`)));
  for (const r of results) {
    assert.equal(r.length, 3);
    assert.equal(r[0].lazy.topic, "3330001");
  }
  assert.equal(flare.solves, 1);
  assert.equal(flare.creates, 1);
  assert.equal(flare.maxInFlight, 1);
  assert.ok(socks.hosts.includes("rutracker.test"));
  for (const hit of tracker.hits) {
    if (hit.ua === FLARE_UA) {
      assert.ok(hit.cookie.includes(`bb_session=${SECRET_SESSION}`));
    }
  }
});

test("пропуск живёт до expires и потом проходится заново", async () => {
  resetAll();
  await rt.search("a");
  assert.equal(flare.solves, 1);

  fakeNow += 30 * 60e3;
  await rt.search("b");
  assert.equal(flare.solves, 1);
  assert.ok(tracker.hits[tracker.hits.length - 1].cookie.includes("cf_clearance=tok-1"));

  fakeNow += 2 * 3600e3;
  await rt.search("c");
  assert.equal(flare.solves, 2);
  assert.equal(tracker.validToken, "tok-2");

  flare.expiresSec = Math.floor(fakeNow / 1000) + 48 * 3600;
  tracker.validToken = "revoked";
  await rt.search("d");
  assert.equal(flare.solves, 3);
  const st = rt.state();
  assert.ok(st.cf_expires_at <= Math.floor(fakeNow / 1000) + 12 * 3600);
  assert.ok(st.cf_expires_at > Math.floor(fakeNow / 1000));
});

test("повторная проверка сбрасывает пропуск и даёт новый", async () => {
  resetAll();
  await rt.search("a");
  tracker.validToken = "revoked-by-cloudflare";
  const challengesBefore = tracker.challenges;
  await rt.search("b");
  assert.equal(flare.solves, 2);
  assert.equal(tracker.challenges, challengesBefore + 1);

  await rt.search("c");
  assert.equal(flare.solves, 2);
  const lastCookie = tracker.hits[tracker.hits.length - 1].cookie;
  assert.ok(lastCookie.includes("cf_clearance=tok-2"));
  assert.ok(!lastCookie.includes("tok-1"));
});

test("сессия FlareSolverr создаётся один раз и закрывается по простою", async () => {
  resetAll();
  await rt.search("a");
  tracker.validToken = "x1";
  await rt.search("b");
  tracker.validToken = "x2";
  await rt.search("c");
  assert.equal(flare.solves, 3);
  assert.equal(flare.creates, 1);
  assert.equal(flare.lastGetSession, `suslik-rutracker.test:${trackerPort}`);

  fakeNow += 10 * 60e3;
  await ru._sweepFlareSessions();
  assert.equal(flare.destroys.length, 0);

  fakeNow += 6 * 60e3;
  await ru._sweepFlareSessions();
  assert.deepEqual(flare.destroys, [`suslik-rutracker.test:${trackerPort}`]);

  tracker.validToken = "x3";
  await rt.search("d");
  assert.equal(flare.creates, 2);
});

test("капча при входе: пауза на час и поиск через TorAPI", async () => {
  resetAll();
  process.env.RUTRACKER_COOKIE = "";
  process.env.RUTRACKER_USER = "srv-account";
  process.env.RUTRACKER_PASS = SECRET_PASS;
  process.env.TORAPI_URL = `http://127.0.0.1:${flarePort}`;
  try {
    const rows = await rt.search("biutiful");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].lazy.via, "torapi");
    assert.equal(flare.posts, 1);

    await rt.search("biutiful 2");
    assert.equal(flare.posts, 1);
    assert.equal(flare.torapi, 2);

    const h = await search.health();
    const row = h.trackers.find(t => t.name === "rutracker");
    assert.match(row.last_error, /капчу/);
    assert.equal(row.login_paused_until, Math.floor((fakeNow + 3600e3) / 1000));
    assert.equal(row.login, "torapi");

    ru._flush();
    const file = ru._stateFile();
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(saved.pause && saved.pause.rutracker);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }

    fakeNow += 61 * 60e3;
    await rt.search("biutiful 3");
    assert.equal(flare.posts, 2);
  } finally {
    process.env.RUTRACKER_COOKIE = `bb_session=${SECRET_SESSION}`;
    delete process.env.RUTRACKER_USER;
    delete process.env.RUTRACKER_PASS;
    delete process.env.TORAPI_URL;
  }
});

test("сессии и пропуска переживают перезапуск", async () => {
  resetAll();
  await rt.search("a");
  ru._flush();
  const saved = JSON.parse(fs.readFileSync(ru._stateFile(), "utf8"));
  const key = `rutracker.test:${trackerPort}`;
  assert.ok(saved.cf && saved.cf[key] && saved.cf[key].cookie.includes("cf_clearance=tok-1"));

  ru._reset();
  useClock();
  search._resetForTests();
  await rt.search("b");
  assert.equal(flare.solves, 1);
});

test("search() ограничивает набор трекеров и отдаёт ключ раздачи", async () => {
  resetAll();
  const out = await search.search("biutiful", { providers: ["rutracker", "nosuch", "RUTRACKER"] });
  assert.equal(out.providers.length, 1);
  assert.equal(out.providers[0].name, "RuTracker");
  const r0 = out.results.find(r => r.lazy && r.lazy.id === "3330001");
  assert.equal(r0.providerKey, "rutracker");
  assert.deepEqual(r0.lazy, { tracker: "rutracker", id: "3330001" });
  assert.deepEqual(search.providerSet(["RuTracker", "nosuch"]), ["rutracker"]);

  const outSame = await search.search("biutiful", { providers: ["rutracker", "nosuch", "RUTRACKER"] });
  assert.equal(outSame, out);

  process.env.RUTOR_URL = "http://127.0.0.1:1";
  let out2;
  try {
    out2 = await search.search("biutiful", { providers: ["rutor"] });
  } finally {
    delete process.env.RUTOR_URL;
  }
  assert.notEqual(out2, out);
  assert.equal(out2.providers.length, 1);
  assert.equal(out2.providers[0].name, "Rutor");

  const full = search.getResult(r0.id);
  const d = await search.resolveLazyDetailed(full);
  assert.ok(d.magnet.startsWith("magnet:?xt=urn:btih:3F1C2A9B8D7E6F5A4B3C2D1E0F9A8B7C6D5E4F3A"));
  assert.ok(d.html.includes("MediaInfo"));
  const hits = tracker.topicHits + flare.solves;
  await search.resolveLazyDetailed(full);
  assert.equal(tracker.topicHits + flare.solves, hits);
  const m = await search.resolveLazy(full);
  assert.equal(m.infoHash, "3f1c2a9b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a");
});

test("health: трекеры, FlareSolverr и туннель", async () => {
  resetAll();
  await search.search("biutiful health");
  const h = await search.health();
  const row = h.trackers.find(t => t.name === "rutracker");
  assert.equal(row.login, "cookie");
  assert.equal(row.proxied, true);
  assert.equal(typeof row.last_ok_at, "number");
  assert.equal(row.cf_expires_at, Math.floor(fakeNow / 1000) + 3600);
  assert.equal(h.flaresolverr.ok, true);
  assert.equal(h.flaresolverr.version, "3.3.21");
  assert.ok(h.flaresolverr.calls_hour >= 1);
  assert.equal(typeof h.flaresolverr.avg_ms, "number");
  assert.equal(h.tunnel.ok, true);
});

test("прокси не отвечает — ошибка трекера быстро", async () => {
  resetAll();
  const deadSockets = [];
  const dead = net.createServer(s => {
    deadSockets.push(s);
  });
  const port = await listen(dead);
  const prev = process.env.TRACKER_PROXY;
  process.env.TRACKER_PROXY = `socks5h://127.0.0.1:${port}`;
  ru._reset();
  useClock();
  try {
    const t0 = Date.now();
    await assert.rejects(rt.search("x"), /воркер/);
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    process.env.TRACKER_PROXY = prev;
    for (const s of deadSockets) {
      if (!s.destroyed) s.destroy();
    }
    await new Promise(r => dead.close(r));
  }
});

test("cookie, пароли и ответы FlareSolverr не попадают в журнал", async () => {
  resetAll();
  flare.mode = "error";
  logs.length = 0;
  const out = await search.search("leak check", { providers: ["rutracker"] });
  assert.equal(out.providers[0].ok, false);
  const dump = logs.join("\n") + JSON.stringify(out);
  for (const secret of [SECRET_SESSION, "tok-SECRET-LEAK", SECRET_PASS]) {
    assert.ok(!dump.includes(secret));
  }
  assert.match(dump, /FlareSolverr/);
  const redacted = ru.redact(`bb_session=${SECRET_SESSION}; cf_clearance=abc`);
  assert.ok(!redacted.includes(SECRET_SESSION));
  assert.ok(!redacted.includes("abc"));
});

test("весь журнал тестов без секретов", () => {
  const fullDump = allLogs.join("\n");
  for (const secret of [SECRET_SESSION, SECRET_PASS, "tok-SECRET-LEAK"]) {
    assert.ok(!fullDump.includes(secret));
  }
});

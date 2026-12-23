"use strict";

// Аудит безопасности 23.11: комнаты Activity, выход из комнаты, зеркало и отозванные ключи, ключ лимитов Activity,
// заказы при общем пароле, редиректы во внутреннюю сеть, анонимные отчёты.
const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-security-test-"));
process.env.SESSION_SECRET = "test-session-secret-do-not-use";
process.env.SITE_PASSWORD = "shared-pass";
process.env.ORDER_TICKER = "false";
process.env.AUTO_CLEAN = "false";
process.env.DISCORD_CLIENT_ID = "123456";
process.env.DISCORD_CLIENT_SECRET = "test-secret";

const test = require("node:test");
const assert = require("node:assert/strict");
const users = require("../src/services/users");
const rooms = require("../src/services/rooms");
const orders = require("../src/services/orders");
const { issueActivityToken } = require("../src/services/activity");
const { clientKey } = require("../src/middleware/rate-limit");
const { isPrivateHost, isSafeRedirect } = require("../src/utils/net-guard");
const { createApp } = require("../src/app");

function deviceToken(discordId) {
  const u = users.findOrCreateUser({ id: discordId, username: "u" + discordId }, "allow");
  const p = users.createDevicePairing("Security Tester");
  users.authorizeDevicePairing(p.user_code, u.id);
  return { user: u, token: users.pollDevicePairing(p.code).device_token };
}

let server, base;
test.before(async () => {
  server = createApp().listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const call = async (method, url, { headers = {}, json, raw } = {}) => {
  const res = await fetch(base + url, {
    method, headers: { ...(json !== undefined || raw !== undefined ? { "Content-Type": json !== undefined ? "application/json" : "text/plain" } : {}), ...headers },
    body: json !== undefined ? JSON.stringify(json) : raw
  });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
};

test("п.1: чужой не управляет комнатой Activity — ни по ключу Activity без пульта, ни с сайта", async () => {
  const host = users.findOrCreateUser({ id: "300000000000000001", username: "host" }, "allow");
  const intruder = users.findOrCreateUser({ id: "300000000000000002", username: "intruder" }, "allow");
  const hostAuth = { Authorization: `Bearer ${issueActivityToken(host.id).token}` };
  const intrAuth = { Authorization: `Bearer ${issueActivityToken(intruder.id).token}` };
  const made = await call("POST", "/api/activity/room", { headers: hostAuth, json: { channel_id: "900000000000000001" } });
  assert.equal(made.status, 200);
  const id = made.body.room.id;
  assert.equal((await call("GET", `/api/activity/rooms/${id}`, { headers: hostAuth })).status, 200); // ведущий у пульта
  for (const p of ["suggest", "unsuggest", "vote", "poll", "poll/cancel", "rutracker/search", "rutracker/add", "close", "host"]) {
    const r = await call("POST", `/api/activity/rooms/${id}/${p}`, { headers: intrAuth, json: { query: "Dune", pc: "x", topic_id: "1", key: "k", user_id: intruder.id } });
    assert.equal(r.status, 403, `${p}: не у пульта`);
  }
  // с сайта — ключ устройства, не Activity
  const site = deviceToken("300000000000000003");
  const r = await call("POST", `/api/activity/rooms/${id}/rutracker/add`, { headers: { Authorization: `Bearer ${site.token}` }, json: { pc: "x", topic_id: "1" } });
  assert.equal(r.status, 403);
  const ev = await call("GET", `/api/activity/rooms/${id}`, { headers: { Authorization: `Bearer ${site.token}` } });
  assert.equal(ev.status, 403, "опрос комнаты Activity — тоже только из Activity");
  assert.equal(rooms.getRoom(id).host_id, host.id);
});

test("п.1: выход из комнаты — только своим устройством", async () => {
  const a = deviceToken("300000000000000011");
  const b = deviceToken("300000000000000012");
  const made = await call("POST", "/api/rooms", { headers: { Authorization: `Bearer ${a.token}` }, json: { client_id: "dev-a", file: { key: "1|f.mkv", name: "f", ad_id: 1 } } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const room = rooms.getRoom(made.body.room.id);
  rooms.joinRoom(room.id, a.user, "dev-a");
  assert.ok(room.members.has("dev-a"));
  const foreign = await call("POST", `/api/rooms/${room.id}/leave`, { headers: { Authorization: `Bearer ${b.token}` }, json: { client_id: "dev-a" } });
  assert.equal(foreign.status, 403);
  assert.ok(room.members.has("dev-a"), "чужой не выкинул участника");
  const own = await call("POST", `/api/rooms/${room.id}/leave`, { headers: { Authorization: `Bearer ${a.token}` }, json: { client_id: "dev-a" } });
  assert.equal(own.status, 200);
});

test("п.2: отозванный ключ устройства не открывает зеркало", async () => {
  const d = deviceToken("300000000000000021");
  const link = encodeURIComponent("https://alldebrid.com/f/abc");
  // ключ действует: проверка входа пройдена (дальше — проверка ссылки, но не 401)
  const ok = await fetch(`${base}/api/file/proxy?link=${link}`, { headers: { "X-Device-Token": d.token } });
  assert.notEqual(ok.status, 401);
  users.revokeDeviceToken(d.token);
  const gone = await fetch(`${base}/api/file/proxy?link=${link}`, { headers: { "X-Device-Token": d.token } });
  assert.equal(gone.status, 401);
});

test("п.4: лимиты Activity считаются по человеку, а не по ключу", () => {
  const u = users.findOrCreateUser({ id: "300000000000000031", username: "keys" }, "allow");
  const req = token => ({ get: h => (h.toLowerCase() === "authorization" ? `Bearer ${token}` : ""), ip: "1.2.3.4" });
  const k1 = clientKey(req(issueActivityToken(u.id).token));
  const k2 = clientKey(req(issueActivityToken(u.id).token));
  assert.equal(k1, k2);
  assert.match(k1, /^sa:/);
});

test("п.5: вошедшие по общему паролю не видят и не отменяют заказы друг друга", async () => {
  const seen = [];
  const orig = orders.list;
  orders.list = user => { seen.push(user.id); return { orders: [] }; };
  try {
    const login = async () => {
      const res = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "shared-pass" }) });
      assert.equal(res.status, 200);
      return res.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
    };
    for (const cookie of [await login(), await login()]) {
      const r = await fetch(`${base}/api/orders`, { headers: { Cookie: cookie } });
      assert.equal(r.status, 200);
    }
  } finally {
    orders.list = orig;
  }
  assert.equal(seen.length, 2);
  assert.ok(seen.every(id => /^shared:[0-9a-f]{32}$/.test(id)), seen.join(", "));
  assert.notEqual(seen[0], seen[1], "у каждого устройства — свои заказы");
});

test("п.6: редиректы во внутреннюю сеть запрещены", () => {
  for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "192.168.0.5", "172.16.4.4", "169.254.169.254", "::1", "0.0.0.0", "100.64.0.1", "x.local"]) {
    assert.equal(isPrivateHost(h), true, h);
  }
  for (const h of ["rutracker.org", "8.8.8.8", "alldebrid.com", "172.32.0.1"]) assert.equal(isPrivateHost(h), false, h);
  assert.equal(isSafeRedirect("http://127.0.0.1:8191/v1"), false);
  assert.equal(isSafeRedirect("file:///etc/passwd"), false);
  assert.equal(isSafeRedirect("https://rutracker.org/forum/"), true);
});

test("п.7: анонимный отчёт больше 64 КБ не принимается целиком", async () => {
  const big = "x".repeat(70 * 1024);
  const r = await call("POST", "/api/app/report", { raw: big, headers: { "X-Platform": "android" } });
  assert.equal(r.status, 413);
  const small = await call("POST", "/api/app/report", { raw: "short report", headers: { "X-Platform": "android" } });
  assert.equal(small.status, 200);
  const dir = require("../src/config").REPORTS_DIR;
  const files = fs.readdirSync(dir).filter(n => n.endsWith(".txt"));
  assert.ok(files.some(n => n.endsWith("-anon.txt")), files.join(", "));
});

"use strict";

// «Сессии»: владелец, отзыв ключа устройства вместе с сеансом приложения, общий пароль, защита от CSRF.
const os = require("os");
const fs = require("fs");
const path = require("path");
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-test-"));
process.env.SITE_PASSWORD = "test-password";
process.env.SESSION_SECRET = "test-secret";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const signature = require("cookie-signature");
const config = require("../src/config");
const { createApp } = require("../src/app");
const { sessionStore } = require("../src/middleware/auth");
const users = require("../src/services/users");

let base;
const server = createApp().listen(0, "127.0.0.1");
test.before(async () => {
  if (!server.listening) await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const SAME = { "Sec-Fetch-Site": "same-origin" };
const userA = users.findOrCreateUser({ id: "1001", username: "a" });
const userB = users.findOrCreateUser({ id: "1002", username: "b" });

// Сеанс в хранилище и подписанная cookie к нему — как после входа через Discord
function seedSession(fields) {
  const sid = crypto.randomBytes(24).toString("base64url");
  const expires = new Date(Date.now() + config.SESSION_MAX_AGE_MS);
  sessionStore.set(sid, { cookie: { expires, httpOnly: true, path: "/" }, authenticated: true, ...fields });
  return { sid, cookie: `movieportal.sid=${encodeURIComponent("s:" + signature.sign(sid, config.SESSION_SECRET))}` };
}

async function call(p, { cookie, token, body, headers } = {}) {
  const h = { ...SAME, ...(headers || {}) };
  if (cookie) h.Cookie = cookie;
  if (token) h["X-Device-Token"] = token;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(base + p, { method: body !== undefined ? "POST" : "GET", headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null), setCookie: res.headers.getSetCookie() };
}

// Привязка приложения по коду: ключ устройства и cookie-сеанс приложения
async function pairApp(userId) {
  const start = await call("/api/auth/device", { body: { name: "Тестовый ТВ" } });
  users.authorizeDevicePairing(start.json.user_code, userId);
  const poll = await call("/api/auth/device/poll", { body: { code: start.json.code } });
  const cookie = poll.setCookie.map(c => c.split(";")[0]).find(c => c.startsWith("movieportal.sid="));
  return { token: poll.json.device_token, cookie };
}

async function passwordLogin() {
  const res = await call("/api/login", { body: { password: "test-password" }, headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0" } });
  assert.equal(res.status, 200);
  return res.setCookie.map(c => c.split(";")[0]).find(c => c.startsWith("movieportal.sid="));
}

test("recap session flags reflect server configuration and Discord privacy preferences", async t => {
  const keys = ["STATS_ENABLED", "DISCORD_BOT_TOKEN", "DISCORD_GUILD_ID", "DISCORD_RECAP_CHANNEL_ID", "DISCORD_RECAP_WEBHOOK_URL"];
  const saved = Object.fromEntries(keys.map(key => [key, config[key]]));
  t.after(() => Object.assign(config, saved));
  Object.assign(config, {
    STATS_ENABLED: false, DISCORD_BOT_TOKEN: "bot", DISCORD_GUILD_ID: "",
    DISCORD_RECAP_CHANNEL_ID: "invalid", DISCORD_RECAP_WEBHOOK_URL: ""
  });
  const user = users.findOrCreateUser({ id: "1003", username: "recap" });
  const { cookie } = seedSession({ uid: user.id });
  const first = (await call("/api/session", { cookie })).json;
  assert.equal(first.recap_enabled, false);
  assert.equal(first.recap_share_enabled, false);
  assert.deepEqual(first.recap_share_targets, { channel: false, voice: false });
  assert.equal(first.user.recap_opt_out, false);

  await users.setRecapOptOut(user.id, true);
  config.STATS_ENABLED = true;
  config.DISCORD_GUILD_ID = "999";
  const second = (await call("/api/session", { cookie })).json;
  assert.equal(second.recap_enabled, true);
  assert.equal(second.recap_share_enabled, true);
  assert.deepEqual(second.recap_share_targets, { channel: false, voice: true });
  assert.equal(second.user.recap_opt_out, true);

  config.DISCORD_BOT_TOKEN = "";
  config.DISCORD_RECAP_WEBHOOK_URL = "https://example.invalid/webhook";
  const shared = (await call("/api/session", { cookie: seedSession({}).cookie })).json;
  assert.equal(shared.recap_share_enabled, true);
  assert.deepEqual(shared.recap_share_targets, { channel: true, voice: false });
  assert.equal(shared.user.id, "shared");
  assert.equal(Object.hasOwn(shared.user, "recap_opt_out"), false);
  const anonymous = (await call("/api/session")).json;
  assert.equal(anonymous.authenticated, false);
  assert.equal(anonymous.recap_enabled, true);
});

test("session reports the recap window in the validated client time zone", async t => {
  const saved = config.RECAP_FORCE_OPEN;
  t.after(() => { config.RECAP_FORCE_OPEN = saved; });
  config.RECAP_FORCE_OPEN = false;
  let now = Date.UTC(2030, 11, 15, 21);
  t.mock.method(Date, "now", () => now);
  const { cookie } = seedSession({});
  const session = async tz => (await call("/api/session", { cookie, headers: { "X-Suslik-Tz": tz } })).json;
  assert.equal((await session("Europe/Moscow")).recap_window_open, true);
  assert.equal((await session("UTC")).recap_window_open, false);
  assert.equal((await session("invalid")).recap_window_open, false);
  now = Date.UTC(2031, 0, 5, 21);
  assert.equal((await session("Europe/Moscow")).recap_window_open, false);
  assert.equal((await session("UTC")).recap_window_open, true);
  now = Date.UTC(2031, 2, 10);
  config.RECAP_FORCE_OPEN = true;
  const anonymous = (await call("/api/session")).json;
  assert.equal(anonymous.recap_window_open, true);
});

test("portal and Discord Activity scripts and styles comply with their CSP", async () => {
  for (const [url, activity] of [["/", false], ["/download", false], ["/sessions", false], ["/link?code=ABC123", false], ["/?activity", true]]) {
    const response = await fetch(base + url);
    const html = await response.text();
    const csp = response.headers.get("content-security-policy");
    const directives = csp.split("; ");
    assert.ok(directives.includes("script-src 'self'"));
    assert.ok(directives.includes("connect-src 'self'"));
    if (!activity) {
      assert.doesNotMatch(csp, /(?:^|; )media-src /);
      assert.match(html, /<main [^>]*id="login-page" aria-labelledby="login-title">/);
      assert.match(html, /<aside [^>]*id="sidebar" hidden>/);
      assert.match(html, /<main id="portal-page" hidden>/);
    }
    assert.ok(csp.includes("img-src 'self' data: blob: https://cdn.discordapp.com"));
    assert.doesNotMatch(html, /<[a-z][^<>]*\son[a-z]+\s*=/i);
    const [, js] = html.match(activity ? /<script src="(recap\.js\?v=\w+)"/ : /<script src="(portal\.js)"/);
    const [, css] = html.match(activity ? /<link rel="stylesheet" href="(recap\.css\?v=\w+)"/ : /<link rel="stylesheet" href="(portal\.css)"/);
    for (const asset of [js, css]) {
      if (activity) assert.match(asset, /\?v=[0-9a-f]{10}$/);
      assert.equal((await fetch(new URL(asset, base))).status, 200);
    }
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  }
});

test("the portal no longer serves assets from the old media page", async () => {
  for (const asset of ["/home.js", "/mine-tabs.js", "/redesign.js", "/redesign.css", "/i18n.js", "/locales/ru.json"]) {
    const response = await fetch(base + asset);
    assert.equal(response.status, 404, asset);
  }
});

test("sessions: only own sessions are listed and revocable", async () => {
  const a = seedSession({ uid: userA.id, meta: { ua: "Firefox/130 Linux", at: Date.now() } });
  const b = seedSession({ uid: userB.id, meta: { ua: "Chrome/130 Windows", at: Date.now() } });
  const listA = (await call("/api/sessions", { cookie: a.cookie })).json.sessions;
  const listB = (await call("/api/sessions", { cookie: b.cookie })).json.sessions;
  assert.equal(listA.filter(s => s.kind === "browser").length, 1);
  assert.ok(listA.every(s => !("_sid" in s) && !("_hash" in s)));
  const foreign = listB.find(s => s.current).id;
  assert.equal((await call("/api/sessions/revoke", { cookie: a.cookie, body: { id: foreign } })).status, 404);
  assert.equal((await call("/api/sessions", { cookie: b.cookie })).status, 200);
});

test("sessions: revoking a device key also signs out the app's cookie session", async () => {
  const owner = seedSession({ uid: userA.id, meta: { ua: "Firefox", at: Date.now() } });
  const app = await pairApp(userA.id);
  assert.ok(app.token && app.cookie);
  const dev = (await call("/api/sessions", { cookie: owner.cookie })).json.sessions.find(s => s.kind === "device" && s.name === "Тестовый ТВ");
  assert.ok(dev);
  assert.equal((await call("/api/sessions/revoke", { cookie: owner.cookie, body: { id: dev.id } })).status, 200);
  assert.equal((await call("/api/sessions", { token: app.token })).status, 401);
  assert.equal((await call("/api/sessions", { cookie: app.cookie })).status, 401);
});

test("sessions: an app session issued before tagging is bound to the key on first use", async () => {
  const owner = seedSession({ uid: userA.id, meta: { ua: "Firefox", at: Date.now() } });
  const app = await pairApp(userA.id);
  const legacy = seedSession({ uid: userA.id }); // старый сеанс Android: без meta
  assert.equal((await call("/api/sessions", { cookie: legacy.cookie, token: app.token })).status, 200);
  const names = (await call("/api/sessions", { cookie: owner.cookie })).json.sessions;
  const legacyId = "b" + crypto.createHash("sha256").update(legacy.sid).digest("hex").slice(0, 16);
  assert.ok(!names.some(s => s.id === legacyId), "старый сеанс приложения больше не виден как «Браузер»");
  const dev = names.find(s => s.kind === "device" && s.name === "Тестовый ТВ");
  await call("/api/sessions/revoke", { cookie: owner.cookie, body: { id: dev.id } });
  assert.equal((await call("/api/sessions", { cookie: legacy.cookie, token: app.token })).status, 401);
  assert.equal((await call("/api/sessions", { cookie: legacy.cookie })).status, 401);
});

test("sessions: shared password users do not see or revoke each other", async () => {
  const one = await passwordLogin();
  const two = await passwordLogin();
  const list = await call("/api/sessions", { cookie: one });
  assert.equal(list.json.shared, true);
  assert.deepEqual(list.json.sessions.map(s => s.current), [true]);
  assert.equal(list.json.sessions[0].name, "Chrome · Windows");
  assert.equal((await call("/api/sessions/revoke-others", { cookie: one, body: {} })).json.revoked, 0);
  assert.equal((await call("/api/sessions", { cookie: two })).status, 200);
});

test("sessions: signing out the current session clears the cookie and it stays gone", async () => {
  const me = seedSession({ uid: userB.id, meta: { ua: "Firefox", at: Date.now() } });
  const cur = (await call("/api/sessions", { cookie: me.cookie })).json.sessions.find(s => s.current);
  const res = await call("/api/sessions/revoke", { cookie: me.cookie, body: { id: cur.id } });
  assert.equal(res.json.current, true);
  const set = res.setCookie.filter(c => c.startsWith("movieportal.sid="));
  assert.ok(set.length >= 1 && set.every(c => /^movieportal\.sid=;/.test(c)), set.join(" | "));
  // Запрос, начатый до отзыва, не может записать сеанс обратно
  sessionStore.set(me.sid, { cookie: { expires: new Date(Date.now() + 1e6) }, authenticated: true, uid: userB.id });
  assert.equal((await call("/api/sessions", { cookie: me.cookie })).status, 401);
});

test("sessions: stale bound is clamped and the current session is kept", async () => {
  const me = seedSession({ uid: userB.id, meta: { ua: "Firefox", at: Date.now() } });
  const res = await call("/api/sessions/revoke-stale", { cookie: me.cookie, body: { days: -5 } });
  assert.equal(res.status, 200);
  assert.equal((await call("/api/sessions", { cookie: me.cookie })).status, 200);
});

test("csrf: cookie writes from another site are refused, apps and same-origin pass", async () => {
  const me = seedSession({ uid: userA.id, meta: { ua: "Firefox", at: Date.now() } });
  const cross = await call("/api/sessions/revoke-others", { cookie: me.cookie, body: {}, headers: { "Sec-Fetch-Site": "same-site" } });
  assert.equal(cross.status, 403);
  const oldBrowser = await fetch(base + "/api/sessions/revoke-others", {
    method: "POST", headers: { Cookie: me.cookie, Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" }, body: "x=1"
  });
  assert.equal(oldBrowser.status, 403);
  const host = new URL(base).host;
  const sameOld = await fetch(base + "/api/sessions/revoke-stale", { method: "POST", headers: { Cookie: me.cookie, Origin: `http://${host}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(sameOld.status, 200);
  // Приложение по cookie без Origin (Android) и запрос с ключом устройства не затрагиваются
  const native = await fetch(base + "/api/sessions/revoke-stale", { method: "POST", headers: { Cookie: me.cookie, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(native.status, 200);
  assert.equal((await call("/api/sessions", { cookie: me.cookie })).status, 200);
});

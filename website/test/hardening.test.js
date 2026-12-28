"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { once, EventEmitter } = require("node:events");
const axios = require("axios");

const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "suslik-security-"));
process.env.DATA_DIR = root;
process.env.UPDATES_DIR = path.join(root, "updates");
process.env.UPDATE_TOKEN = "test-update-token";
const config = require("../src/config");
const users = require("../src/services/users");
const rooms = require("../src/services/rooms");
const updates = require("../src/services/updates");
const mirror = require("../src/services/mirror");
const { signInstaller } = require("../../scripts/sign-update.cjs");

async function start(t) {
  const server = require("../src/app").createApp().listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const user = users.findOrCreateUser({ id: "sec_user", username: "test" }, "allow");
  const pairing = users.createDevicePairing("test");
  users.authorizeDevicePairing(pairing.user_code, user.id);
  const headers = {
    "X-Update-Token": config.UPDATE_TOKEN,
    "X-Device-Token": users.pollDevicePairing(pairing.code).device_token
  };
  return {
    user,
    request: (url, opts = {}) => fetch("http://127.0.0.1:" + server.address().port + "/api/" + url,
      { ...opts, headers: { ...headers, ...opts.headers } })
  };
}

test("upload requires explicit channel, reads preserve old files, publish invalidates index", async t => {
  const { request } = await start(t);
  const upload = channel => request("app/upload", {
    method: "POST", body: Buffer.from("data"),
    headers: { "X-File-Name": "app-3.0.0.apk", ...(channel && { "X-Channel": channel }) }
  });
  assert.equal((await upload("beta")).status, 200);
  for (const bad of [undefined, "Beta", "stag", "stable,beta"]) assert.equal((await upload(bad)).status, 400);
  assert.ok(await updates.latestUpdate("android", config.BETA_DIR));
  for (const v of [1, 2]) {
    const file = path.join(config.UPDATES_DIR, "app-" + v + ".0.0.apk");
    fs.writeFileSync(file, "old");
    fs.utimesSync(file, 1, 1);
  }
  assert.equal((await updates.latestUpdate("android")).version, "2.0.0");
  assert.ok(fs.existsSync(path.join(config.UPDATES_DIR, "app-1.0.0.apk")));
  assert.equal((await upload("stable")).status, 200);
  assert.equal(await updates.latestUpdate("android", config.BETA_DIR), null);
  assert.equal((await updates.latestUpdate("android")).version, "3.0.0");
  assert.ok(!fs.existsSync(path.join(config.UPDATES_DIR, "app-1.0.0.apk")));
});

test("desktop signature survives promotion and binds version, file and digest", async t => {
  const { request } = await start(t);
  const file = "Suslik Media Setup-3.2.8.exe";
  const body = Buffer.from("installer");
  const local = path.join(root, file);
  fs.writeFileSync(local, body);
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
  assert.throws(() => signInstaller(local, pem, "00".repeat(32)));
  const signature = signInstaller(local, pem, pub);
  const headers = { "X-File-Name": file, "X-Channel": "beta" };
  assert.equal((await request("app/upload", { method: "POST", headers, body })).status, 400);
  headers["X-Update-Signature"] = signature;
  assert.equal((await request("app/upload", { method: "POST", headers, body })).status, 200);
  assert.equal((await request("app/promote?platform=desktop", { method: "POST" })).status, 200);
  const u = await (await request("app/update?platform=desktop")).json();
  assert.equal(u.signature, signature);
  const message = ["suslik-desktop-v1", u.file, u.version, u.sha256].join("\n");
  const verify = m => crypto.verify(null, Buffer.from(m), publicKey, Buffer.from(u.signature, "base64"));
  assert.ok(verify(message));
  assert.ok(!verify(message + "0"));
});

test("events limits first connections including misses but allows the same device to reconnect", async t => {
  const { request, user } = await start(t);
  const room = rooms.createRoom(user, { key: "42|a.mkv" }, "host", "pc");
  const events = "rooms/" + room.id + "/events?client_id=";
  const first = await request(events + "pc");
  assert.equal(first.status, 200);
  await first.body.cancel();
  for (let i = 1; i < 40; ++i) assert.equal((await request("rooms/missing/events")).status, 404);
  assert.equal((await request(events + "other")).status, 429);
  const again = await request(events + "pc");
  assert.equal(again.status, 200);
  await again.body.cancel();
});

test("production sessions reject unsafe settings", () => {
  const env = { ...process.env, NODE_ENV: "production", SESSION_SECRET: "a".repeat(48), COOKIE_SECURE: "true", TRUST_PROXY: "1" };
  const load = changes => spawnSync(process.execPath, ["-e", "require('./src/config')"],
    { cwd: path.join(__dirname, ".."), env: { ...env, ...changes }, encoding: "utf8" });
  for (const [k, v] of [["SESSION_SECRET", ""], ["COOKIE_SECURE", "false"], ["TRUST_PROXY", ""],
    ["TRUST_PROXY", "true"], ["TRUST_PROXY", "0.0.0.0/0"], ["TRUST_PROXY", "x"]]) {
    assert.match(load({ [k]: v }).stderr, new RegExp("Error: .*" + k));
  }
  assert.equal(load({}).status, 0);
  assert.equal(load({ TRUST_PROXY: "loopback, 10.1.0.0/16" }).status, 0);
});

test("mirror pins a public IP, rejects private destinations and aborts without retry", async t => {
  const previous = config.MIRROR_ACCEL;
  config.MIRROR_ACCEL = true;
  t.after(() => { config.MIRROR_ACCEL = previous; });
  let target = "https://127.0.0.1/a";
  t.mock.method(axios, "post", async () => ({ status: 200, data: { data: { link: target } } }));
  const req = { query: { link: "https://alldebrid.com/f/test" }, params: {}, headers: {}, get() {} };
  const res = Object.assign(new EventEmitter(), {
    status(code) { this.code = code; return this; }, send() {}, end() {}, setHeader(k, v) { this[k] = v; }
  });
  await mirror.handleMirrorAccel(req, res);
  assert.equal(res.code, 502);
  target = "https://cdn.example/a%20b?sig=secret";
  t.mock.method(require("node:dns"), "lookup", (name, opts, cb) => cb(null, [{ address: "8.8.8.8", family: 4 }]));
  await mirror.handleMirrorAccel(req, res);
  assert.equal(res["X-Accel-Redirect"], "/_alld/v2/8.8.8.8/cdn.example/a%2520b?sig=secret");
  const get = t.mock.method(axios, "get", (_, { signal }) => {
    res.emit("close");
    signal.throwIfAborted();
  });
  await mirror.handleMirrorStream(req, res);
  assert.equal(get.mock.callCount(), 1);
  assert.ok(get.mock.calls[0].arguments[1].signal.aborted);
});

test("shared unlock is cancelled only after the last viewer leaves", async t => {
  let upstream;
  const post = t.mock.method(axios, "post", (_, body, { signal }) => new Promise((resolve, reject) => {
    upstream = signal;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const key = "https://alldebrid.com/f/shared-test";
  const a = new AbortController();
  const b = new AbortController();
  const first = mirror.resolveDirect(key, false, a.signal);
  const second = mirror.resolveDirect(key, false, b.signal);
  assert.equal(post.mock.callCount(), 1);
  a.abort();
  assert.equal(upstream.aborted, false);
  b.abort();
  assert.equal(upstream.aborted, true);
  await Promise.all([assert.rejects(first, { name: "AbortError" }), assert.rejects(second, { name: "AbortError" })]);
});

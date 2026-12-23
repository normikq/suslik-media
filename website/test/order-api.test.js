"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-order-api-test-"));
process.env.SESSION_SECRET = "test-session-secret-do-not-use";
process.env.ORDER_TICKER = "false";
process.env.AUTO_CLEAN = "false";
process.env.ORDER_LOOKUP_WAIT_MS = "300";
process.env.OWNER_USER_ID = "u_900001";

const test = require("node:test");
const assert = require("node:assert/strict");

const config = require("../src/config");
const { createApp } = require("../src/app");
const users = require("../src/services/users");
const orders = require("../src/services/orders");

let server;
let base;
let ownerToken;
let userToken;
let otherToken;

const st = {
  film: {
    type: "movie",
    id: 45958,
    title: "Бьютифул",
    original: "Biutiful",
    year: 2010,
    runtime_min: 148,
    director: "Иньярриту",
    directors: ["Иньярриту"],
    poster: null,
    overview: null,
    season: null,
    season_episodes: null
  },
  candidates: [0, 1, 2].map(i => {
    const h = String(i + 1).repeat(40);
    return {
      key: "h:" + h,
      infoHash: h,
      magnet: "magnet:?xt=urn:btih:" + h,
      title: "Release " + i,
      size: 8e9,
      seeders: 10,
      in_library: false,
      cached: false,
      score: 100 - i,
      reasons: ["1080p"],
      label: "BDRip 1080p"
    };
  }),
  files: {},
  magnets: [],
  enqueued: new Set()
};

test.before(async () => {
  server = createApp().listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  ownerToken = deviceToken("900001", "admin");
  userToken = deviceToken("900002", "allow");
  otherToken = deviceToken("900003", "allow");

  orders._setDeps({
    orderAi: {
      parseQuery: async t => ({
        parsed: {
          kind: "movie",
          titles: [t],
          year: null,
          season: null,
          episodes: null,
          audio: [],
          edition: null,
          hints: null,
          confidence: 0.3
        },
        via: "rules"
      }),
      nameFilm: async () => null
    },
    tmdb: {
      resolveFilm: async () => ({ status: "one", film: { ...st.film } }),
      filmById: async () => ({ ...st.film })
    },
    tmdbIndex: {
      lookup: () => [],
      add() {},
      remove() {},
      startBackground() {},
      stopBackground() {}
    },
    orderSearch: {
      find: async () => ({
        candidates: st.candidates,
        rejected: [],
        providers: [{ name: "rutracker", ok: true, count: 3, error: null, ms: 5 }],
        tookMs: 5,
        allFailed: false
      }),
      reasonText: () => "есть дубляж"
    },
    alldebrid: {
      upload: async () => ({ id: 1000, ready: false }),
      files: async id => st.files[id] ?? null,
      remove: async () => {},
      magnets: async () => st.magnets
    },
    hls: {
      videoFiles: f => f.filter(x => /\.mkv$/.test(x.path)),
      episodeOf: () => null,
      statusFor: (a, p) => (st.enqueued.has(a + "|" + p) ? { status: "ready", hls_id: "abcdef0123456789" } : { status: "none", hls_id: null }),
      enqueue: o => {
        st.enqueued.add(o.ad_id + "|" + o.path);
        return { job: { hls_id: "abcdef0123456789" } };
      },
      cancelJob() {}
    },
    hlsStore: {
      allJobs: () => new Map(),
      jobForFile: () => null,
      getAsset: () => null
    }
  });
});

test.after(() => {
  server.close();
  orders.stop();
});

async function call(method, url, { token, json, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) {
    h["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else if (raw !== undefined) {
    h["Content-Type"] = "application/json";
    body = raw;
  }
  const res = await fetch(`${base}${url}`, { method, headers: h, body });
  const text = await res.text();
  const ct = res.headers.get("content-type") || "";
  const parsed = ct.includes("application/json") && text ? JSON.parse(text) : null;
  return { status: res.status, headers: res.headers, text, json: parsed };
}

function deviceToken(discordId, role = "allow") {
  const user = users.findOrCreateUser({ id: discordId, username: "u" + discordId }, role);
  const pairing = users.createDevicePairing("Order Tester");
  users.authorizeDevicePairing(pairing.user_code, user.id);
  return users.pollDevicePairing(pairing.code).device_token;
}

test("заказ через API: lookup → submit → approve → encoding → ready", async () => {
  assert.equal(config.OWNER_USER_ID, "u_900001");

  // 1. POST /api/order/lookup без токена -> 401
  const rNoAuth = await call("POST", "/api/order/lookup", { json: { query: "бьютифул" } });
  assert.equal(rNoAuth.status, 401);

  // 2. POST /api/order/lookup с userToken -> 200
  const rLookup = await call("POST", "/api/order/lookup", {
    token: userToken,
    json: { query: "бьютифул" }
  });
  assert.equal(rLookup.status, 200);
  assert.equal(rLookup.json.status, "proposed");
  assert.match(rLookup.json.order_id, /^o_[0-9a-f]{8}$/);
  assert.equal(rLookup.json.proposal.title, "Release 0");
  assert.equal(rLookup.json.alternatives.length, 2);
  assert.equal(rLookup.json.limits.can_order, true);
  assert.equal(typeof rLookup.json.queue.length, "number");
  assert.equal(rLookup.json.film.title, "Бьютифул");
  const id = rLookup.json.order_id;

  // 3. GET /api/order/zzz -> 404; POST /api/order/<id>/cancel с otherToken -> 404
  const rMissing = await call("GET", "/api/order/zzz", { token: userToken });
  assert.equal(rMissing.status, 404);
  const rOtherCancel = await call("POST", `/api/order/${id}/cancel`, { token: otherToken });
  assert.equal(rOtherCancel.status, 404);

  // 4. POST /api/order/<id>/submit {} -> 200 awaiting_approval
  const rSubmit = await call("POST", `/api/order/${id}/submit`, {
    token: userToken,
    json: {}
  });
  assert.equal(rSubmit.status, 200);
  assert.equal(rSubmit.json.status, "awaiting_approval");

  // 5. GET /api/orders -> заказ присутствует с mine: true
  const rList = await call("GET", "/api/orders", { token: userToken });
  assert.equal(rList.status, 200);
  assert.equal(rList.json.orders.some(o => o.id === id && o.mine === true), true);

  // 6. GET /api/orders/admin?status=awaiting -> 403 для userToken, 200 для ownerToken
  const rAdminForbidden = await call("GET", "/api/orders/admin?status=awaiting", { token: userToken });
  assert.equal(rAdminForbidden.status, 403);
  const rAdmin = await call("GET", "/api/orders/admin?status=awaiting", { token: ownerToken });
  assert.equal(rAdmin.status, 200);
  assert.equal(rAdmin.json.counts.awaiting, 1);
  assert.equal(rAdmin.json.orders[0].id, id);
  assert.equal(rAdmin.json.orders[0].user.id, "u_900002");

  // 7. POST /api/orders/<id>/approve -> 200 downloading
  const rApprove = await call("POST", `/api/orders/${id}/approve`, { token: ownerToken });
  assert.equal(rApprove.status, 200);
  assert.equal(rApprove.json.status, "downloading");

  // 8. Торрент скачался -> tick -> encoding/ready -> ready
  st.magnets = [{ id: 1000, statusCode: 4, downloaded: 8e9, size: 8e9, hash: null }];
  st.files[1000] = [{ path: "Biutiful.2010.mkv", size: 8e9 }];
  await orders.tick();

  let rOrder = await call("GET", `/api/order/${id}`, { token: userToken });
  assert.equal(rOrder.status, 200);
  if (rOrder.json.status === "encoding") {
    await orders.tick();
    rOrder = await call("GET", `/api/order/${id}`, { token: userToken });
    assert.equal(rOrder.status, 200);
  }
  assert.equal(rOrder.json.status, "ready");
  assert.equal(rOrder.json.ready[0].path, "Biutiful.2010.mkv");
  assert.equal(rOrder.json.ready[0].ad_id, "1000");

  // 9. unseen_ready 1 -> seen -> unseen_ready 0
  const rUnseen1 = await call("GET", "/api/orders", { token: userToken });
  assert.equal(rUnseen1.status, 200);
  assert.equal(rUnseen1.json.unseen_ready, 1);

  const rSeen = await call("POST", `/api/orders/${id}/seen`, { token: userToken });
  assert.equal(rSeen.status, 200);

  const rUnseen0 = await call("GET", "/api/orders", { token: userToken });
  assert.equal(rUnseen0.status, 200);
  assert.equal(rUnseen0.json.unseen_ready, 0);
});

test("cancel и notify", async () => {
  const rLookup = await call("POST", "/api/order/lookup", {
    token: userToken,
    json: { query: "бьютифул" }
  });
  assert.equal(rLookup.status, 200);
  const id = rLookup.json.order_id;

  const rSubmit = await call("POST", `/api/order/${id}/submit`, {
    token: userToken,
    json: {}
  });
  assert.equal(rSubmit.status, 200);

  const rNotify = await call("POST", `/api/order/${id}/notify`, {
    token: userToken,
    json: { on: false }
  });
  assert.equal(rNotify.status, 200);
  assert.equal(rNotify.json.notify, false);

  const rCancel1 = await call("POST", `/api/order/${id}/cancel`, { token: userToken });
  assert.equal(rCancel1.status, 200);
  assert.equal(rCancel1.json.status, "cancelled");

  const rCancel2 = await call("POST", `/api/order/${id}/cancel`, { token: userToken });
  assert.equal(rCancel2.status, 409);
});

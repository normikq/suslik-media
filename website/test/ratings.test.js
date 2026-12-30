"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-ratings-"));
process.env.SITE_PASSWORD = "watch-test-password";
process.env.PASSWORD_AUTH_ENABLED = "true";

const { createApp } = require("../src/app");
const ratings = require("../src/services/ratings");
const history = require("../src/services/history");
const { linkAlias, rawTid, snapshot } = require("../src/services/titles");
const { findOrCreateUser, setRatingsPrivate, createDevicePairing, authorizeDevicePairing, pollDevicePairing } = require("../src/services/users");

function tokenFor(uid) {
  const pairing = createDevicePairing();
  authorizeDevicePairing(pairing.user_code, uid);
  return pollDevicePairing(pairing.code).device_token;
}

test("ratings API validates scores and enforces Discord mutations and independent privacy", async t => {
  const visible = findOrCreateUser({ id: 11, username: "Visible" });
  const hidden = findOrCreateUser({ id: 12, username: "Hidden" });
  const denied = findOrCreateUser({ id: 13, username: "Denied" }, "denied");
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const address = "http://127.0.0.1:" + server.address().port;
  const request = (url, token, method = "GET", data, headers = {}) => fetch(address + url, {
    method, headers: { ...headers, ...(token ? { "X-Device-Token": token } : {}), "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data)
  });
  const tid = "tmdb:movie:700";
  denied.role = "member";
  const deniedToken = tokenFor(denied.id);
  denied.role = "denied";
  for (const route of ["/api/ratings/summary", "/api/ratings/me", "/api/ratings/title/" + tid])
    assert.equal((await request(route, deniedToken)).status, 401);
  const token = tokenFor(visible.id);
  const other = tokenFor(hidden.id);
  const shared = tokenFor("shared");
  assert.equal((await request("/api/sync", other, "POST", {
    owner: visible.id, watch: [{ key: "700|Film.mkv", pos: 120_000, len: 6_000_000, at: Date.now() }]
  })).status, 409);
  assert.deepEqual((await (await request("/api/sync", other)).json()).watch, []);
  assert.equal((await request("/api/ratings/summary")).status, 401);
  assert.equal((await request("/api/ratings/" + tid, shared, "PUT", { score: 9 })).status, 403);
  assert.equal((await request("/api/history", shared, "DELETE")).status, 403);
  assert.equal((await request("/api/ratings/no-tid", token, "PUT", { score: 9 })).status, 400);
  for (const score of [0, 11, "10", 2.5]) {
    assert.equal((await request("/api/ratings/" + tid, token, "PUT", { score })).status, 400);
  }
  assert.equal((await request("/api/ratings/" + tid, token, "PUT", { score: 9 })).status, 200);
  assert.equal((await request("/api/ratings/" + tid, other, "PUT", { score: 3 })).status, 200);
  ratings.set(denied.id, tid, 1);
  assert.equal((await request("/api/ratings/privacy", other, "POST", { private: true })).status, 200);
  const detail = await (await request("/api/ratings/title/" + tid, shared)).json();
  assert.equal(detail.myRating, null);
  assert.equal(detail.serverRating.avg, 6);
  assert.equal(detail.serverRating.hiddenCount, 1);
  const claim = await request("/api/ratings/" + tid + "/prompt-seen", token, "POST", { dismissed: false });
  assert.deepEqual(await claim.json(), { ok: false, reason: "already_rated" });
  const sharedClaim = await request("/api/ratings/" + tid + "/prompt-seen", shared, "POST", { dismissed: false });
  assert.equal(sharedClaim.status, 403);
  assert.deepEqual(detail.serverRating.voters.map(voter => voter.name), ["Visible"]);
  assert.equal((await (await request("/api/session", other)).json()).user.ratings_private, true);
  assert.notEqual(hidden.recap_opt_out, true);
  history.markWatched(visible.id, "tmdb:movie:701", { completed: true });
  const claimPath = "/api/ratings/tmdb:movie:701/prompt-seen";
  assert.deepEqual(await (await request(claimPath, token, "POST", { dismissed: false })).json(), { ok: true });
  assert.deepEqual(await (await request(claimPath, token, "POST", { dismissed: false })).json(),
    { ok: false, reason: "already_prompted" });
  const summary = await request("/api/ratings/summary", token);
  assert.equal((await summary.json()).my[tid], 9);
  assert.equal((await request("/api/ratings/summary", token, "GET", undefined, { "If-None-Match": summary.headers.get("etag"), "Cache-Control": "max-age=0" })).status, 304);
  assert.equal((await request("/api/ratings/" + tid, token, "DELETE")).status, 200);
  assert.equal(ratings.get(visible.id, tid), null);
  await setRatingsPrivate(hidden.id, false);
});

test("the first rating and prompt requests use the migrated collection title", async t => {
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const file = "Rating.Route.1984.mkv";
  const old = rawTid(file), tid = rawTid(file, true);
  const seed = (id, ratedTid = "tmdb:movie:706") => {
    const user = findOrCreateUser({ id, username: "Collection viewer" });
    const token = tokenFor(user.id);
    // Keep an existing rating index so the prompt's rating lookup can trigger migration.
    ratings.set(user.id, ratedTid, 7);
    const at = Date.now() - 300_000;
    history.onWatchProgress(user.id, `${id}|${file}`, null,
      { p: 190_000, l: 200_000, a: at }, { tid: old, kind: "movie" });
    return { uid: user.id, token };
  };
  const request = async ({ token }, suffix, method, data) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/ratings/${old}${suffix}`, {
      method,
      headers: { "X-Device-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });
    assert.equal(response.status, 200);
    return response.json();
  };

  const voter = seed(14);
  const detail = await request(voter, "", "PUT", { score: 9 });
  assert.deepEqual([detail.tid, detail.myRating, detail.watched?.tid], [tid, 9, tid]);
  assert.equal(ratings.get(voter.uid, tid)?.s, 9);
  assert.equal(ratings.get(voter.uid, old), null);

  const viewer = seed(15);
  assert.deepEqual(await request(viewer, "/prompt-seen", "POST", { dismissed: false }), { ok: true });
  assert.equal(history.get(viewer.uid, tid)?.promptedCount, 1);

  const deleting = seed(16, old);
  const deleted = await request(deleting, "", "DELETE");
  assert.deepEqual([deleted.tid, deleted.myRating, deleted.watched?.tid], [tid, null, tid]);
});

test("alias promotions keep the latest vote across both indexes", () => {
  ratings.set("u_51", "magnet:47", 1, 200);
  ratings.set("u_51", "cid:m:merge", 9, 100);
  ratings.set("u_52", "magnet:47", 7, 300);
  linkAlias("magnet:47", "cid:m:merge");
  linkAlias("cid:m:merge", "tmdb:movie:47");
  assert.deepEqual([...ratings.all("u_51")], [["tmdb:movie:47", { s: 1, ca: 200, ua: 200 }]]);
  assert.equal(ratings.get("u_52", "magnet:47").s, 7);
  assert.deepEqual(ratings.serverRating("tmdb:movie:47"), { avg: 4, count: 2 });
});

test("watch lists calculate available years and rating totals before pagination", async t => {
  const user = findOrCreateUser({ id: 21, username: "Years" });
  const token = tokenFor(user.id);
  const series = "tmdb:tv:901";
  const old = "tmdb:movie:902";
  const recent = "tmdb:movie:903";
  const boundary = Date.UTC(2025, 11, 31, 23);
  const earlier = Date.UTC(2025, 0, 1);
  const later = Date.UTC(2026, 1, 1);
  snapshot(old, { name: "Shared title: first film" });
  snapshot(recent, { name: "Shared title: second film" });
  ratings.set(user.id, old, 3, earlier);
  ratings.set(user.id, series, 5, boundary);
  ratings.set(user.id, recent, 9, later);
  history.markWatched(user.id, old, { completed: true }, earlier);
  history.markWatched(user.id, series, { completed: true, s: 1, e: 2 }, boundary);
  t.mock.method(require("../src/services/library"), "getLibrary", async () => ({ data: { magnets: [] } }));
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));
  const request = url => fetch("http://127.0.0.1:" + server.address().port + url, {
    headers: { "X-Device-Token": token, "X-Suslik-Tz": "Europe/Moscow" }
  });
  const scores = await (await request("/api/ratings/me?year=2026&limit=1")).json();
  assert.deepEqual(scores.years, [2026, 2025]);
  assert.deepEqual([scores.count, scores.average, scores.total, scores.hasMore], [2, 7, 2, true]);
  assert.equal(scores.items[0].tid, recent);
  assert.deepEqual(scores.items[0].friendsRating, { avg: null, count: 0 });
  for (const [year, count, average] of [["", 2, 6], ["&year=2026", 1, 9]]) {
    const filtered = await (await request("/api/ratings/me?q=shared+title&limit=1" + year)).json();
    assert.deepEqual([filtered.count, filtered.average, filtered.total, filtered.items.length], [count, average, count, 1]);
  }
  const empty = await (await request("/api/ratings/me?q=no+matches")).json();
  assert.deepEqual([empty.count, empty.average, empty.total], [0, null, 0]);
  const watched = await (await request("/api/history?year=2026&limit=1")).json();
  assert.deepEqual(watched.years, [2026, 2025]);
  assert.equal(watched.total, 1);
  assert.equal(watched.items[0].tid, series);
  assert.deepEqual([watched.items[0].s, watched.items[0].e, watched.items[0].currentCompleted], [1, 2, true]);
  assert.equal(Object.hasOwn(watched.items[0], "episodes"), false);
  assert.equal((await request("/api/history?year=invalid")).status, 400);
  const ratedSeries = await (await request("/api/ratings/me?kind=tv")).json();
  assert.equal(ratedSeries.total, 1);
  assert.deepEqual([ratedSeries.items[0].s, ratedSeries.items[0].e], [1, 2]);
  assert.deepEqual(ratedSeries.items[0].friendsRating, { avg: null, count: 0 });
  for (const route of ["/api/history", "/api/ratings/me"]) {
    for (const invalid of ["limit=abc", "limit=-5", "limit=0", "limit=1.5", "offset=-10", "offset=", "offset=0&offset=1"])
      assert.equal((await request(route + "?" + invalid)).status, 400, invalid);
  }
});

test("the rating limit evicts the oldest vote from both indexes", () => {
  const uid = "u_8800";
  for (let id = 1; id <= 5001; id++) ratings.set(uid, "tmdb:movie:" + (88000 + id), 8, id);
  assert.equal(ratings.all(uid).size, 5000);
  assert.equal(ratings.get(uid, "tmdb:movie:88001"), null);
  assert.equal(ratings.serverRating("tmdb:movie:88001").count, 0);
  assert.equal(ratings.get(uid, "tmdb:movie:93001").s, 8);
});

test("history and ratings mutations share the 45 per minute Discord account limit", async t => {
  const user = findOrCreateUser({ id: 45, username: "Rate Limit" });
  const token = tokenFor(user.id);
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once("listening", resolve));

  const address = "http://127.0.0.1:" + server.address().port;
  const mutate = route => fetch(address + route, {
    method: "DELETE", headers: { "X-Device-Token": token }
  });
  for (let i = 0; i < 45; i++) {
    const route = i % 2 ? "/api/history/tmdb:movie:45" : "/api/ratings/tmdb:movie:45";
    const response = await mutate(route);
    assert.equal(response.status, 200);
    await response.json();
  }
  assert.equal((await mutate("/api/history")).status, 429);
  assert.equal((await mutate("/api/ratings/tmdb:movie:45")).status, 429);
});

"use strict";
// Заказ на настоящих hls, hls-store и order-search: заглушка episodeOf в orders.test.js скрыла, что файлы
// «Cyberpunk Edgerunners 2 - 03 [..].mkv» не считались сериями. Имена — из журнала воркера.

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-real-files-"));
process.env.DATA_DIR = tmpDir;
process.env.HLS_ENABLED = "true";
process.env.HLS_CDN_URL = "https://cdn.example.test";
process.env.HLS_SIGN_SECRET = "test-secret";
process.env.ORDER_TICKER = "false";
process.env.ORDER_LOOKUP_WAIT_MS = "2000";

const store = require("../src/services/hls-store");
const hls = require("../src/services/hls");
const orderSearch = require("../src/services/order-search");
const orders = require("../src/services/orders");

const OWNER = { id: "u_owner", name: "Owner", role: "admin" };

const CYBERPUNK_FILM = {
  type: "tv",
  id: 105248,
  title: "Киберпанк: Бегущие по краю",
  original: "Cyberpunk: Edgerunners",
  year: 2022,
  seasons: 2,
  titles: ["Киберпанк: Бегущие по краю 2", "Cyberpunk: Edgerunners II", "Cyberpunk: Edgerunners 2"],
  season_episodes: 10,
  runtime_min: 25
};

const SHOW2_FILM = {
  type: "tv",
  id: 999002,
  title: "Show 2",
  original: "Show 2",
  year: 2023,
  seasons: 3,
  season_episodes: 8,
  runtime_min: 40
};

function makeReady(adId, filePath, size = 500_000_000) {
  const id = hls.hlsId({ adId: String(adId), path: filePath, size });
  store.putAsset(id, {
    hls_id: id,
    profiles: { v1: { status: "ready" } },
    active_profile: "v1"
  });
  store.setAlias(String(adId), filePath, id, 0);
  assert.equal(hls.statusFor(adId, filePath).status, "ready"); // иначе отрицательные тесты проходят впустую
  return id;
}

function makeFiles(patternFn, count = 10) {
  const files = [];
  for (let i = 1; i <= count; i++) {
    const nn = String(i).padStart(2, "0");
    files.push({ path: patternFn(nn, i), size: 500_000_000 + i });
  }
  return files;
}

function setupScenario({
  film = CYBERPUNK_FILM,
  parsed = { kind: "tv", titles: ["Cyberpunk Edgerunners"], year: null, season: 2, episodes: null, audio: [], edition: null, hints: null, confidence: 0.9 },
  magnets = [],
  filesByAd = {},
  indexIds = [],
  onUpload = () => { throw new Error("upload should not be called"); },
  onFind = () => { throw new Error("orderSearch.find should not be called"); }
} = {}) {
  orders._setDeps({
    orderAi: {
      async parseQuery() {
        return { parsed, via: "rules" };
      },
      async nameFilm() {
        return null;
      }
    },
    tmdb: {
      async resolveFilm() {
        return { status: "one", film };
      },
      async filmById(type, id, opts = {}) {
        return { ...film, type, id, season: opts.season || 1 };
      }
    },
    tmdbIndex: {
      lookup() {
        return indexIds;
      },
      add() {},
      remove() {},
      startBackground() {},
      stopBackground() {}
    },
    alldebrid: {
      async magnets() {
        return magnets;
      },
      async files(adId) {
        return filesByAd[String(adId)] || null;
      },
      async upload(magnet) {
        return onUpload(magnet);
      },
      async remove() {}
    },
    orderSearch: {
      ...orderSearch,
      async find(...args) {
        return onFind(...args);
      }
    }
  });
}

function threeTorrentsData() {
  const magnets = [
    { id: "100", statusCode: 4, name: "Киберпанк Бегущие по краю. Сезон 2", hash: "a".repeat(40) },
    { id: "200", statusCode: 4, name: "Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]", hash: "b".repeat(40) },
    { id: "300", statusCode: 4, name: "Cyberpunk Edgerunners 2 [WEB-DL 1080p]", hash: "c".repeat(40) }
  ];
  const filesByAd = {
    "100": makeFiles(nn => `Киберпанк Бегущие по краю. Сезон 2/Киберпанк Бегущие по краю. Сезон 2. Серия ${nn}.mp4`),
    "200": makeFiles(nn => `Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]/Cyberpunk Edgerunners 2 - ${nn} [2160p WEB-DL DV HDR10].mkv`),
    "300": makeFiles(nn => `Cyberpunk Edgerunners 2 [WEB-DL 1080p]/Cyberpunk Edgerunners 2 - ${nn} [WEB-DL NF 1080p AVC DDP].mkv`)
  };
  return { magnets, filesByAd };
}

describe("orders + real hls / hls-store / order-search", () => {
  before(() => {
    store._reset();
    orders._reset();
  });

  after(() => {
    orders.stop();
    store._reset();
    orders._reset();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    store._reset();
    orders._reset();
  });

  it("1) три раздачи 2 сезона, в 300 готовы 1–4 → partial, available 1–4, missing 5–10, proposal.ad_id 300, submit ставит 5–10 без upload/find", async () => {
    const { magnets, filesByAd } = threeTorrentsData();
    for (let i = 0; i < 4; i++) {
      makeReady("300", filesByAd["300"][i].path, filesByAd["300"][i].size);
    }
    let uploadCalls = 0;
    let findCalls = 0;
    setupScenario({
      magnets,
      filesByAd,
      onUpload: () => { uploadCalls++; },
      onFind: () => { findCalls++; return { candidates: [], providers: [] }; }
    });

    const res = await orders.lookup({ query: "Киберпанк Бегущие по краю 2 сезон" }, OWNER);
    assert.equal(res.status, "partial");
    assert.deepEqual(res.available.map(a => a.episode), [1, 2, 3, 4]);
    assert.deepEqual(res.missing_episodes, [5, 6, 7, 8, 9, 10]);
    assert.equal(res.proposal.ad_id, "300");

    const sub = await orders.submit(res.order_id, {}, OWNER);
    assert.equal(sub.status, "encoding");
    assert.equal(uploadCalls, 0);
    assert.equal(findCalls, 0);

    const jobs = [...store.allJobs().values()];
    assert.equal(jobs.length, 6);
    assert.deepEqual(
      jobs.map(j => j.path).sort(),
      filesByAd["300"].slice(4).map(f => f.path).sort()
    );
    assert.ok(jobs.every(j => String(j.ad_id) === "300"));
  });

  it("2) season null и titles ['cyberpunk edgerunners 2'] → сезон заказа 2, тот же результат", async () => {
    const { magnets, filesByAd } = threeTorrentsData();
    for (let i = 0; i < 4; i++) {
      makeReady("300", filesByAd["300"][i].path, filesByAd["300"][i].size);
    }
    let uploadCalls = 0;
    let findCalls = 0;
    setupScenario({
      parsed: { kind: "tv", titles: ["cyberpunk edgerunners 2"], year: null, season: null, episodes: null, audio: [], edition: null, hints: null, confidence: 0.9 },
      magnets,
      filesByAd,
      onUpload: () => { uploadCalls++; },
      onFind: () => { findCalls++; return { candidates: [], providers: [] }; }
    });

    const res = await orders.lookup({ query: "cyberpunk edgerunners 2" }, OWNER);
    assert.equal(res.status, "partial");
    assert.deepEqual(res.available.map(a => a.episode), [1, 2, 3, 4]);
    assert.deepEqual(res.missing_episodes, [5, 6, 7, 8, 9, 10]);
    assert.equal(res.proposal.ad_id, "300");

    const order = orders._orders.get(res.order_id);
    assert.equal(order.want.season, 2);

    const sub = await orders.submit(res.order_id, {}, OWNER);
    assert.equal(sub.status, "encoding");
    assert.equal(uploadCalls, 0);
    assert.equal(findCalls, 0);
    assert.equal(store.allJobs().size, 6);
  });

  it("3) готовы 1–2 в раздаче 200 и 0 в остальных → proposal.ad_id 200, задания 3–10", async () => {
    const { magnets, filesByAd } = threeTorrentsData();
    for (let i = 0; i < 2; i++) {
      makeReady("200", filesByAd["200"][i].path, filesByAd["200"][i].size);
    }
    setupScenario({ magnets, filesByAd });

    const res = await orders.lookup({ query: "cyberpunk edgerunners 2" }, OWNER);
    assert.equal(res.status, "partial");
    assert.deepEqual(res.available.map(a => a.episode), [1, 2]);
    assert.deepEqual(res.missing_episodes, [3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(res.proposal.ad_id, "200");

    await orders.submit(res.order_id, {}, OWNER);
    const jobs = [...store.allJobs().values()];
    assert.equal(jobs.length, 8);
    assert.deepEqual(
      jobs.map(j => j.path).sort(),
      filesByAd["200"].slice(2).map(f => f.path).sort()
    );
    assert.ok(jobs.every(j => String(j.ad_id) === "200"));
  });

  it("4) имя с группой в скобках и точками '[Group] Cyberpunk.Edgerunners.2.-.03.mkv' распознаётся как серия 3", async () => {
    const f3 = "[Group] Cyberpunk.Edgerunners.2.-.03.mkv";
    const filesByAd = {
      "200": [
        { path: "[Group] Cyberpunk.Edgerunners.2.-.01.mkv", size: 500_000_001 },
        { path: "[Group] Cyberpunk.Edgerunners.2.-.02.mkv", size: 500_000_002 },
        { path: f3, size: 500_000_003 }
      ]
    };
    makeReady("200", f3, 500_000_003);
    setupScenario({
      magnets: [{ id: "200", statusCode: 4, name: "Cyberpunk Edgerunners 2", hash: "b".repeat(40) }],
      filesByAd,
      indexIds: ["200"],
      onFind: () => ({ candidates: [], providers: [] })
    });

    const res = await orders.lookup({ query: "cyberpunk edgerunners 2" }, OWNER);
    assert.deepEqual(res.available.map(a => a.episode), [3]);
  });

  it("5) диапазон, 1080p и другое название сериала НЕ распознаются как серия сезона 2 → available пуст", async () => {
    const badFiles = [
      { path: "Cyberpunk Edgerunners 2 - 01-02.mkv", size: 500_000_001 },
      { path: "Cyberpunk Edgerunners 2 - 1080p.mkv", size: 500_000_002 },
      { path: "Other Show 2 - 03.mkv", size: 500_000_003 }
    ];
    for (const f of badFiles) makeReady("200", f.path, f.size);
    setupScenario({
      magnets: [{ id: "200", statusCode: 4, name: "Cyberpunk Edgerunners 2", hash: "b".repeat(40) }],
      filesByAd: { "200": badFiles },
      indexIds: ["200"],
      onFind: () => ({ candidates: [], providers: [] })
    });

    const res = await orders.lookup({ query: "cyberpunk edgerunners 2" }, OWNER);
    assert.deepEqual(res.available, []);
  });

  it("6) файлы 'Cyberpunk Edgerunners 2 - NN' при заказе сезона 1 не считаются готовыми сериями 1 сезона", async () => {
    const files = makeFiles(nn => `Cyberpunk Edgerunners 2 - ${nn} [1080p].mkv`, 4);
    for (const f of files) makeReady("300", f.path, f.size);
    setupScenario({
      parsed: { kind: "tv", titles: ["Cyberpunk Edgerunners"], year: null, season: 1, episodes: null, audio: [], edition: null, hints: null, confidence: 0.9 },
      magnets: [{ id: "300", statusCode: 4, name: "Cyberpunk Edgerunners 2", hash: "c".repeat(40) }],
      filesByAd: { "300": files },
      indexIds: ["300"],
      onFind: () => ({ candidates: [], providers: [] })
    });

    const res = await orders.lookup({ query: "Cyberpunk Edgerunners 1 сезон" }, OWNER);
    assert.deepEqual(res.available, []);
  });

  it("7) сериал с собственным названием 'Show 2' (seasons 3), запрос titles ['Show 2'] season null → остаётся сезоном 1", async () => {
    setupScenario({
      film: SHOW2_FILM,
      parsed: { kind: "tv", titles: ["Show 2"], year: null, season: null, episodes: null, audio: [], edition: null, hints: null, confidence: 0.9 },
      magnets: [],
      filesByAd: {},
      indexIds: [],
      onFind: () => ({ candidates: [], providers: [] })
    });

    const res = await orders.lookup({ query: "Show 2" }, OWNER);
    const order = orders._orders.get(res.order_id);
    assert.equal(order.want.season, 1);
  });
});

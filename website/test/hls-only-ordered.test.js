"use strict";
// На CDN — только заказанное: набор из 1 и 2 сезона при заказе второго раньше кодировался целиком (onLibrary).

const { describe, it, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hls-only-ordered-"));
process.env.DATA_DIR = tmpDir;
process.env.HLS_ENABLED = "true";
process.env.HLS_CDN_URL = "https://cdn.example.test";
process.env.HLS_SIGN_SECRET = "test-secret";
process.env.ORDER_TICKER = "false";
process.env.ORDER_LOOKUP_WAIT_MS = "2000";

const config = require("../src/config");
const store = require("../src/services/hls-store");
const hls = require("../src/services/hls");
const orderSearch = require("../src/services/order-search");
const orders = require("../src/services/orders");

const OWNER = { id: "u_owner", name: "Owner", role: "admin" };

function makeFiles(prefix, count = 3) {
  const files = [];
  for (let i = 1; i <= count; i++) {
    const nn = String(i).padStart(2, "0");
    files.push({
      path: `${prefix}/ep${nn}.mkv`,
      type: "file",
      size: 500_000_000 + i
    });
  }
  return files;
}

function makeSeasonPackFiles() {
  const files = [];
  for (let s = 1; s <= 2; s++) {
    const ss = String(s).padStart(2, "0");
    for (let e = 1; e <= 10; e++) {
      const ee = String(e).padStart(2, "0");
      files.push({
        path: `Show/S${ss}/Show.S${ss}E${ee}.mkv`,
        type: "file",
        size: 600_000_000 + s * 100 + e
      });
    }
  }
  return files;
}

describe("hls: HLS_ENCODE_NEW === false (по умолчанию)", () => {
  beforeEach(() => {
    hls._reset();
    orders._reset();
  });

  after(() => {
    orders._reset();
    hls._reset();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1) новая готовая раздача из 3 видео → store.allJobs().size === 0, onLibrary вернул 0", () => {
    const adId = "1001";
    const hash = "1".repeat(40);
    const files = makeFiles("MoviePack", 3);

    assert.equal(hls.onLibrary([{ id: adId, statusCode: 1, files: [] }]), 0);
    const added = hls.onLibrary([{ id: adId, statusCode: 4, hash, files }]);

    assert.equal(added, 0);
    assert.equal(store.allJobs().size, 0);
  });

  it("2) заказ 2 сезона из пака 1+2 сезона → после onLibrary в очереди ровно 10 заданий и все пути S02", async () => {
    const adId = "1002";
    const hash = "2".repeat(40);
    const files = makeSeasonPackFiles();
    const totalSize = files.reduce((sum, f) => sum + f.size, 0);

    let uploaded = false;
    orders._setDeps({
      orderAi: {
        async parseQuery() {
          return {
            parsed: {
              kind: "tv",
              titles: ["Show"],
              year: 2023,
              season: 2,
              episodes: null,
              audio: [],
              edition: null,
              hints: null,
              confidence: 0.95
            },
            via: "rules"
          };
        },
        async nameFilm() {
          return null;
        }
      },
      tmdb: {
        async resolveFilm() {
          return {
            status: "one",
            film: {
              type: "tv",
              id: 777001,
              title: "Show",
              original: "Show",
              year: 2023,
              seasons: 2,
              season_episodes: 10,
              runtime_min: 45
            }
          };
        },
        async filmById(type, id, opts = {}) {
          return {
            type,
            id,
            title: "Show",
            original: "Show",
            year: 2023,
            seasons: 2,
            season: opts.season || 1,
            season_episodes: 10,
            runtime_min: 45
          };
        }
      },
      tmdbIndex: {
        lookup() {
          return [];
        },
        add() {},
        remove() {},
        startBackground() {},
        stopBackground() {}
      },
      alldebrid: {
        async magnets() {
          return uploaded ? [{ id: adId, statusCode: 4, name: "Show S01-S02", hash, size: totalSize }] : [];
        },
        async files(id) {
          return String(id) === adId ? files : null;
        },
        async upload() {
          uploaded = true;
          return { id: adId, ready: true, hash, size: totalSize };
        },
        async remove() {}
      },
      orderSearch: {
        ...orderSearch,
        async find() {
          return {
            providers: [],
            rejected: [],
            candidates: [
              {
                key: hash,
                infoHash: hash,
                title: "Show S01-S02 1080p",
                magnet: `magnet:?xt=urn:btih:${hash}`,
                size: totalSize,
                seeders: 50,
                tracker: "test"
              }
            ]
          };
        }
      }
    });

    hls.onLibrary([{ id: adId, statusCode: 1, files: [] }]);

    const looked = await orders.lookup({ query: "Show 2 сезон" }, OWNER);
    await orders._wait(looked.order_id);
    assert.ok(looked.proposal, "ожидался кандидат от orderSearch.find");

    await orders.submit(looked.order_id, {}, OWNER);

    hls.onLibrary([{ id: adId, statusCode: 4, hash, files }]);

    const jobs = [...store.allJobs().values()];
    assert.equal(jobs.length, 10);
    assert.ok(jobs.every(j => /\/S02\/Show\.S02E\d{2}\.mkv$/.test(j.path)));
  });

  it("3) та же раздача с другим ad_id, тем же hash/path/size и готовым ассетом → заданий 0, statusFor === 'ready'", () => {
    const newAdId = "1003";
    const hash = "3".repeat(40);
    const filePath = "Movie/Movie.2024.1080p.mkv";
    const size = 1_500_000_000;
    const id = hls.hlsId({ hash, adId: "999", path: filePath, size });

    store.putAsset(id, {
      hls_id: id,
      profiles: { v1: { status: "ready" } },
      active_profile: "v1"
    });

    hls.onLibrary([{ id: newAdId, statusCode: 1, files: [] }]);
    hls.onLibrary([{ id: newAdId, statusCode: 4, hash, files: [{ path: filePath, type: "file", size }] }]);

    assert.equal(store.allJobs().size, 0);
    assert.equal(hls.statusFor(newAdId, filePath).status, "ready");
  });

  it("4) готова только v1-copy с avc1.640028 (active_profile 'v1-copy') → алиас появился, но задания v1 НЕТ", () => {
    const newAdId = "1004";
    const hash = "4".repeat(40);
    const filePath = "Movie/OldCopy.mkv";
    const size = 1_200_000_000;
    const id = hls.hlsId({ hash, adId: "998", path: filePath, size });

    store.putAsset(id, {
      hls_id: id,
      profiles: {
        "v1-copy": {
          status: "ready",
          manifest: {
            video: [{ dir: "720p", codec: "avc1.640028", bandwidth: 2_500_000 }]
          }
        }
      },
      active_profile: "v1-copy"
    });

    hls.onLibrary([{ id: newAdId, statusCode: 1, files: [] }]);
    hls.onLibrary([{ id: newAdId, statusCode: 4, hash, files: [{ path: filePath, type: "file", size }] }]);

    assert.equal(store.getAlias(newAdId, filePath)?.hls_id, id);
    assert.equal(store.allJobs().size, 0);
  });

  it("5) ассет с этим hls_id есть, но весь в pending_delete и active_profile null → заданий 0 и statusFor не ready", () => {
    const newAdId = "1005";
    const hash = "5".repeat(40);
    const filePath = "Movie/Deleting.mkv";
    const size = 1_300_000_000;
    const id = hls.hlsId({ hash, adId: "997", path: filePath, size });

    store.putAsset(id, {
      hls_id: id,
      profiles: { v1: { status: "ready" } },
      active_profile: null,
      pending_delete: ["v1"]
    });

    hls.onLibrary([{ id: newAdId, statusCode: 1, files: [] }]);
    hls.onLibrary([{ id: newAdId, statusCode: 4, hash, files: [{ path: filePath, type: "file", size }] }]);

    assert.equal(store.allJobs().size, 0);
    assert.notEqual(hls.statusFor(newAdId, filePath).status, "ready");
  });

  it("6) config.HLS_ENCODE_NEW = true → новая раздача из 3 видео даёт 3 задания с priority 2", t => {
    const prev = config.HLS_ENCODE_NEW;
    config.HLS_ENCODE_NEW = true;
    t.after(() => {
      config.HLS_ENCODE_NEW = prev;
    });

    const adId = "1006";
    const hash = "6".repeat(40);
    const files = makeFiles("NewPack", 3);

    hls.onLibrary([{ id: adId, statusCode: 1, files: [] }]);
    const added = hls.onLibrary([{ id: adId, statusCode: 4, hash, files }]);

    assert.equal(added, 3);
    const jobs = [...store.allJobs().values()];
    assert.equal(jobs.length, 3);
    assert.ok(jobs.every(j => j.priority === 2));
  });
});

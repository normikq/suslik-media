"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Изолированное окружение до загрузки модулей приложения
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-orders-test-"));
process.env.ORDER_TICKER = "false";
process.env.AUTO_CLEAN = "false";
process.env.SESSION_SECRET = "test-session-secret";
process.env.ORDER_LOOKUP_WAIT_MS = "200";

const config = require("../src/config");
const orders = require("../src/services/orders");
const cleanup = require("../src/services/cleanup");

const owner = { id: "u_1", role: "admin", name: "Владелец" };
const admin2 = { id: "u_2", role: "admin" };
const user = { id: "u_3", role: "allow", name: "Гость" };
const user2 = { id: "u_4", role: "allow" };

const origConfig = {
  OWNER_USER_ID: config.OWNER_USER_ID,
  ORDER_DAY_MAX: config.ORDER_DAY_MAX,
  ORDER_ACTIVE_MAX: config.ORDER_ACTIVE_MAX,
  ORDER_QUEUE_MAX: config.ORDER_QUEUE_MAX
};

test.beforeEach(() => {
  config.OWNER_USER_ID = "u_1";
  config.ORDER_ACTIVE_MAX = 5;
  config.ORDER_DAY_MAX = 10;
  config.ORDER_QUEUE_MAX = 20;
});

test.after(() => {
  config.OWNER_USER_ID = origConfig.OWNER_USER_ID;
  config.ORDER_DAY_MAX = origConfig.ORDER_DAY_MAX;
  config.ORDER_ACTIVE_MAX = origConfig.ORDER_ACTIVE_MAX;
  config.ORDER_QUEUE_MAX = origConfig.ORDER_QUEUE_MAX;
});

function makeCandidate(i) {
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
    reasons: [],
    label: "x"
  };
}

function setup(opts = {}) {
  orders._reset();

  const film = opts.tv
    ? {
        type: "tv",
        id: 95396,
        title: "Сериал",
        original: "Show",
        year: 2022,
        runtime_min: 50,
        director: null,
        directors: [],
        poster: null,
        overview: null,
        season: 1,
        season_episodes: 6
      }
    : {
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
      };

  const candidates = [makeCandidate(0), makeCandidate(1), makeCandidate(2)];

  const ctx = {
    clock: 1_800_000_000_000,
    film,
    candidates,
    findResult: {
      candidates,
      rejected: [],
      providers: [{ name: "rutracker", ok: true, count: 3, error: null, ms: 5 }],
      tookMs: 5,
      allFailed: false
    },
    findCalls: [],
    uploads: [],
    nextId: 1000,
    uploadImpl: async () => ({ id: ctx.nextId++, ready: false }),
    filesById: {},
    removed: [],
    magnets: [],
    statuses: {},
    enq: [],
    cancelled: [],
    jobs: {},
    index: new Map()
  };

  orders._setDeps({
    orderAi: {
      parseQuery: async t => ({
        parsed: {
          kind: ctx.film.type === "tv" ? "series" : "movie",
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
      resolveFilm: async () => ({ status: "one", film: { ...ctx.film } }),
      filmById: async () => ({ ...ctx.film })
    },
    tmdbIndex: {
      lookup: (type, id) => ctx.index.get(type + ":" + id) || [],
      add() {},
      remove() {},
      startBackground() {},
      stopBackground() {}
    },
    orderSearch: {
      find: async (f, want) => {
        ctx.findCalls.push({ film: f, want });
        return ctx.findResult;
      },
      reasonText: () => "причина"
    },
    alldebrid: {
      upload: async m => {
        ctx.uploads.push(m);
        return ctx.uploadImpl(m);
      },
      files: async id => ctx.filesById[id] ?? null,
      remove: async id => {
        ctx.removed.push(String(id));
      },
      magnets: async () => ctx.magnets
    },
    hls: {
      videoFiles: f => f.filter(x => /\.mkv$/.test(x.path)),
      episodeOf: p => {
        const m = /S(\d+)E(\d+)/i.exec(p);
        return m ? "S" + m[1].padStart(2, "0") + "E" + m[2].padStart(2, "0") : null;
      },
      statusFor: (a, p) => ctx.statuses[a + "|" + p] || { status: "none", hls_id: null },
      enqueue: o => {
        ctx.enq.push(o);
        return { job: { hls_id: "h" + ctx.enq.length } };
      },
      cancelJob: id => {
        ctx.cancelled.push(id);
      }
    },
    hlsStore: {
      allJobs: () => new Map(),
      jobForFile: (a, p) => ctx.jobs[a + "|" + p] || null,
      getAsset: () => null
    },
    now: () => ctx.clock
  });

  return ctx;
}

function ready(ctx, adId, files) {
  ctx.magnets = [{ id: adId, statusCode: 4, downloaded: 8e9, size: 8e9, hash: null }];
  ctx.filesById[adId] = files;
}

const order = id => orders._orders.get(id);

async function proposed(ctx, u, q = "бьютифул") {
  const r = await orders.lookup({ query: q }, u);
  await orders._wait(r.order_id);
  return r;
}

// (a) полный цикл заказа обычным пользователем
test("полный цикл заказа пользователем: поиск, одобрение, скачивание, кодирование, готово", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  assert.equal(r.status, "proposed");
  assert.ok(r.order_id);
  assert.equal(r.proposal.title, "Release 0");
  assert.equal(r.alternatives.length, 2);

  const id = r.order_id;
  const s = await orders.submit(id, {}, user);
  assert.equal(s.status, "awaiting_approval");

  await orders.approve(id, owner);
  assert.equal(order(id).status, "downloading");
  assert.equal(ctx.uploads[0], ctx.candidates[0].magnet);
  assert.equal(ctx.enq.length, 0);
  assert.equal(order(id).ad_id, "1000");

  ctx.magnets = [{ id: 1000, statusCode: 1, downloaded: 4e9, size: 8e9 }];
  await orders.tick();
  assert.equal(order(id).status, "downloading");
  assert.ok(order(id).status_text.includes("Качается раздача"));

  ready(ctx, 1000, [{ path: "Biutiful.2010.mkv", size: 8e9 }, { path: "extra.mkv", size: 1e6 }]);
  await orders.tick();
  assert.equal(order(id).status, "encoding");
  assert.equal(ctx.enq.length, 1);
  assert.equal(ctx.enq[0].path, "Biutiful.2010.mkv");
  assert.equal(ctx.enq[0].priority, 1);

  ctx.statuses["1000|Biutiful.2010.mkv"] = { status: "ready", hls_id: "h1" };
  await orders.tick();
  assert.equal(order(id).status, "ready");
  assert.equal(orders.list(user).unseen_ready, 1);

  orders.seen(id, user);
  assert.equal(orders.list(user).unseen_ready, 0);
  assert.equal(orders.list(user).orders[0].ready[0].path, "Biutiful.2010.mkv");
});

// (b) заказ владельца без одобрения и сразу с готовой раздачей
test("заказ владельцем проходит без одобрения и с приоритетом 0", async () => {
  const ctx = setup();
  ctx.uploadImpl = async () => ({ id: 2000, ready: true });
  ctx.filesById[2000] = [{ path: "Biutiful.mkv", size: 8e9 }];

  const r = await proposed(ctx, owner);
  const s = await orders.submit(r.order_id, {}, owner);
  assert.equal(s.status, "encoding");
  assert.equal(order(r.order_id).approved_by, "u_1");
  assert.equal(ctx.enq[0].priority, 0);
});

// (c) правило владельца по OWNER_USER_ID
test("OWNER_USER_ID определяет необходимость одобрения для админов", async () => {
  const ctx = setup();
  config.OWNER_USER_ID = "";
  assert.equal(orders.isOwner(admin2), true);

  const r1 = await proposed(ctx, admin2);
  const s1 = await orders.submit(r1.order_id, {}, admin2);
  assert.equal(s1.status, "downloading");

  config.OWNER_USER_ID = "u_1";
  assert.equal(orders.isOwner(admin2), false);
  ctx.film = { ...ctx.film, id: 1001, title: "Другой фильм" }; // иначе — тот же заказ (объединение)

  const r2 = await proposed(ctx, admin2);
  const s2 = await orders.submit(r2.order_id, {}, admin2);
  assert.equal(s2.status, "awaiting_approval");
});

// (d) объединение одинаковых заказов (watchers)
test("повторный заказ того же фильма другим пользователем добавляет наблюдателя", async () => {
  const ctx = setup();
  const r1 = await proposed(ctx, user);
  const id = r1.order_id;
  await orders.submit(id, {}, user);

  const r2 = await orders.lookup({ query: "бьютифул" }, user2);
  assert.equal(r2.existing, true);
  assert.equal(r2.order_id, id);

  const s2 = await orders.submit(r2.order_id, {}, user2);
  assert.equal(s2.watcher, true);
  assert.equal(orders.get(id, user2).watcher, true);
  assert.equal(orders.list(user2).orders.some(o => o.id === id), true);

  await assert.rejects(orders.cancel(id, user2), e => e.status === 403);
});

// (e) сериал с частично готовыми сериями
test("сериал: дозаказ только недостающих серий и приоритеты кодирования", async () => {
  const ctx = setup({ tv: true });
  ctx.index.set("tv:95396", ["500"]);
  ctx.filesById["500"] = [1, 2, 3, 4].map(n => ({ path: `Show.S01E0${n}.mkv`, size: 1e9 }));
  for (const n of [1, 2, 3, 4]) {
    ctx.statuses[`500|Show.S01E0${n}.mkv`] = { status: "ready", hls_id: "r" + n };
  }

  const r = await proposed(ctx, user, "сериал");
  assert.equal(r.status, "partial");
  assert.deepEqual(r.missing_episodes, [5, 6]);
  assert.equal(r.available.length, 4);
  assert.deepEqual(ctx.findCalls[0].want.episodes, [5, 6]);

  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);

  ready(ctx, 1000, [1, 2, 3, 4, 5, 6].map(n => ({ path: `New.S01E0${n}.mkv`, size: 1e9 })));
  await orders.tick();

  assert.equal(order(r.order_id).status, "encoding");
  assert.deepEqual(ctx.enq.map(e => e.path), ["New.S01E05.mkv", "New.S01E06.mkv"]);
  assert.deepEqual(ctx.enq.map(e => e.priority), [1, 2]);
  assert.equal(order(r.order_id).status_text, "Кодируется 0 из 2 серий");
});

// (f) защита раздач от автоочистки
test("protectedAdIds защищает активные раздачи от cleanup и снимает защиту после ready", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  const id = r.order_id;
  await orders.submit(id, {}, user);
  await orders.approve(id, owner);

  const ids = orders.protectedAdIds();
  assert.equal(ids.has("1000"), true);

  // первая встреча раздач — отсчёт простоя с этого момента
  cleanup.pickForCleanup([{ id: 1000 }, { id: 999 }], Date.now(), { protected: ids, idleDays: 10, maxItems: 800 });
  const picked = cleanup
    .pickForCleanup([{ id: 1000 }, { id: 999 }], Date.now() + 100 * 86400000, {
      protected: ids,
      idleDays: 10,
      maxItems: 800
    })
    .map(x => x.id);
  assert.equal(picked.includes(1000), false);
  assert.equal(picked.includes(999), true);

  ready(ctx, 1000, [{ path: "F.mkv", size: 8e9 }]);
  await orders.tick();
  ctx.statuses["1000|F.mkv"] = { status: "ready", hls_id: "h1" };
  await orders.tick();

  assert.equal(order(id).status, "ready");
  assert.equal(orders.protectedAdIds().has("1000"), false);
});

// (g1) отмена в downloading
test("отмена заказа в состоянии downloading удаляет раздачу из AllDebrid", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);

  await orders.cancel(r.order_id, user);
  assert.deepEqual(ctx.removed, ["1000"]);
  assert.equal(order(r.order_id).status, "cancelled");
});

// (g2) отмена в awaiting_approval
test("отмена заказа в awaiting_approval не трогает AllDebrid", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);

  await orders.cancel(r.order_id, user);
  assert.deepEqual(ctx.removed, []);
});

// (g3) отмена в encoding
test("отмена в encoding снимает задания из очереди и удаляет раздачу после завершения кодирования", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  const id = r.order_id;
  await orders.submit(id, {}, user);
  await orders.approve(id, owner);

  ready(ctx, 1000, [{ path: "Biutiful.2010.mkv", size: 8e9 }]);
  await orders.tick();

  ctx.jobs["1000|Biutiful.2010.mkv"] = { job_id: "j1", state: "queued" };
  await orders.cancel(id, user);
  assert.equal(ctx.cancelled.includes("j1"), true);
  assert.deepEqual(ctx.removed, []);

  delete ctx.jobs["1000|Biutiful.2010.mkv"];
  await orders.tick();
  assert.deepEqual(ctx.removed, ["1000"]);
});

test("отмена в encoding останавливает и идущее кодирование", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);
  ready(ctx, 1000, [{ path: "Biutiful.2010.mkv", size: 8e9 }]);
  await orders.tick();
  ctx.jobs["1000|Biutiful.2010.mkv"] = { job_id: "j2", state: "running" };
  await orders.cancel(r.order_id, user);
  assert.deepEqual(ctx.cancelled, ["j2"]);
  assert.equal(order(r.order_id).status, "cancelled");
});

test("снято в админке: заказ не ставит задание снова и завершается с понятной причиной", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  const id = r.order_id;
  await orders.submit(id, {}, user);
  await orders.approve(id, owner);
  ready(ctx, 1000, [{ path: "Biutiful.2010.mkv", size: 8e9 }]);
  await orders.tick();
  assert.equal(order(id).status, "encoding");
  const before = ctx.enq.length;
  // админка сняла задание: события нет у чужих раздач, своё помечает файл
  orders._onJobRemoved({ ad_id: "999", path: "Biutiful.2010.mkv" });
  assert.equal(order(id).status, "encoding");
  orders._onJobRemoved({ ad_id: "1000", path: "Biutiful.2010.mkv" });
  ctx.clock += 10 * 60 * 1000;
  await orders.tick();
  await orders.tick();
  assert.equal(ctx.enq.length, before, "задание не поставлено снова");
  assert.equal(order(id).status, "failed");
  assert.equal(order(id).error.reason, "кодирование снято в админке");
});

test("потерянное задание (не снятое в админке) по-прежнему ставится снова", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);
  ready(ctx, 1000, [{ path: "Biutiful.2010.mkv", size: 8e9 }]);
  await orders.tick();
  const before = ctx.enq.length;
  ctx.clock += 10 * 60 * 1000;
  await orders.tick();
  assert.equal(ctx.enq.length, before + 1);
  assert.equal(order(r.order_id).status, "encoding");
});

// (g4) отмена раздачи, уже бывшей в медиатеке
test("отмена не удаляет раздачу, если она уже была в медиатеке (in_library)", async () => {
  const ctx = setup();
  ctx.candidates[0].in_library = true;
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);

  await orders.cancel(r.order_id, user);
  assert.deepEqual(ctx.removed, []);
});

// (g5) загрузка: живая раздача не снимается, мёртвая — снимается с настоящей причиной
async function downloadingOrder({ single = false } = {}) {
  const ctx = setup();
  if (single) ctx.candidates.length = 1; // других версий нет
  const r = await proposed(ctx, owner);
  await orders.submit(r.order_id, {}, owner);
  assert.equal(order(r.order_id).status, "downloading");
  return { ctx, id: r.order_id };
}
const MIN_MS = 60 * 1000;

test("загрузка: раздачи нет в списке сразу после добавления — заказ ждёт, а не отменяется", async () => {
  const { ctx, id } = await downloadingOrder();
  ctx.magnets = []; // список ещё старый
  for (let i = 0; i < 4; i++) {
    ctx.clock += MIN_MS;
    await orders.tick();
    assert.equal(order(id).status, "downloading", `опрос ${i + 1}`);
  }
  ctx.magnets = [{ id: 1000, statusCode: 1, downloaded: 1e9, size: 8e9 }];
  ctx.clock += MIN_MS;
  await orders.tick();
  assert.equal(order(id).status, "downloading");
});

test("загрузка: раздача правда пропала — отмена с причиной «пропала из облака»", async () => {
  const { ctx, id } = await downloadingOrder({ single: true });
  ctx.magnets = [];
  for (let i = 0; i < 8; i++) {
    ctx.clock += MIN_MS;
    await orders.tick();
  }
  assert.equal(order(id).status, "failed");
  assert.equal(order(id).error.reason, "Раздача пропала из облака");
});

test("загрузка: качается дольше 3 часов, но успевает — не отменяется; стоит 30 минут — отменяется", async () => {
  const { ctx, id } = await downloadingOrder({ single: true });
  const size = 300e9;
  let got = 0;
  for (let m = 0; m <= 4 * 60; m += 5) { // 4 часа по 18 МБ/с: 300 ГБ качаются ~4,6 ч
    got = Math.min(size, got + 18e6 * 300);
    ctx.magnets = [{ id: 1000, statusCode: 1, downloaded: got, size }];
    ctx.clock += 5 * MIN_MS;
    await orders.tick();
    assert.equal(order(id).status, "downloading", `минута ${m}`);
  }
  ctx.clock += 31 * MIN_MS;
  await orders.tick();
  assert.equal(order(id).status, "failed");
  assert.match(order(id).error.reason, /не качается 3\d мин/);
});

test("загрузка: AllDebrid упаковывает (статус 2–3) час без роста байт — заказ ждёт", async () => {
  const { ctx, id } = await downloadingOrder();
  ctx.magnets = [{ id: 1000, statusCode: 1, downloaded: 8e9, size: 8e9 }];
  await orders.tick();
  ctx.magnets = [{ id: 1000, statusCode: 3, downloaded: 8e9, size: 8e9 }];
  for (let i = 0; i < 12; i++) {
    ctx.clock += 5 * MIN_MS;
    await orders.tick();
  }
  assert.equal(order(id).status, "downloading");
});

test("загрузка: ошибка AllDebrid — причина его словами", async () => {
  const { ctx, id } = await downloadingOrder({ single: true });
  ctx.magnets = [{ id: 1000, statusCode: 7, status: "Upload fail", downloaded: 0, size: 8e9 }];
  ctx.clock += MIN_MS;
  await orders.tick();
  assert.equal(order(id).status, "failed");
  assert.equal(order(id).error.reason, "AllDebrid: Upload fail");
});

// (e1) версия фильма: медиатека, готовое и повторные заказы сверяют её, как трекеры
test("версия: «режиссёрская» не берёт обычную из медиатеки, а Extended с трекера подходит", async () => {
  const ctx = setup();
  const { parseReleaseTitle, matchFilm, scoreCandidate, editionFits, editionOfName } = require("../src/services/order-search");
  const film = { type: "movie", id: 120, title: "Властелин колец: Братство кольца", original: "The Lord of the Rings: The Fellowship of the Ring", year: 2001, runtime_min: 178, directors: [] };
  const lotr = "The Lord of the Rings The Fellowship of the Ring (2001) BDRip 2160p-NVENC 10 bit [HDR].mkv";
  ctx.magnets = [{ id: 900, statusCode: 4, name: lotr, hash: "9".repeat(40) }];
  ctx.filesById[900] = [{ path: lotr, size: 3e10 }];
  ctx.statuses["900|" + lotr] = { status: "ready", hls_id: "h900" };
  ctx.index.set("movie:120", ["900"]);
  const ext = { ...makeCandidate(5), title: "Властелин колец: Братство кольца / The Lord of the Rings (2001) BDRip 1080p Extended Edition | Дубляж", size: 2e10 };
  ctx.findResult = { ...ctx.findResult, candidates: [ext] };
  orders._setDeps({
    orderSearch: { parseReleaseTitle, matchFilm, scoreCandidate, editionFits, editionOfName, find: async (f, w) => { ctx.findCalls.push({ film: f, want: w }); return ctx.findResult; }, reasonText: () => "" },
    orderAi: { parseQuery: async () => ({ parsed: { kind: "movie", titles: ["властелин колец"], year: 2001, audio: [], edition: "режиссёрская", confidence: 1 }, via: "rules" }), nameFilm: async () => null },
    tmdb: { resolveFilm: async () => ({ status: "one", film }), filmById: async () => film }
  });
  const r = await orders.lookup({ query: "властелин колец 2001 режиссерская версия" }, owner);
  await orders._wait(r.order_id);
  assert.notEqual(r.status, "ready", "обычная версия не считается готовой режиссёрской");
  const o = orders._orders.get(r.order_id);
  assert.ok(!o.candidates.some(c => c.in_library), "обычная из медиатеки не предлагается");
  assert.equal(ctx.findCalls.length, 1, "ищется на трекерах");

  // Extended с трекера проходит правило версии, «театральная» — нет
  const want = { edition: "режиссёрская" };
  const sc = t => scoreCandidate({ title: t, size: 2e10, seeders: 10 }, film, want, undefined, { maxGb: 40 });
  assert.equal(sc(ext.title).rejected, null);
  assert.match(sc("Властелин колец: Братство кольца / The Lord of the Rings (2001) BDRip 1080p Theatrical | Дубляж").rejected, /не та версия/);

  // без версии в запросе обычная из медиатеки — готова, и заказ версии с ней не сливается
  orders._setDeps({ orderAi: { parseQuery: async () => ({ parsed: { kind: "movie", titles: ["властелин колец"], year: 2001, audio: [], edition: null, confidence: 1 }, via: "rules" }), nameFilm: async () => null } });
  assert.equal((await orders.lookup({ query: "властелин колец 2001" }, owner)).status, "ready");
});

// (e2) раздача медиатеки — не преимущество: тяжёлая 4K Dolby Vision из медиатеки не перебивает 1080p с трекера
test("медиатека: 4K Dolby Vision из облака оценивается наравне с трекерами и уступает 1080p; чужое название не мешает", async () => {
  const ctx = setup();
  const S = require("../src/services/order-search");
  const film = { type: "movie", id: 120, title: "Властелин колец: Братство кольца", original: "The Lord of the Rings: The Fellowship of the Ring", year: 2001, runtime_min: 178, directors: [] };
  const dv = "LOTR the Fellowship of the Ring (2001) 2160p UHD BluRay DV HDR10 HEVC.mkv";
  ctx.magnets = [{ id: 900, statusCode: 4, name: dv, hash: "9".repeat(40) }];
  ctx.filesById[900] = [{ path: dv, size: 38e9 }];
  ctx.index.set("movie:120", ["900"]);
  const hd = { ...makeCandidate(5), title: "Властелин колец: Братство кольца / The Lord of the Rings (2001) BDRip 1080p | Дубляж", size: 16e9, score: 0 };
  hd.score = S.scoreCandidate(hd, film, {}, undefined, { maxGb: 40 }).score;
  ctx.findResult = { ...ctx.findResult, candidates: [hd] };
  orders._setDeps({
    orderSearch: { ...S, find: async (f, w) => { ctx.findCalls.push({ film: f, want: w }); return ctx.findResult; } },
    orderAi: { parseQuery: async () => ({ parsed: { kind: "movie", titles: ["властелин колец"], year: 2001, audio: [], edition: null, confidence: 1 }, via: "rules" }), nameFilm: async () => null },
    tmdb: { resolveFilm: async () => ({ status: "one", film }), filmById: async () => film }
  });
  const r = await orders.lookup({ query: "властелин колец 2001" }, owner);
  await orders._wait(r.order_id);
  const o = orders._orders.get(r.order_id);
  assert.equal(ctx.findCalls.length, 1, "трекеры спрашиваются, даже если фильм есть в облаке");
  assert.equal(o.candidates[0].title, hd.title, o.candidates.map(c => c.title + " " + c.score).join("; "));
  const lib = o.candidates.find(c => c.tracker === "library");
  assert.ok(lib, "раздача медиатеки с другим названием осталась вариантом");
  assert.ok(lib.score < o.candidates[0].score);
});

// (h1) истечение срока обычного предложения
test("предложение без оформления удаляется через 30 минут", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  ctx.clock += 31 * 60 * 1000;
  await orders.tick();

  assert.throws(() => orders.get(r.order_id, user), e => e.status === 404);
});

// (h2) ожидание появления раздачи (waiting_release)
test("waiting_release: повторный поиск, нахождение раздачи и истечение срока 7 дней", async () => {
  const ctx = setup();
  ctx.findResult = { candidates: [], rejected: [], providers: [], tookMs: 1, allFailed: false };

  const r = await proposed(ctx, user);
  assert.equal(r.status, "not_found");
  const id = r.order_id;

  const s = await orders.submit(id, {}, user);
  assert.equal(s.status, "waiting_release");

  ctx.clock += 86400000 + 1000;
  ctx.findResult = { candidates: ctx.candidates, rejected: [], providers: [], tookMs: 1, allFailed: false };
  await orders.tick();
  await orders._wait(id);
  assert.equal(order(id).status, "proposed");

  ctx.clock += 86400000;
  await orders.tick();
  assert.equal(order(id).status, "proposed");

  ctx.clock += 8 * 86400000;
  await orders.tick();
  assert.equal(order(id).status, "cancelled");
});

// (h3) повтор поиска при search_failed
test("search_failed: повторный поиск запускается по расписанию", async () => {
  const ctx = setup();
  ctx.findResult = {
    candidates: [],
    rejected: [],
    providers: [{ name: "rutracker", ok: false, count: 0, error: "timeout" }],
    tookMs: 1,
    allFailed: true
  };

  const r = await proposed(ctx, user);
  assert.equal(r.status, "search_failed");
  assert.equal(ctx.findCalls.length, 1);

  ctx.clock += 11 * 60 * 1000;
  await orders.tick();
  await orders._wait(r.order_id);
  assert.equal(ctx.findCalls.length, 2);
});

// (i) ограничения на количество заказов и размер очереди
test("лимиты активных заказов и очереди действуют для пользователей и не ограничивают владельца", async () => {
  const ctx = setup();
  config.ORDER_ACTIVE_MAX = 1;

  const r1 = await proposed(ctx, user);
  await orders.submit(r1.order_id, {}, user);

  ctx.film = { ...ctx.film, id: 1002, title: "Другой фильм" }; // иначе — тот же заказ (объединение)
  const r2 = await proposed(ctx, user);
  await assert.rejects(orders.submit(r2.order_id, {}, user), e => e.status === 429);
  assert.equal(orders.limitsFor(user).can_order, false);

  config.ORDER_QUEUE_MAX = 1;
  assert.ok(orders.limitsFor(user2).reason.includes("Очередь заполнена"));
  assert.equal(orders.limitsFor(owner).can_order, true);
});

// (j) перебор кандидатов при ошибке и повторный заказ другой версии после failed
test("при отказе AllDebrid перебираются кандидаты, затем можно выбрать другую версию", async () => {
  const ctx = setup();
  ctx.uploadImpl = async () => {
    throw new Error("AllDebrid отказал");
  };

  const r = await proposed(ctx, user);
  const id = r.order_id;
  await orders.submit(id, {}, user);
  await orders.approve(id, owner);

  assert.equal(order(id).status, "failed");
  assert.equal(ctx.uploads.length, 3);

  ctx.uploadImpl = async () => ({ id: ctx.nextId++, ready: false });
  const s = await orders.submit(id, { candidate: 1 }, user);
  assert.equal(s.status, "awaiting_approval");
  assert.equal(order(id).chosen, 1);
});

// (k) отмена во время загрузки в AllDebrid
test("отмена во время загрузки в AllDebrid удаляет только что добавленную раздачу", async () => {
  const ctx = setup();
  let release;
  ctx.uploadImpl = () => new Promise(res => {
    release = () => res({ id: 777, ready: false });
  });

  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);

  const p = orders.approve(r.order_id, owner);
  for (let i = 0; i < 50 && ctx.uploads.length !== 1; i++) {
    await new Promise(res => setImmediate(res));
  }

  await orders.cancel(r.order_id, user);
  release();
  await p;

  for (let i = 0; i < 5; i++) {
    await new Promise(res => setImmediate(res));
  }

  assert.deepEqual(ctx.removed, ["777"]);
  assert.equal(order(r.order_id).status, "cancelled");
});

// (l) валидация ответа пользователя на вопрос
test("answer принимает только вариант из question.choices", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);
  ready(ctx, 1000, [{ path: "Biutiful.2010.mkv", size: 8e9 }]);

  const o = order(r.order_id);
  o.status = "awaiting_user";
  o.question = { text: "Нужной озвучки нет", choices: [{ id: "dub", label: "С дубляжом" }] };

  await assert.rejects(
    orders.answer(r.order_id, { choice: "goblin" }, user),
    e => e.status === 400 && e.code === "bad_choice"
  );
  assert.equal(order(r.order_id).status, "awaiting_user");

  const res = await orders.answer(r.order_id, { choice: "dub" }, user);
  assert.notEqual(res.status, "awaiting_user");
  assert.equal(order(r.order_id).answer, "dub");
});

test("смена версии оформленного заказа: прежняя раздача удаляется, качается выбранная", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);
  assert.equal(order(r.order_id).status, "downloading");

  const res = await orders.submit(r.order_id, { candidate: 2 }, user);
  assert.equal(res.switched, true);
  assert.equal(order(r.order_id).chosen, 2);
  assert.deepEqual(ctx.removed, ["1000"]);
  assert.equal(ctx.uploads.length, 2);
  assert.equal(ctx.uploads[1], ctx.candidates[2].magnet);
  assert.equal(order(r.order_id).ad_id, "1001");
});

test("ждущий чужой заказ не может сменить его версию", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);

  await assert.rejects(
    orders.submit(r.order_id, { candidate: 1 }, user2),
    e => e.status === 409 && e.code === "other_version"
  );
  assert.equal(order(r.order_id).chosen, 0);
  assert.equal(ctx.uploads.length, 1);
});

test("lookup уже заказанного фильма отдаёт order с выбранной версией и can_switch", async () => {
  const ctx = setup();
  const r = await proposed(ctx, user);
  await orders.submit(r.order_id, {}, user);
  await orders.approve(r.order_id, owner);

  const again = await orders.lookup({ query: "бьютифул" }, user);
  assert.equal(again.existing, true);
  assert.equal(again.order.id, r.order_id);
  assert.equal(again.order.chosen, 0);
  assert.equal(again.order.can_switch, true);

  const other = await orders.lookup({ query: "бьютифул" }, user2);
  assert.equal(other.order.can_switch, false);
});

test("lookup: ИИ дал неудачное название — пробуются названия разбора без ИИ", async () => {
  const ctx = setup();
  const asked = [];
  orders._setDeps({
    orderAi: {
      parseQuery: async () => ({
        parsed: { kind: "movie", titles: ["Interstellar Nolan"], year: null, season: null, episodes: null, audio: [], edition: null, hints: null, confidence: 0.6 },
        via: "ai"
      }),
      nameFilm: async () => null
    },
    tmdb: {
      resolveFilm: async p => {
        asked.push(p.titles);
        return p.titles.includes("Интерстеллар") ? { status: "one", film: { ...ctx.film } } : { status: "none" };
      },
      filmById: async () => ({ ...ctx.film })
    }
  });
  const r = await orders.lookup({ query: "Интерстеллар 1080p" }, user);
  await orders._wait(r.order_id);
  assert.notEqual(r.status, "not_found");
  assert.deepEqual(asked, [["Interstellar Nolan"], ["Интерстеллар"]]);
});
test("libraryByName: находит готовый сериал в медиатеке по имени раздачи и добавляет в tmdbIndex", async () => {
  const ctx = setup({ tv: true });
  const { parseReleaseTitle, matchFilm } = require("../src/services/order-search");
  const film = {
    type: "tv",
    id: 105248,
    title: "Киберпанк: Бегущие по краю",
    original: "Cyberpunk: Edgerunners",
    year: 2022,
    season_episodes: 2,
    titles: ["Cyberpunk: Edgerunners 2"],
    directors: []
  };
  const added = [];
  ctx.magnets = [{ id: 777, statusCode: 4, name: "Киберпанк Бегущие по краю. Сезон 2", hash: null }];
  ctx.filesById[777] = [
    { path: "Cyberpunk/Cyberpunk.S02E01.mkv", size: 1e9 },
    { path: "Cyberpunk/Cyberpunk.S02E02.mkv", size: 1e9 }
  ];
  ctx.statuses["777|Cyberpunk/Cyberpunk.S02E01.mkv"] = { status: "ready", hls_id: "h1" };
  ctx.statuses["777|Cyberpunk/Cyberpunk.S02E02.mkv"] = { status: "ready", hls_id: "h1" };

  orders._setDeps({
    orderAi: {
      parseQuery: async () => ({
        parsed: {
          kind: "series",
          titles: ["Киберпанк бегущие по краю"],
          year: null,
          season: 2,
          episodes: null,
          audio: [],
          edition: null,
          hints: null,
          confidence: 0.9
        },
        via: "rules"
      }),
      nameFilm: async () => null
    },
    orderSearch: {
      parseReleaseTitle,
      matchFilm,
      find: async () => ctx.findResult,
      reasonText: () => "причина"
    },
    tmdbIndex: {
      lookup: () => [],
      add: (type, id, adId) => added.push([type, id, adId]),
      remove() {},
      startBackground() {},
      stopBackground() {}
    },
    tmdb: {
      resolveFilm: async () => ({ status: "one", film }),
      filmById: async () => film
    }
  });

  const r = await orders.lookup({ query: "киберпанк бегущие по краю 2 сезон" }, user);
  assert.equal(r.status, "ready");
  assert.equal(r.available.length, 2);
  assert.ok(r.available.every(a => a.ad_id === "777"));
  assert.deepEqual(added, [["tv", 105248, "777"]]);
});

test("libraryByName: фильм без года в имени раздачи не считается готовым", async () => {
  const ctx = setup();
  const { parseReleaseTitle, matchFilm } = require("../src/services/order-search");
  const film = { type: "movie", id: 438631, title: "Дюна", original: "Dune", year: 2021, directors: [] };
  const added = [];
  ctx.magnets = [{ id: 777, statusCode: 4, name: "Дюна", hash: null }];
  ctx.filesById[777] = [{ path: "Dune.mkv", size: 8e9 }];
  ctx.statuses["777|Dune.mkv"] = { status: "ready", hls_id: "h1" };

  orders._setDeps({
    orderSearch: {
      parseReleaseTitle,
      matchFilm,
      find: async () => ctx.findResult,
      reasonText: () => "причина"
    },
    tmdbIndex: {
      lookup: () => [],
      add: (type, id, adId) => added.push([type, id, adId]),
      remove() {},
      startBackground() {},
      stopBackground() {}
    },
    tmdb: {
      resolveFilm: async () => ({ status: "one", film }),
      filmById: async () => film
    }
  });

  const r = await orders.lookup({ query: "Дюна 2021" }, user);
  await orders._wait(r.order_id);
  assert.notEqual(r.status, "ready");
  assert.deepEqual(added, []);
});

test("libraryByName: фильм с релизным именем без пробелов и годом считается готовым", async () => {
  const ctx = setup();
  const { parseReleaseTitle, matchFilm } = require("../src/services/order-search");
  const film = { type: "movie", id: 438631, title: "Дюна", original: "Dune", year: 2021, directors: [] };
  const added = [];
  ctx.magnets = [{ id: 777, statusCode: 4, name: "Dune.2021.2160p.UHD.BluRay", hash: null }];
  ctx.filesById[777] = [{ path: "Dune.2021.mkv", size: 8e9 }];
  ctx.statuses["777|Dune.2021.mkv"] = { status: "ready", hls_id: "h1" };

  orders._setDeps({
    orderSearch: {
      parseReleaseTitle,
      matchFilm,
      find: async () => ctx.findResult,
      reasonText: () => "причина"
    },
    tmdbIndex: {
      lookup: () => [],
      add: (type, id, adId) => added.push([type, id, adId]),
      remove() {},
      startBackground() {},
      stopBackground() {}
    },
    tmdb: {
      resolveFilm: async () => ({ status: "one", film }),
      filmById: async () => film
    }
  });

  const r = await orders.lookup({ query: "Дюна 2021" }, user);
  assert.equal(r.status, "ready");
  assert.deepEqual(added, [["movie", 438631, "777"]]);
});

test("libraryByName: раздача другого года не подходит к фильму", async () => {
  const ctx = setup();
  const { parseReleaseTitle, matchFilm } = require("../src/services/order-search");
  const film = { type: "movie", id: 438631, title: "Дюна", original: "Dune", year: 2021, directors: [] };
  const added = [];
  ctx.magnets = [{ id: 777, statusCode: 4, name: "Дюна (1984)", hash: null }];
  ctx.filesById[777] = [{ path: "Dune.1984.mkv", size: 8e9 }];
  ctx.statuses["777|Dune.1984.mkv"] = { status: "ready", hls_id: "h1" };

  orders._setDeps({
    orderSearch: {
      parseReleaseTitle,
      matchFilm,
      find: async () => ctx.findResult,
      reasonText: () => "причина"
    },
    tmdbIndex: {
      lookup: () => [],
      add: (type, id, adId) => added.push([type, id, adId]),
      remove() {},
      startBackground() {},
      stopBackground() {}
    },
    tmdb: {
      resolveFilm: async () => ({ status: "one", film }),
      filmById: async () => film
    }
  });

  const r = await orders.lookup({ query: "Дюна 2021" }, user);
  await orders._wait(r.order_id);
  assert.notEqual(r.status, "ready");
  assert.deepEqual(added, []);
});

test("libraryByName: раздача из index.lookup не дублируется в available и add не вызывается", async () => {
  const ctx = setup();
  const { parseReleaseTitle, matchFilm } = require("../src/services/order-search");
  const film = { type: "movie", id: 438631, title: "Дюна", original: "Dune", year: 2021, directors: [] };
  const added = [];
  ctx.magnets = [{ id: 777, statusCode: 4, name: "Dune.2021.2160p.UHD.BluRay", hash: null }];
  ctx.filesById[777] = [{ path: "Dune.2021.mkv", size: 8e9 }];
  ctx.statuses["777|Dune.2021.mkv"] = { status: "ready", hls_id: "h1" };

  orders._setDeps({
    orderSearch: {
      parseReleaseTitle,
      matchFilm,
      find: async () => ctx.findResult,
      reasonText: () => "причина"
    },
    tmdbIndex: {
      lookup: () => ["777"],
      add: (type, id, adId) => added.push([type, id, adId]),
      remove() {},
      startBackground() {},
      stopBackground() {}
    },
    tmdb: {
      resolveFilm: async () => ({ status: "one", film }),
      filmById: async () => film
    }
  });

  const r = await orders.lookup({ query: "Дюна 2021" }, user);
  assert.equal(r.status, "ready");
  assert.equal(r.available.length, 1);
  assert.equal(r.available[0].ad_id, "777");
  assert.deepEqual(added, []);
});

test("libraryCandidates: сериал целиком в медиатеке — без поиска и без upload, кодируются только недостающие серии", async () => {
  const ctx = setup({ tv: true });
  ctx.index.set("tv:" + ctx.film.id, ["500"]);
  ctx.filesById["500"] = [1, 2, 3, 4, 5, 6].map(n => ({
    path: `Show.S01E0${n}.mkv`,
    size: 1e9
  }));
  ctx.statuses["500|Show.S01E01.mkv"] = { status: "ready", hls_id: "h1" };
  ctx.statuses["500|Show.S01E02.mkv"] = { status: "ready", hls_id: "h2" };

  const r = await orders.lookup({ query: "Show" }, owner);
  await orders._wait(r.order_id);

  assert.ok(r.status === "partial" || r.status === "proposed");
  assert.equal(r.proposal.tracker, "library");
  assert.equal(ctx.findCalls.length, 0);

  await orders.submit(r.order_id, {}, owner);

  assert.equal(ctx.uploads.length, 0);
  assert.deepEqual(
    ctx.enq.map(j => j.path),
    ["Show.S01E03.mkv", "Show.S01E04.mkv", "Show.S01E05.mkv", "Show.S01E06.mkv"]
  );
  const o = orders._orders.get(r.order_id);
  assert.equal(o.ad_id, "500");
});

test("libraryCandidates: в раздаче не все недостающие серии — идёт в поиск по трекерам", async () => {
  const ctx = setup({ tv: true });
  ctx.index.set("tv:" + ctx.film.id, ["500"]);
  ctx.filesById["500"] = [1, 2, 3, 4].map(n => ({
    path: `Show.S01E0${n}.mkv`,
    size: 1e9
  }));
  ctx.statuses["500|Show.S01E01.mkv"] = { status: "ready", hls_id: "h1" };
  ctx.statuses["500|Show.S01E02.mkv"] = { status: "ready", hls_id: "h2" };

  const r = await orders.lookup({ query: "Show" }, owner);
  await orders._wait(r.order_id);

  assert.equal(ctx.findCalls.length, 1);
  assert.notEqual(r.proposal.tracker, "library");
});

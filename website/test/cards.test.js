"use strict";

// Постоянные записи каталога (docs/HLS.md §21) целиком: маршруты, облако (подменено), кодировщик, прогресс, перезапуск.

const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-cards-test-"));
process.env.SESSION_SECRET = "test-session-secret-do-not-use";
process.env.HLS_ENABLED = "true";
process.env.HLS_CDN_URL = "https://cdn.example.org";
process.env.HLS_SIGN_SECRET = "test-secret";
process.env.ALLDEBRID_API_KEY = "test-key";
process.env.AUTO_CLEAN = "false";
process.env.ORDER_TICKER = "false";
process.env.LIBRARY_CACHE_MS = "0";
for (const k of ["HLS_BETA_USERS", "HLS_ENCODE_NEW", "HLS_ENCODE_ON_WATCH", "GEMINI_API_KEY", "TMDB_API_KEY"]) delete process.env[k];

const test = require("node:test");
const assert = require("node:assert/strict");

// Облако: ни одного запроса наружу
const cloud = { magnets: new Map(), mode: "ok", deleted: [] };
const ok = data => ({ status: 200, data: { status: "success", data } });
const axios = require("axios");
axios.post = async (url, form) => {
  if (url.endsWith("/magnet/status")) {
    if (cloud.mode === "error") return { status: 503, data: {} };
    if (cloud.mode === "malformed") return ok({});
    const list = [...cloud.magnets.values()].map(({ files, ...m }) => m);
    return ok({ magnets: cloud.mode === "empty" ? [] : cloud.mode === "partial" ? list.slice(0, 1) : list });
  }
  if (url.endsWith("/magnet/files")) {
    if (cloud.mode === "error") return { status: 503, data: {} };
    const magnets = form.getAll("id[]").map(id => cloud.magnets.get(id)).filter(Boolean)
      .map(m => ({ id: m.id, files: m.files.map(f => ({ n: f.path, s: f.size, l: f.link })) }));
    return ok({ magnets });
  }
  if (url.endsWith("/magnet/delete")) {
    cloud.deleted.push(form.get("id"));
    cloud.magnets.delete(form.get("id"));
    return ok({ message: "deleted" });
  }
  throw new Error(`неожиданный запрос: ${url}`);
};

const config = require("../src/config");
const { createApp } = require("../src/app");
const { pendingWriters } = require("../src/utils/json-writer");
const { treeCache } = require("../src/services/alldebrid");
const library = require("../src/services/library");
const users = require("../src/services/users");
const hls = require("../src/services/hls");
const store = require("../src/services/hls-store");
const cards = require("../src/services/cards");
const sync = require("../src/services/sync");
const ca = require("../src/services/custom-audio");
const cleanup = require("../src/services/cleanup");
const orders = require("../src/services/orders");
const index = require("../src/services/tmdb-index");
const manifest = require("../../docs/hls-fixtures/manifest.json");
const L = require("../public/library-model.js");
const W = require("../public/watch.js");

const DAY = 24 * 3600 * 1000;
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const btih = s => crypto.createHash("sha1").update(String(s)).digest("hex");
const contents = new Map(); // ссылка → содержимое файла

let server;
let base;
let admin;
let guest;

function login(discordId, role) {
  const user = users.findOrCreateUser({ id: discordId, username: `u${discordId}` }, role);
  const p = users.createDevicePairing("test");
  users.authorizeDevicePairing(p.user_code, user.id);
  return { id: user.id, token: users.pollDevicePairing(p.code).device_token };
}

test.before(async () => {
  server = createApp().listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = login("5001", "admin");
  guest = login("5002", "allow");
});
test.after(() => server.close());

test.beforeEach(() => {
  Object.assign(cloud, { magnets: new Map(), mode: "ok", deleted: [] });
  treeCache.clear();
  hls._reset();
  cards._reset();
  sync._reset();
  ca._reset();
  index._reset();
  orders._reset();
  contents.clear();
  cards.deps.fingerprint = async link => sha(contents.get(link));
  library.libraryChanged();
});

/** files: [путь, содержимое, размер] */
function add(id, hash, name, files) {
  const list = files.map(([p, body, size], i) => {
    const link = `https://alldebrid.com/f/${id}x${i}x${btih(body).slice(0, 8)}`;
    contents.set(link, body);
    return { path: p, body, size, link };
  });
  cloud.magnets.set(String(id), { id, filename: name, status: "Ready", statusCode: 4, size: list.reduce((n, f) => n + f.size, 0), hash, files: list });
}

async function refresh() {
  library.libraryChanged();
  await library.getLibrary().catch(() => {});
  await cards.idle();
}

function encode(id, filePath) {
  const m = cloud.magnets.get(String(id));
  const f = m.files.find(x => x.path === filePath);
  const { job } = hls.enqueue({ ad_id: String(id), path: f.path, size: f.size, hash: m.hash });
  hls.next();
  const r = hls.handleProbe(job.job_id, { fingerprint: sha(f.body), duration_ms: 1500000, format: {}, streams: [] });
  if (r.action === "encode") {
    hls.done({ job_id: job.job_id, hls_id: r.hls_id, profile: r.profile, manifest_sha256: "a".repeat(64), manifest, bytes: 1 });
  }
  return r;
}

async function api(method, url, body, who = admin) {
  const res = await fetch(base + url, {
    method,
    headers: { "Content-Type": "application/json", "X-Device-Token": who.token },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

async function site() {
  library.libraryChanged();
  const r = await api("GET", "/api/library?hls=1");
  assert.equal(r.status, 200);
  await cards.idle();
  return r.body.magnets;
}

const watch = (key, pos, at = Date.now()) => sync.apply(admin.id, { watch: [{ key, pos, len: 1500000, at }] });
const place = key => sync.getProgress(admin.id, key)?.pos ?? null;
const play = (id, p) => api("POST", "/api/file/variant-url", { ad_id: String(id), path: p, card: true });

const MOVIE = [["Film.2020/Film.2020.mkv", "film", 4e9]];
const episodes = (root, list) => list.map(([e, body, size]) => [`${root}/Show.S01E0${e}.mkv`, body, size]);
const OLD = episodes("Show.S01.v1", [[1, "e1", 1000000001], [2, "e2", 1000000002], [3, "e3", 1000000003]]);
const NEW = episodes("Show.S01.v2", [[1, "e1", 1000000001], [2, "e2", 1000000002], [3, "e3", 1000000003], [4, "e4", 1000000004]]);

async function readyMovie(id = 101) {
  add(id, btih("film"), "Film.2020.1080p", MOVIE);
  await refresh();
  return encode(id, MOVIE[0][0]).hls_id;
}

async function readyShow(id = 201) {
  add(id, btih("show1"), "Show.S01.1080p", OLD);
  await refresh();
  return OLD.map(([p]) => encode(id, p).hls_id);
}

test("удаление из облака: запись, прогресс, полка и связь с видео остаются, фильм играет", async () => {
  const hlsId = await readyMovie();
  const key = `101|${MOVIE[0][0]}`;
  watch(key, 600000);
  await api("POST", "/api/shelf", { id: 101, mine: true });
  index.add("movie", 7, 101);

  assert.equal((await api("POST", "/api/magnets/101/delete")).status, 200);
  const list = await site();
  assert.deepEqual(list.map(m => [m.id, m.gone, m.mine]), [[101, true, true]]);
  assert.equal(place(key), 600000);
  assert.equal(store.getAlias("101", MOVIE[0][0]).hls_id, hlsId);
  assert.deepEqual(index.lookup("movie", 7), ["101"]);
  assert.equal(index.prune([]), 0);

  const r = await play(101, MOVIE[0][0]);
  assert.equal(r.status, 200);
  assert.equal(r.body.url, null);
  assert.equal(r.body.hls.status, "ready");
  assert.match(r.body.hls.url, new RegExp(`/api/hls/${hlsId}/master\\.m3u8`));
});

test("раздачу удалили мимо сайта: то же самое", async () => {
  await readyMovie();
  watch(`101|${MOVIE[0][0]}`, 5000);
  cloud.magnets.clear();
  assert.deepEqual((await site()).map(m => m.id), [101]);
  assert.equal(place(`101|${MOVIE[0][0]}`), 5000);
  assert.equal((await play(101, MOVIE[0][0])).body.hls.status, "ready");
});

test("срок хранения не стирает прогресс записи, а ничейный стирает", async () => {
  await readyMovie();
  watch(`101|${MOVIE[0][0]}`, 7000);
  watch("999|nobody.mkv", 8000);
  cleanup.forget(101);
  sync.sweep(Date.now() + 200 * DAY);
  assert.equal(place(`101|${MOVIE[0][0]}`), 7000);
  assert.equal(place("999|nobody.mkv"), null);
});

test("раздача без готового видео забывается как раньше", async () => {
  add(102, btih("raw"), "Raw", [["Raw.mkv", "raw", 900]]);
  await refresh();
  watch("102|Raw.mkv", 9000);
  cleanup.forget(102);
  assert.equal(place("102|Raw.mkv"), null);
  assert.deepEqual(await site(), []);
});

test("тот же infohash под новым id: одна запись, тот же адрес, без кодирования", async () => {
  const hlsId = await readyMovie();
  watch(`101|${MOVIE[0][0]}`, 333000);
  await api("POST", "/api/magnets/101/delete");
  add(150, btih("film").toUpperCase(), "Film.2020.1080p", MOVIE);
  await refresh();

  assert.deepEqual((await site()).map(m => m.id), [101]);
  assert.equal(store.allJobs().size, 0);
  assert.equal(store.getAlias("150", MOVIE[0][0]).hls_id, hlsId);
  assert.equal(place(`150|${MOVIE[0][0]}`), 333000, "приложения видят место под новым id");
  watch(`150|${MOVIE[0][0]}`, 444000, Date.now() + 1);
  assert.equal(place(`101|${MOVIE[0][0]}`), 444000, "и сайт видит место приложений");
});

test("две копии одной раздачи в облаке — одна запись", async () => {
  await readyMovie();
  add(151, btih("film"), "Film copy", MOVIE);
  await refresh();
  assert.equal((await site()).length, 1);
});

test("infohash в base32, magnet и hex — один ключ", () => {
  const hex = "0123456789abcdef0123456789abcdef01234567";
  const b32 = "AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH";
  assert.equal(cards.normHash(hex.toUpperCase()), hex);
  assert.equal(cards.normHash(b32), hex);
  assert.equal(cards.normHash(`magnet:?xt=urn:btih:${b32}&dn=x`), hex);
  assert.equal(cards.normHash("0".repeat(40)), null);
});

test("обновлённая раздача с другим infohash: без дубля, прежний адрес, старые серии не кодируются", async () => {
  const ids = await readyShow();
  watch(`201|${OLD[1][0]}`, 120000);
  await api("POST", "/api/magnets/201/delete");
  add(260, btih("show2"), "Show.S01.1080p.upd", NEW);
  await refresh();
  await refresh();

  let list = await site();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 201);
  assert.equal(store.allJobs().size, 0);
  NEW.slice(0, 3).forEach(([p], i) => assert.equal(store.getAlias("260", p).hls_id, ids[i]));
  assert.equal(place(`260|${NEW[1][0]}`), 120000);

  encode(260, NEW[3][0]);
  await cards.idle();
  list = await site();
  assert.equal(list.length, 1);
  const eps = L.buildPlaylist(list[0]).seasons[0].items;
  assert.deepEqual(eps.map(x => x.episode), [1, 2, 3, 4]);
  for (const x of eps) assert.equal((await play(201, x.file.path)).body.hls.status, "ready");
});

test("обновление при живой старой раздаче — тоже одна запись", async () => {
  await readyShow();
  add(260, btih("show2"), "Show.S01.1080p.upd", NEW);
  await refresh();
  await refresh();
  assert.equal((await site()).length, 1);
});

test("несколько обновлений подряд — одна запись", async () => {
  await readyShow();
  for (let i = 1; i <= 4; i++) {
    const files = NEW.map(([p, body, size]) => [p.replace("v2", `u${i}`), body, size]);
    add(300 + i, btih(`upd${i}`), "Show.S01.1080p", files);
    await refresh();
    await refresh();
    cloud.magnets.delete(String(300 + i - 1));
  }
  assert.deepEqual((await site()).map(m => m.id), [201]);
});

test("другой сезон входит в запись сериала, чужой фильм с тем же рекламным роликом — нет", async () => {
  await readyShow();
  const second = OLD.map(([p], i) => [p.replace(/S01/g, "S02"), `s2e${i}`, 1000000001 + i]); // те же размеры
  add(270, btih("season2"), "Show.S02.1080p", second);
  await refresh();
  for (const [p] of second) encode(270, p);

  const promo = root => [`${root}/promo.mkv`, "promo", 5000000];
  add(280, btih("a"), "Alpha.2020", [["Alpha/Alpha.2020.mkv", "alpha", 3e9], promo("Alpha")]);
  add(281, btih("b"), "Beta.2021", [["Beta/Beta.2021.mkv", "beta", 3100000000], promo("Beta")]);
  await refresh();
  for (const id of [280, 281]) for (const f of cloud.magnets.get(String(id)).files) encode(id, f.path);
  await refresh();
  assert.deepEqual((await site()).map(m => m.id).sort(), [201, 280, 281]); // §21.6: один сериал — одна страница
});

test("одна готовая серия из сезона — серия, а не фильм", async () => {
  add(201, btih("show1"), "Show.S01.1080p", OLD);
  await refresh();
  encode(201, OLD[2][0]);
  const pl = L.buildPlaylist((await site())[0]);
  assert.equal(pl.type, "series");
  assert.deepEqual(pl.seasons[0].items.map(x => x.episode), [3]);
});

test("прежний путь серии открывает её место", () => {
  const file = { path: "new/S01E02.mkv", was: ["old/S01E02.mkv"] };
  const other = { path: "new/S01E01.mkv" };
  const pl = { type: "series", seasons: [{ season: 1, items: [{ episode: 1, file: other }, { episode: 2, file }] }] };
  assert.equal(W.pickItem(pl, { f: "old/S01E02.mkv" }).file, file);
});

for (const mode of ["empty", "partial", "error", "malformed"]) {
  test(`ответ облака «${mode}» ничего не удаляет`, async () => {
    await readyMovie();
    await readyShow();
    watch(`101|${MOVIE[0][0]}`, 42000);
    cloud.mode = mode;
    assert.deepEqual((await site()).map(m => m.id).sort(), [101, 201]);
    assert.equal(place(`101|${MOVIE[0][0]}`), 42000);
    assert.equal((await play(101, MOVIE[0][0])).body.hls.status, "ready");
    cloud.mode = "ok";
    assert.deepEqual((await site()).filter(m => m.gone), []);
  });
}

test("ответ без списка раздач не считается пустым облаком", async () => {
  await readyMovie();
  cloud.mode = "malformed";
  await refresh();
  assert.equal(cards.isPresent("101"), true);
  assert.ok(treeCache.has(101));
});

test("id выдан заново другой раздаче: у старой записи остаётся своё, новая начинает с нуля", async () => {
  const files = [["movie.mkv", "first", 2e9]];
  add(500, btih("first"), "First.2001", files);
  await refresh();
  const first = encode(500, "movie.mkv").hls_id;
  watch("500|movie.mkv", 777000);

  add(500, btih("second"), "Second.2002", [["movie.mkv", "second", 2100000000]]);
  await refresh();
  assert.notEqual(store.getAlias("500", "movie.mkv")?.hls_id, first);
  assert.equal(place("500|movie.mkv"), null);

  const old = (await site()).find(m => m.id === 500);
  const p = old.files.find(f => /\.mkv$/.test(f.path)).path;
  assert.equal(place(`500|${p}`), 777000);
  assert.match((await play(500, p)).body.hls.url, new RegExp(first));
});

test("приложения: полная медиатека и свой файл без изменений", async () => {
  await readyShow();
  add(260, btih("show2"), "Show.S01.1080p.upd", NEW);
  await refresh();
  await refresh();
  const lib = (await api("GET", "/api/library")).body.magnets;
  assert.deepEqual(lib.map(m => m.id).sort(), [201, 260]);
  assert.ok(lib.every(m => !m.layout && !m.aliases && m.files.every(f => !f.at && !f.was)));
  const r = await api("POST", "/api/file/variant-url", { ad_id: 260, path: NEW[0][0] });
  assert.equal(r.body.ad_id, 260);
  assert.equal(r.body.path, NEW[0][0]);
});

test("приложение после удаления получает 404, а не файл без ссылки", async () => {
  await readyMovie();
  await api("POST", "/api/magnets/101/delete");
  assert.equal((await api("POST", "/api/file/variant-url", { ad_id: 101, path: MOVIE[0][0] })).status, 404);
});

test("«Удалить» на сайте: только админ, скрывает запись, повторное добавление возвращает прогресс", async () => {
  await readyMovie();
  watch(`101|${MOVIE[0][0]}`, 250000);
  assert.equal((await api("POST", "/api/cards/101/delete", undefined, guest)).status, 403);
  assert.deepEqual(cloud.deleted, []);

  assert.equal((await api("POST", "/api/cards/101/delete")).status, 200);
  assert.deepEqual(cloud.deleted, ["101"]);
  assert.deepEqual(await site(), []);
  assert.equal((await play(101, MOVIE[0][0])).status, 404);

  add(170, btih("film"), "Film.2020.1080p", MOVIE);
  await refresh();
  assert.deepEqual((await site()).map(m => m.id), [101]);
  assert.equal(place(`170|${MOVIE[0][0]}`), 250000);
});

test("снять избранное можно с любого id записи", async () => {
  await readyMovie();
  await api("POST", "/api/favorites", { id: 101, favorite: true });
  add(150, btih("film"), "Film.2020.1080p", MOVIE);
  await refresh();
  await api("POST", "/api/favorites", { id: 150, favorite: false });
  assert.equal((await site())[0].favorite, false);
});

test("отмена слияния разделяет записи и не склеивает снова", async () => {
  await readyShow();
  add(260, btih("show2"), "Show.S01.1080p.upd", NEW);
  await refresh();
  await refresh();
  const { merges } = (await api("GET", "/api/cards/merges")).body;
  assert.equal(merges.length, 1);
  assert.equal((await api("POST", "/api/cards/unmerge", { n: merges[0].n }, guest)).status, 403);
  assert.equal((await api("POST", "/api/cards/unmerge", { n: merges[0].n })).status, 200);
  await refresh();
  assert.deepEqual((await site()).map(m => m.id).sort(), [201, 260]);
});

test("закодированная внешняя озвучка переживает удаление своей раздачи", async () => {
  const id = await readyMovie();
  const { created } = ca.addTracks({
    movieMagnetId: 101, audioMagnetId: 190, author: admin.id,
    pairs: [{ videoPath: MOVIE[0][0], audioPath: "dub.mka", voice: "Dub" }]
  });
  const a = store.getAsset(id);
  const key = `custom:${created[0].id}`;
  a.ext_audio = { [key]: { dir: "x0", src: { ad_id: "190", path: "dub.mka" } } };
  const p = a.profiles[a.active_profile];
  p.manifest.audio = [...p.manifest.audio, { dir: "x0", external: { key } }];
  store.putAsset(id, a);

  cleanup.forget(190);
  cleanup.forget(101);
  assert.ok(ca.getTrack(created[0].id));
  assert.ok(store.getAsset(id).ext_audio[key]);
});

test("архив не отдал, источника нет: запись и прогресс остаются; добавили снова — можно кодировать", async () => {
  const id = await readyMovie();
  watch(`101|${MOVIE[0][0]}`, 90000);
  const profile = store.getAsset(id).active_profile;
  hls.archived([{ hls_id: id, profile, bytes: 1 }]);
  hls.evicted([{ hls_id: id, profile, archived: true }]);
  await api("POST", "/api/magnets/101/delete");
  await refresh();
  hls.requestRestore(id, profile);
  hls.restored([{ hls_id: id, profile, ok: false, error: "not_in_archive" }]);

  assert.equal(store.getAsset(id).profiles[profile].lost, true);
  assert.deepEqual((await site()).map(m => m.id), [101]);
  assert.equal(place(`101|${MOVIE[0][0]}`), 90000);
  assert.equal((await play(101, MOVIE[0][0])).body.hls.status, "none");

  add(180, btih("film"), "Film.2020.1080p", MOVIE);
  await refresh();
  assert.equal(encode(180, MOVIE[0][0]).action, "encode");
  assert.equal((await play(101, MOVIE[0][0])).body.hls.status, "ready");
});

test("CDN молчал, источника нет: копию в архиве не теряем", async () => {
  const id = await readyMovie();
  const profile = store.getAsset(id).active_profile;
  hls.archived([{ hls_id: id, profile, bytes: 1 }]);
  hls.evicted([{ hls_id: id, profile, archived: true }]);
  await api("POST", "/api/magnets/101/delete");
  await refresh();
  let t = Date.now();
  hls.requestRestore(id, profile, t);
  for (let i = 0; i < hls.RESTORE_MAX_TRIES; i++) hls.pendingRestores((t += hls.RESTORE_TIMEOUT_S * 1000 + 1000));
  const v = store.getAsset(id).profiles[profile];
  assert.deepEqual([v.status, Boolean(v.lost)], ["cold", false]);
});

test("кодировщику даётся живая копия удалённой раздачи", async () => {
  add(610, btih("same"), "Same", [["Same.mkv", "same", 1000]]);
  add(611, btih("same"), "Same", [["Same.mkv", "same", 1000]]);
  await refresh();
  cards.forget("610");
  assert.equal(cards.liveSource("610", "Same.mkv").ad_id, "611");
});

test("заказ находит готовое, когда раздачи в облаке уже нет", async () => {
  await readyMovie();
  index.add("movie", 7, 101);
  await api("POST", "/api/magnets/101/delete");
  await refresh();
  const film = { type: "movie", id: 7, title: "Film", original: "Film", year: 2020 };
  orders._setDeps({
    orderAi: { parseQuery: async () => ({ parsed: { kind: "movie", titles: ["Film"], year: 2020, audio: [], confidence: 1 }, via: "rules" }), nameFilm: async () => null },
    tmdb: { resolveFilm: async () => ({ status: "one", film }), filmById: async () => film }
  });
  const r = await orders.lookup({ query: "Film 2020" }, { id: admin.id, role: "admin" });
  assert.equal(r.status, "ready");
  assert.equal(String(r.available[0].ad_id), "101");
});

test("обновление со старых данных: записи из алиасов и осиротевших видео, повтор ничего не меняет", async () => {
  const kept = await readyMovie();
  const ids = await readyShow();
  store.deleteAliasesOf("201"); // прежний код стирал алиасы удалённой раздачи
  cloud.magnets.clear();
  treeCache.clear();
  cards._reset();

  let list = await site();
  assert.deepEqual(list.map(m => m.id).sort(), [101, 201]);
  assert.equal(store.getAlias("101", MOVIE[0][0]).hls_id, kept);
  OLD.forEach(([p], i) => assert.equal(store.getAlias("201", p).hls_id, ids[i]));

  cards.flush();
  cards._reset({ reload: true });
  list = await site();
  assert.deepEqual(list.map(m => m.id).sort(), [101, 201]);
});

test("перезапуск процесса: всё читается с диска", async () => {
  await readyMovie();
  watch(`101|${MOVIE[0][0]}`, 654000);
  await api("POST", "/api/magnets/101/delete");
  await refresh();
  for (const w of pendingWriters) w.flush();

  const script = `
    const cards = require("./src/services/cards");
    cards.init();
    const sync = require("./src/services/sync");
    sync.sweep(Date.now() + ${100 * DAY});
    const list = require("./src/services/card-view").siteList([]);
    process.stdout.write("@" + JSON.stringify({ ids: list.map(m => m.id), pos: sync.getProgress(${JSON.stringify(admin.id)}, ${JSON.stringify(`101|${MOVIE[0][0]}`)})?.pos }));`;
  const out = execFileSync(process.execPath, ["-e", script], { cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8" });
  assert.deepEqual(JSON.parse(out.slice(out.indexOf("@") + 1)), { ids: [101], pos: 654000 });
});

test("повреждённый cards.json откладывается, каталог собирается заново", async () => {
  await readyMovie();
  fs.writeFileSync(config.CARDS_FILE, "{broken");
  cards._reset({ reload: true });
  assert.deepEqual((await site()).map(m => m.id), [101]);
  assert.ok(fs.readdirSync(config.DATA_DIR).some(f => f.startsWith("cards.json.broken-")));
});

test("отпечаток сайта совпадает с отпечатком кодировщика", () => {
  const mine = require("../src/services/card-fingerprint");
  const worker = require("../../encoder/src/fingerprint.js");
  for (const size of [1, 3 * 1048576 - 1, 3 * 1048576, 7777777, 4e9]) assert.deepEqual(mine.ranges(size), worker.fingerprintRanges(size));
  const chunks = [Buffer.from("a"), Buffer.from("b")];
  assert.equal(mine.fromChunks(2, chunks), worker.fingerprintFromChunks(2, chunks));
});

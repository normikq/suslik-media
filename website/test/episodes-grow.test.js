"use strict";

// Идущий сериал: готовы серии 1…N, вышла раздача 1…N+1 (docs/HLS.md §21.4, docs/AI-ORDER.md «Новая серия»).
// Целиком через заказ: облако → сверка → предложение → очередь → кодировщик → каталог сайта.

const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-grow-test-"));
process.env.SESSION_SECRET = "test-session-secret-do-not-use";
process.env.HLS_ENABLED = "true";
process.env.AUTO_CLEAN = "false";
process.env.ORDER_TICKER = "false";
process.env.LIBRARY_CACHE_MS = "0";
process.env.ALLDEBRID_API_KEY = "test-key";
for (const k of ["HLS_ENCODE_NEW", "HLS_BETA_USERS"]) delete process.env[k];

const test = require("node:test");
const assert = require("node:assert/strict");

const cloud = new Map();
let uploads = 0;
const ok = data => ({ status: 200, data: { status: "success", data } });
const axios = require("axios");
axios.post = async (url, form) => {
  if (url.endsWith("/magnet/status")) return ok({ magnets: [...cloud.values()].map(({ files, ...m }) => m) });
  if (url.endsWith("/magnet/files")) return ok({ magnets: form.getAll("id[]").map(i => cloud.get(i)).filter(Boolean) });
  throw new Error(`неожиданный запрос: ${url}`);
};

const hls = require("../src/services/hls");
const cards = require("../src/services/cards");
const view = require("../src/services/card-view");
const library = require("../src/services/library");
const alldebrid = require("../src/services/alldebrid");
const cleanup = require("../src/services/cleanup");
const sync = require("../src/services/sync");
const orders = require("../src/services/orders");
const index = require("../src/services/tmdb-index");
const search = require("../src/services/order-search");
const { markOf, episodeByName } = require("../src/services/episode-name");
const { layoutOf } = require("../src/services/card-layout");
const L = require("../public/library-model.js");
const manifest = require("../../docs/hls-fixtures/manifest.json");

const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const btih = s => crypto.createHash("sha1").update(String(s)).digest("hex");
const nn = e => String(e).padStart(2, "0");

// имя файла и имя раздачи: у обновления меняются папка и счётчик серий
const SCHEMES = {
  "S01E09": [(v, e) => `Show.S01.${v}/Show.S01E${nn(e)}.mkv`, () => "Show.S01.1080p"],
  "[Группа] Show - 09": [(v, e) => `[Grp] Show ${v}/[Grp] Show - ${nn(e)} [1080p].mkv`, () => "[Grp] Show [1080p]"],
  "Show - 09": [(v, e) => `Show ${v}/Show - ${nn(e)}.mkv`, () => "Show 1080p"],
  "Show.-.09.1080p": [(v, e) => `Show.${v}/Show.-.${nn(e)}.1080p.WEB-DL.mkv`, () => "Show 1080p"],
  "Show 09": [(v, e) => `Show ${v}/Show ${nn(e)}.mkv`, () => "Show 1080p"],
  "09": [(v, e) => `Show ${v}/${nn(e)}.mkv`, () => "Show 1080p"],
  "09, счётчик в названии": [(v, e) => `Show ${v}/${nn(e)}.mkv`, n => `Show [${n === 1 ? "01" : `01-${nn(n)}`} из 12]`],
  "Season 1/09": [(v, e) => `Show ${v}/Season 1/${nn(e)}.mkv`, () => "Show Season 1"],
  "9 серия": [(v, e) => `Шоу ${v}/Шоу ${e} серия.mkv`, () => "Шоу 1 сезон"],
  "Серия 9": [(v, e) => `Шоу ${v}/Серия ${e}.mkv`, () => "Шоу"],
  "Ep 09": [(v, e) => `Show ${v}/Show Ep ${nn(e)}.mkv`, () => "Show 1080p"]
};

const USER = { id: "u_1", role: "admin" };
const contents = new Map();
let film;
let found;
let findError;

test.beforeEach(reset);

function reset() {
  cloud.clear();
  contents.clear();
  alldebrid.treeCache.clear();
  hls._reset();
  cards._reset();
  sync._reset();
  index._reset();
  orders._reset();
  uploads = 0;
  found = [];
  findError = null;
  film = { type: "tv", id: 77, title: "Show", original: "Show", titles: ["Шоу"], year: 2026, seasons: 1, season: 1, season_episodes: 12 };
  cards.deps.fingerprint = async link => sha(contents.get(link));
  cards.deps.now = () => Date.now();
  orders._setDeps({
    orderAi: { parseQuery: async text => ({ parsed: { kind: "tv", titles: ["Show"], season: 1, episodes: /^\d+$/.test(text) ? [Number(text)] : null, audio: [], confidence: 1 }, via: "rules" }), nameFilm: async () => null },
    tmdb: { resolveFilm: async () => ({ status: "one", film: { ...film } }), filmById: async () => ({ ...film }) },
    alldebrid: {
      upload: async () => {
        uploads++;
        return { id: 2, ready: true };
      },
      files: id => alldebrid.getMagnetFileList(Number(id)),
      remove: async () => {},
      magnets: async () => (await library.getLibrary()).data.magnets
    },
    orderSearch: {
      ...search,
      find: async () => {
        if (findError) throw findError;
        return { providers: [], rejected: [], candidates: found };
      }
    }
  });
  library.libraryChanged();
}

function add(id, v, n, [file, title]) {
  const files = Array.from({ length: n }, (_, i) => {
    const link = `https://alldebrid.com/f/${id}x${i}`;
    contents.set(link, `e${i}`);
    return { n: file(v, i + 1), s: 400e6 + i * 1000, l: link };
  });
  cloud.set(String(id), { id, filename: title(n), status: "Ready", statusCode: 4, size: n * 400e6, hash: btih(v), files });
  index.add("tv", 77, id);
}

async function refresh() {
  for (let i = 0; i < 2; i++) {
    library.libraryChanged();
    await library.getLibrary();
    await cards.idle();
  }
}

function worker() {
  let encoded = 0;
  for (let job; (job = hls.next());) {
    const f = cloud.get(String(job.ad_id)).files.find(x => x.n === job.path);
    const p = hls.handleProbe(job.job_id, { fingerprint: sha(contents.get(f.l)), duration_ms: 1500000, format: {}, streams: [] });
    if (p.action !== "encode") continue;
    encoded++;
    hls.done({ job_id: job.job_id, hls_id: p.hls_id, profile: p.profile, manifest, bytes: 1, manifest_sha256: "a".repeat(64) });
  }
  return encoded;
}

/** Готовы серии 1…n. */
async function readySeason(n, scheme) {
  add(1, "v1", n, scheme);
  await refresh();
  for (const f of cloud.get("1").files) hls.enqueue({ ad_id: "1", path: f.n, size: f.s, hash: btih("v1") });
  worker();
  await refresh();
}

async function order(query = "Show") {
  const r = await orders.lookup({ query }, USER);
  if (!r.order_id) return r;
  await orders._wait(r.order_id);
  return { ...r, stored: orders._orders.get(r.order_id) };
}

function siteShows() {
  return view.siteList([]).map(m => {
    const pl = L.buildPlaylist(m);
    if (pl.type !== "series") return pl.type;
    return (L.isCollection(pl, m) ? "сборник " : "") + pl.seasons.flatMap(s => s.items.map(x => `${s.season}:${x.episode}`)).join(" ");
  });
}

for (const [label, scheme] of Object.entries(SCHEMES)) {
  for (const n of [1, 2, 3, 4, 5, 8, 11]) {
    for (const deleted of [false, true]) {
      test(`«${label}», ${n}→${n + 1}${deleted ? ", старая удалена" : ""}: заказ, одно кодирование, одна запись`, async () => {
        await readySeason(n, scheme);
        const before = siteShows();
        assert.deepEqual(before, [Array.from({ length: n }, (_, i) => `1:${i + 1}`).join(" ")], "до обновления уже сериал");
        const first = view.siteList([])[0];
        sync.apply(USER.id, { watch: [{ key: `1|${scheme[0]("v1", n)}`, pos: 600000, len: 1500000, at: Date.now() }] });
        if (deleted) {
          cloud.delete("1");
          cleanup.forget(1);
          await refresh();
        }

        add(2, "v2", n + 1, scheme);
        await refresh();
        const r = await order();
        assert.equal(r.status, "partial");
        assert.deepEqual(r.missing_episodes, [n + 1]);
        await orders.submit(r.order_id, {}, USER);
        assert.equal(worker(), 1);
        await refresh();

        assert.equal(uploads, 0);
        assert.deepEqual(siteShows(), [Array.from({ length: n + 1 }, (_, i) => `1:${i + 1}`).join(" ")]);
        const now = view.siteList([])[0];
        assert.equal(now.id, first.id, "адрес прежний");
        const positions = now.files.map(f => sync.getProgress(USER.id, `${now.id}|${f.path}`)?.pos).filter(Boolean);
        assert.deepEqual(positions, [600000]);
      });
    }
  }
}

test("комментарии записи: новая раздача и удалённая старая — те же комментарии", async () => {
  const comments = require("../src/services/comments");
  comments._reset();
  const scheme = Object.values(SCHEMES)[0];
  await readySeason(3, scheme);
  const page = view.siteList([])[0];
  comments.add(String(page.id), { text: "до обновления" }, { id: "u_77", name: "Аня", role: "user" }, 1);
  comments.add("1", { text: "по id раздачи" }, { id: "u_78", name: "Боб", role: "user" }, 1);
  add(2, "v2", 4, scheme);
  await refresh();
  cloud.delete("1");
  cleanup.forget(1);
  await refresh();
  const now = view.siteList([])[0];
  assert.equal(cards.cardKey(now.id), cards.cardKey("2"));
  assert.deepEqual(comments.list(String(now.id), null).comments.map(c => c.text).sort(), ["до обновления", "по id раздачи"]);
  assert.deepEqual(comments.list("2", null).comments.length, 2, "и по id новой раздачи");
});

const DASH = SCHEMES["Show - 09"];

for (const total of [null, 8, 9, 12]) {
  test(`серий в TMDB: ${total ?? "неизвестно"} — новая серия из облака предлагается`, async () => {
    film.season_episodes = total;
    await readySeason(8, DASH);
    add(2, "v2", 9, DASH);
    await refresh();
    const r = await order();
    assert.deepEqual(r.missing_episodes, [9]);
    await orders.submit(r.order_id, {}, USER);
    assert.equal(worker(), 1);
  });
}

test("в облаке ничего нового и число серий неизвестно — «готово»", async () => {
  film.season_episodes = null;
  await readySeason(8, DASH);
  assert.equal((await order()).status, "ready");
});

test("серия уже кодируется — второй раз не предлагается", async () => {
  film.season_episodes = null;
  await readySeason(8, DASH);
  add(2, "v2", 9, DASH);
  await refresh();
  const r = await order();
  await orders.submit(r.order_id, {}, USER);
  assert.notEqual((await order()).status, "proposed");
  assert.equal(hls.next() !== null && hls.next() === null, true, "в очереди одно задание");
});

test("названа серия, которой нет в облаке, — другой не подменяется", async () => {
  await readySeason(8, DASH);
  add(2, "v2", 9, DASH);
  await refresh();
  const r = await order("11");
  assert.equal(r.stored.status, "not_found");
});

test("трекеры упали — то, что в облаке, всё равно предлагается", async () => {
  await readySeason(8, DASH);
  add(2, "v2", 9, DASH);
  await refresh();
  findError = new Error("трекеры недоступны");
  const r = await order();
  assert.equal(r.stored.status, "proposed");
  assert.deepEqual(r.stored.candidates[0].episodes, [9]);
});

const candidate = (hash, episodes = null) => ({
  key: hash, infoHash: hash, magnet: `magnet:?xt=urn:btih:${hash}`, title: "Show", size: 1e9, seeders: 9, tracker: "test", parsed: { episodes }
});

test("трекер нашёл ту же раздачу — без скачивания", async () => {
  await readySeason(8, DASH);
  add(2, "v2", 9, DASH);
  await refresh();
  found = [candidate(btih("v2"))];
  const r = await order();
  assert.equal(r.stored.candidates.length, 1);
  assert.equal(r.stored.candidates[0].tracker, "library");
});

test("трекер обещает больше серий — он первый, часть из облака вторым вариантом", async () => {
  await readySeason(8, DASH);
  add(2, "v2", 9, DASH);
  await refresh();
  found = [candidate(btih("full"), { from: 1, to: 12 }), candidate(btih("other"))];
  const r = await order();
  assert.deepEqual(r.stored.candidates.map(c => c.tracker), ["test", "library", "test"]);
});

test("трекер обещает не больше — сначала облако", async () => {
  await readySeason(8, DASH);
  add(2, "v2", 9, DASH);
  await refresh();
  found = [candidate(btih("same-range"), { from: 1, to: 9 })];
  assert.equal((await order()).stored.candidates[0].tracker, "library");
});

test("скачанная раздача «Show - 09» кодируется, а не падает", async () => {
  await readySeason(8, DASH);
  found = [candidate(btih("v2"))];
  const r = await order();
  add(2, "v2", 9, DASH);
  library.libraryChanged();
  await orders.submit(r.order_id, {}, USER);
  await refresh();
  assert.equal(worker(), 1);
});

test("номера не распознаны — так и сказано, а не «раздача не качается»", async () => {
  found = [candidate(btih("odd"))];
  const r = await order();
  add(2, "odd", 2, [(v, e) => `Pack/${["Начало", "Конец"][e - 1]}.mkv`, () => "Pack"]);
  library.libraryChanged();
  await orders.submit(r.order_id, {}, USER);
  const o = orders._orders.get(r.order_id);
  assert.equal(o.status, "failed");
  assert.equal(o.error.reason, "Не удалось определить номера серий по именам файлов");
});

test("сбой сверки: после повтора — одна запись", async () => {
  await readySeason(8, DASH);
  cards.deps.fingerprint = async () => {
    throw new Error("сеть");
  };
  add(2, "v2", 9, DASH);
  await refresh();
  const f = cloud.get("2").files[8];
  hls.enqueue({ ad_id: "2", path: f.n, size: f.s, hash: btih("v2") });
  worker();
  cards.deps.fingerprint = async link => sha(contents.get(link));
  cards.deps.now = () => Date.now() + 2 * 24 * 3600 * 1000;
  await refresh();
  await refresh();
  assert.equal(view.siteList([]).length, 1);
});

test("единственная «Show - 12» без ведущего нуля срастается с 12–13", async () => {
  const from12 = [(v, e) => `Show ${v}/Show - ${e + 11}.mkv`, () => "Show"];
  await readySeason(1, from12);
  add(2, "v2", 2, from12);
  await refresh();
  const f = cloud.get("2").files[1];
  hls.enqueue({ ad_id: "2", path: f.n, size: f.s, hash: btih("v2") });
  worker();
  await refresh();
  assert.deepEqual(siteShows(), ["1:12 1:13"]);
});

test("фильм не слипается со сборником, где он есть", async () => {
  await readySeason(1, [() => "Alpha (2020)/Alpha.2020.mkv", () => "Alpha (2020)"]);
  add(2, "v2", 2, [(v, e) => `Alpha Duology/${e === 1 ? "Alpha.2020" : "Alpha.II.2022"}.mkv`, () => "Alpha Duology"]);
  await refresh();
  const f = cloud.get("2").files[1];
  hls.enqueue({ ad_id: "2", path: f.n, size: f.s, hash: btih("v2") });
  worker();
  await refresh();
  assert.equal(view.siteList([]).length, 2);
});

// ---- раздача из нескольких сезонов: кодируется только заказанный

const PACKS = {
  "S02E01": (s, e) => `Show.S01-S03/Show.S0${s}E${nn(e)}.mkv`,
  "Season 2/01": (s, e) => `Show Complete/Season ${s}/${nn(e)}.mkv`,
  "2 сезон/1 серия": (s, e) => `Шоу 1-3 сезон/${s} сезон/${e} серия.mkv`,
  "Сезон 2/Серия 1": (s, e) => `Шоу/Сезон ${s}/Серия ${e}.mkv`
};
for (const [label, file] of Object.entries(PACKS)) {
  test(`набор сезонов 1–3 («${label}»): заказ 2-го — качается набор, кодируется только 2-й`, async () => {
    Object.assign(film, { seasons: 3, season: 2, season_episodes: 4 });
    orders._setDeps({
      orderAi: { parseQuery: async () => ({ parsed: { kind: "tv", titles: ["Show"], season: 2, episodes: null, audio: [], confidence: 1 }, via: "rules" }), nameFilm: async () => null }
    });
    found = [{ ...candidate(btih("pack")), title: "Show / Шоу / Сезоны: 1-3 / Серии: 1-12 из 12 [2026, WEB-DL 1080p] MVO", size: 30e9, parsed: undefined }];
    const r = await order();
    assert.equal(r.stored.status, "proposed", r.stored.reason_text || "");
    const files = [];
    for (let s = 1; s <= 3; s++) for (let e = 1; e <= 4; e++) files.push([s, e]);
    add(2, "pack", 0, [() => "", () => "Show Сезоны 1-3"]);
    const m = cloud.get("2");
    m.files = files.map(([s, e], i) => {
      const link = `https://alldebrid.com/f/2x${i}`;
      contents.set(link, `pack/${s}/${e}`);
      return { n: file(s, e), s: 400e6 + i * 1000, l: link };
    });
    m.hash = btih("pack");
    library.libraryChanged();
    await orders.submit(r.order_id, {}, USER);
    const o = orders._orders.get(r.order_id);
    assert.deepEqual(o.files.map(f => f.episode), [1, 2, 3, 4], o.error ? o.error.reason : "");
    assert.ok(o.files.every(f => /2/.test(f.path)), o.files.map(f => f.path).join(", "));
    assert.equal(worker(), 4);
    await refresh();
    assert.deepEqual(siteShows(), ["2:1 2:2 2:3 2:4"]);
  });
}

// ---- разбор имён: лишнего серией не считать

const FILMS = [
  ["Apollo - 13", ["Apollo - 13.mkv"]],
  ["1917", ["1917.mkv"]],
  ["21", ["21.mkv"]],
  ["Oceans", ["Oceans/Oceans 11.mkv", "Oceans/Oceans 12.mkv", "Oceans/Oceans 13.mkv"]],
  ["Blade Runner - 2049", ["Blade Runner - 2049.mkv"]],
  ["Star Wars Episode 4", ["Star Wars Episode 4 - A New Hope.mkv"]],
  ["Dune (2021)", ["Dune (2021)/Dune.2021.1080p.mkv"]],
  ["Movie CD", ["Movie/Movie CD 01.avi", "Movie/Movie CD 02.avi"]],
  ["Kill Bill", ["Kill Bill/Kill Bill - 1.mkv", "Kill Bill/Kill Bill - 2.mkv"]],
  ["Harry Potter", ["HP/Harry Potter - 01 - Philosophers Stone.mkv", "HP/Harry Potter - 02 - Chamber of Secrets.mkv"]],
  ["John Wick Trilogy", ["JW/John Wick - 01.mkv", "JW/John Wick - 02.mkv", "JW/John Wick - 03.mkv"]]
];
for (const [name, files] of FILMS) {
  test(`не сериал: ${files[0]}`, () => {
    assert.notEqual(layoutOf({ name, files: files.map(p => ({ p, s: 4e9 })) }).type, "series");
  });
}

const SHOW = { title: "Show", original: "Show", titles: ["Шоу"] };
const NAMED = [
  ["Show - 09.mkv", [], { season: 1, episode: 9 }],
  ["Show S2 - 09.mkv", [], { season: 2, episode: 9 }],
  ["Show 2 - 09.mkv", [], { season: 2, episode: 9 }],
  ["Show - 09.mkv", ["Show 2 сезон"], { season: 2, episode: 9 }],
  ["Pack/2 сезон/Show - 09.mkv", [], { season: 2, episode: 9 }],
  ["Show - 09 - The Return.mkv", [], { season: 1, episode: 9 }],
  ["Show II - 09.mkv", [], null],
  ["Show Part 2 - 03.mkv", [], null],
  ["Show - 03.mkv", ["Show Final Season"], null],
  ["Show OVA - 01.mkv", [], null],
  ["Pack/Specials/Show - 01.mkv", [], null],
  ["Show - 05.mkv", ["Show S01-S03"], null],
  ["Other Show - 09.mkv", ["Show"], null],
  ["Show - 1080p.mkv", [], null],
  ["Show - 01-02.mkv", [], null],
  ["Шоу/Шоу 2/03.mkv", ["Шоу / Show / Сезоны: 1-3"], { season: 2, episode: 3 }],
  ["Show/Other 2/03.mkv", ["Show / Сезоны: 1-3"], null]
];
for (const [file, names, want] of NAMED) {
  test(`серия заказа: ${file}${names.length ? ` в «${names[0]}»` : ""}`, () => {
    assert.deepEqual(episodeByName(SHOW, file, names), want);
  });
}

test("своё «2», «II» и число в названии сериала — не сезон", () => {
  assert.deepEqual(episodeByName({ title: "Show 2", original: "Show 2" }, "Show 2 - 04.mkv"), { season: 1, episode: 4 });
  assert.deepEqual(episodeByName({ title: "Overlord II", original: "Overlord II" }, "Overlord II - 04.mkv"), { season: 1, episode: 4 });
  assert.deepEqual(episodeByName({ title: "Kaiju No. 8", original: "Kaiju No. 8" }, "Kaiju No. 8 - 04.mkv"), { season: 1, episode: 4 });
  assert.equal(episodeByName({ title: "Area 88", original: "Area 88" }, "Area 88.mkv", ["Area 88"]), null);
  assert.equal(markOf("00.mkv"), null);
});

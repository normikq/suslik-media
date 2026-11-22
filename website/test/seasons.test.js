"use strict";

// Один сериал — одна страница (docs/HLS.md §21.6): сезоны отдельными раздачами.

const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-seasons-test-"));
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
const ai = require("../src/services/aititle");
const L = require("../public/library-model.js");
const W = require("../public/watch.js");
const manifest = require("../../docs/hls-fixtures/manifest.json");

const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const btih = s => crypto.createHash("sha1").update(String(s)).digest("hex");
const nn = e => String(e).padStart(2, "0");
const USER = "u_1";
const contents = new Map();

test.beforeEach(() => {
  cloud.clear();
  contents.clear();
  alldebrid.treeCache.clear();
  hls._reset();
  cards._reset();
  sync._reset();
  index._reset();
  orders._reset();
  ai._reset();
  cards.deps.fingerprint = async link => sha(contents.get(link));
  library.libraryChanged();
});

/** files: [[путь, содержимое]] */
function add(id, name, files) {
  const list = files.map(([p, body], i) => {
    const link = `https://alldebrid.com/f/${id}x${i}`;
    contents.set(link, body);
    return { n: p, s: 400e6 + (parseInt(sha(body).slice(0, 6), 16) % 1000000), l: link };
  });
  cloud.set(String(id), { id, filename: name, status: "Ready", statusCode: 4, size: list.reduce((n, f) => n + f.s, 0), hash: btih(`${id}/${name}`), files: list });
}

async function refresh() {
  for (let i = 0; i < 2; i++) {
    library.libraryChanged();
    await library.getLibrary();
    await cards.idle();
  }
}

/** Закодировать файлы раздачи (все или перечисленные номера). → сколько кодирований. */
async function encode(id, only = null) {
  const m = cloud.get(String(id));
  m.files.forEach((f, i) => {
    if (!only || only.includes(i + 1)) hls.enqueue({ ad_id: String(id), path: f.n, size: f.s, hash: m.hash });
  });
  let n = 0;
  for (let job; (job = hls.next());) {
    const f = cloud.get(String(job.ad_id)).files.find(x => x.n === job.path);
    const p = hls.handleProbe(job.job_id, { fingerprint: sha(contents.get(f.l)), duration_ms: 1500000, format: {}, streams: [] });
    if (p.action !== "encode") continue;
    n++;
    hls.done({ job_id: job.job_id, hls_id: p.hls_id, profile: p.profile, manifest, bytes: 1, manifest_sha256: "a".repeat(64) });
  }
  await refresh();
  return n;
}

/** Раздача целиком готова. files: число серий и file(e) → путь. */
async function ready(id, name, file, count = 3, tag = id) {
  add(id, name, Array.from({ length: count }, (_, i) => [file(i + 1), `${tag}/${i + 1}`]));
  await refresh();
  await encode(id);
}

const list = () => view.siteList([]);
const episodes = m => {
  const pl = L.buildPlaylist(m);
  return pl.type === "series" ? pl.seasons.flatMap(s => s.items.map(x => ({ key: `${s.season}:${x.episode}`, file: x.file }))) : [];
};
const keys = m => episodes(m).map(x => x.key).join(" ");
const playing = (id, p) => {
  const v = view.variant(id, p);
  return v && hls.statusFor(v.ref, v.path).hls_id;
};
const watch = (key, pos, at = Date.now()) => sync.apply(USER, { watch: [{ key, pos, len: 1500000, at }] });
const place = key => sync.getProgress(USER, key)?.pos ?? null;

const SCHEMES = {
  "Show.S02E01": [s => `Show.S0${s}.1080p`, (s, e) => `Show.S0${s}.1080p/Show.S0${s}E${nn(e)}.mkv`],
  "Season 2/01": [() => "Show 1080p", (s, e) => `Show/Season ${s}/${nn(e)}.mkv`],
  "01 с одинаковыми путями": [s => `Show Season ${s}`, (s, e) => `${nn(e)}.mkv`],
  "Show - 01 с одинаковыми путями": [s => `Show S0${s}`, (s, e) => `Show - ${nn(e)}.mkv`],
  "Show 2 - 01": [s => (s === 1 ? "Show" : `Show ${s}`), (s, e) => `Show${s === 1 ? "" : ` ${s}`} - ${nn(e)}.mkv`],
  "Show II": [s => ["Show", "Show II", "Show III"][s - 1], (s, e) => `${nn(e)}.mkv`],
  "2 сезон": [s => `Шоу ${s} сезон`, (s, e) => `Шоу ${e} серия.mkv`],
  "папка 2 сезон": [() => "Шоу", (s, e) => `Шоу/${s} сезон/${e} серия.mkv`]
};
const ORDERS = [[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]];

for (const [label, [name, file]] of Object.entries(SCHEMES)) {
  for (const order of ORDERS) {
    test(`«${label}», сезоны появились ${order.join(",")}: одна страница, у каждой серии своё видео и место`, async () => {
      const played = new Map();
      for (const s of order) {
        const id = 100 + order.indexOf(s);
        await ready(id, name(s), e => file(s, e), 3, `s${s}`);
        for (let e = 1; e <= 3; e++) {
          played.set(`${s}:${e}`, hls.statusFor(id, file(s, e)).hls_id);
          watch(`${id}|${file(s, e)}`, s * 100000 + e * 1000);
        }
        cloud.delete(String(id));
        cleanup.forget(id);
        await refresh();
      }
      const all = list();
      assert.equal(all.length, 1);
      const m = all[0];
      assert.equal(m.id, 100, "id первой появившейся раздачи");
      assert.equal(keys(m), "1:1 1:2 1:3 2:1 2:2 2:3 3:1 3:2 3:3");
      for (const x of episodes(m)) {
        const [s, e] = x.key.split(":").map(Number);
        assert.equal(playing(m.id, x.file.path), played.get(x.key), `видео ${x.key}`);
        assert.equal(place(`${m.id}|${x.file.path}`), s * 100000 + e * 1000, `место ${x.key}`);
        // прежний адрес этой серии
        const id = 100 + order.indexOf(s);
        if (id !== m.id) {
          assert.equal(playing(id, file(s, e)), played.get(x.key), `прежний адрес ${x.key}`);
          const { q } = W.fromOldAddress(L.buildPlaylist(m), [], String(id), { f: file(s, e) });
          assert.equal(q.f, x.file.path, `ссылка ?f= ${x.key}`);
        }
      }

      cards.flush();
      cards._reset({ reload: true });
      await refresh();
      assert.deepEqual(list().map(keys), [keys(m)], "перезапуск ничего не меняет");
    });
  }
}

const S = s => e => `Show.S0${s}/Show.S0${s}E${nn(e)}.mkv`;
const BARE = e => `${nn(e)}.mkv`;

test("имя записи без сезона, число сезонов — для кнопки «Удалить все сезоны»", async () => {
  await ready(1, "Show.S01.1080p", S(1));
  await ready(2, "Show.S02.1080p", S(2));
  const m = list()[0];
  assert.equal(m.name, "Show.1080p");
  assert.equal(m.seasons, 2);
  assert.equal(view.item(1).name, "Show.1080p");
});

test("прежний адрес сезона открывает его, а не первый", async () => {
  await ready(1, "Show Season 1", BARE);
  await ready(2, "Show Season 2", BARE);
  const pl = L.buildPlaylist(list()[0]);
  const { q, own } = W.fromOldAddress(pl, [], "2", { f: null, s: 1, e: 2 });
  assert.equal(q.s, 2, "прежде сезон мог называться первым");
  assert.deepEqual(own.map(x => x.season), [2, 2, 2]);
});

test("место, записанное под прежним id с одинаковым путём, попадает своему сезону", async () => {
  await ready(1, "Show Season 1", BARE);
  await ready(2, "Show Season 2", BARE);
  watch("2|02.mkv", 555000);
  const eps = episodes(list()[0]);
  const at = key => place(`1|${eps.find(x => x.key === key).file.path}`);
  assert.equal(at("2:2"), 555000);
  assert.equal(at("1:2"), null);
});

test("новая серия второго сезона входит в ту же запись, старые не кодируются", async () => {
  await ready(1, "Show Season 1", BARE, 3, "a");
  await ready(2, "Show Season 2", BARE, 3, "b");
  add(3, "Show Season 2", [1, 2, 3, 4].map(e => [`upd/${nn(e)}.mkv`, `b/${e}`]));
  await refresh();
  assert.equal(await encode(3, [4]), 1);
  assert.deepEqual(list().map(keys), ["1:1 1:2 1:3 2:1 2:2 2:3 2:4"]);
});

test("обновление сезона без слова «сезон»: номер сезона узнаётся по содержимому", async () => {
  await ready(1, "Show Season 1", BARE, 3, "a");
  await ready(2, "Show Season 2", BARE, 3, "b");
  add(3, "Show", [1, 2, 3, 4].map(e => [`upd/${nn(e)}.mkv`, `b/${e}`]));
  await refresh();
  assert.equal(await encode(3, [4]), 1);
  assert.deepEqual(list().map(keys), ["1:1 1:2 1:3 2:1 2:2 2:3 2:4"]);
});

test("серия отдельной раздачей входит в тот же сериал", async () => {
  await ready(1, "Show.S01.1080p", S(1), 8);
  add(2, "Show.S01E09.1080p", [["Show.S01E09.1080p.mkv", "e9"]]);
  await refresh();
  await encode(2);
  assert.deepEqual(list().map(keys), ["1:1 1:2 1:3 1:4 1:5 1:6 1:7 1:8 1:9"]);
});

test("перекодированная раздача с одной готовой новой серией — та же страница, старое видео остаётся", async () => {
  await ready(1, "Show.S01.1080p", S(1), 3, "old");
  const old = hls.statusFor(1, S(1)(1)).hls_id;
  add(2, "Show.S01.1080p", [1, 2, 3, 4].map(e => [`new/Show.S01E${nn(e)}.mkv`, `new/${e}`]));
  await refresh();
  assert.equal(await encode(2, [4]), 1);
  const m = list();
  assert.deepEqual(m.map(keys), ["1:1 1:2 1:3 1:4"]);
  assert.equal(playing(1, episodes(m[0])[0].file.path), old);
});

test("набор 1–2 сезонов с готовым вторым входит к готовому первому", async () => {
  await ready(1, "Show.S01.1080p", S(1), 3, "a");
  add(2, "Show.S01-S02.1080p", [1, 2].flatMap(s => [1, 2, 3].map(e => [`pack/Show.S0${s}E${nn(e)}.mkv`, `${s === 1 ? "a" : "b"}/${e}`])));
  await refresh();
  assert.equal(await encode(2, [4, 5, 6]), 3);
  assert.deepEqual(list().map(keys), ["1:1 1:2 1:3 2:1 2:2 2:3"]);
});

test("две версии первого сезона: второй входит в версию того же разрешения", async () => {
  await ready(1, "Show.S01.720p", S(1), 3, "low");
  await ready(2, "Show.S01.1080p", e => `hi/Show.S01E${nn(e)}.mkv`, 3, "high");
  await ready(3, "Show.S02.1080p", S(2), 3, "two");
  const all = list().sort((a, b) => a.id - b.id);
  assert.deepEqual(all.map(m => [m.id, keys(m)]), [[1, "1:1 1:2 1:3"], [2, "1:1 1:2 1:3 2:1 2:2 2:3"]]);
});

test("русское и английское название связывает номер TMDB", async () => {
  add(1, "Бегущие 1 сезон", [1, 2].map(e => [`ru/Бегущие ${e} серия.mkv`, `ru/${e}`]));
  add(2, "Edgerunners.S02", [1, 2].map(e => [`en/Edgerunners.S02E${nn(e)}.mkv`, `en/${e}`]));
  index.add("tv", 105248, 1);
  index.add("tv", 105248, 2);
  await refresh();
  await encode(1);
  await encode(2);
  assert.equal(list().length, 1);
});

test("названия сериала из заказа связывают записи", async () => {
  await ready(1, "Бегущие по краю 1 сезон", e => `ru/${e} серия.mkv`);
  add(2, "Edgerunners.S02", [1, 2].map(e => [`en/Edgerunners.S02E${nn(e)}.mkv`, `en/${e}`]));
  await refresh();
  cards.setSeries("2", { tmdb: "tv:105248", titles: ["Бегущие по краю", "Edgerunners"] });
  await encode(2);
  assert.equal(list().length, 1);
});

test("принятый от ИИ сезон первой части не перекрашивает вторую", async t => {
  await ready(1, "Show Season 1", BARE, 3, "a");
  t.mock.method(ai, "resultFor", id => (String(id) === "1" ? { status: "accepted", base: "Show", kind: "series", season: 1 } : null));
  await ready(2, "Show Season 2", BARE, 3, "b");
  assert.deepEqual(list().map(keys), ["1:1 1:2 1:3 2:1 2:2 2:3"]);
});

test("ответ ИИ, принятый после объединения, сезоны не меняет", async t => {
  await ready(1, "Show Season 1", BARE, 3, "a");
  await ready(2, "Show Season 2", BARE, 3, "b");
  t.mock.method(ai, "resultFor", () => ({ status: "accepted", base: "Show", kind: "series", season: 2 }));
  assert.deepEqual(list().map(keys), ["1:1 1:2 1:3 2:1 2:2 2:3"]);
});

test("одинаковый путь бонуса у сезонов — два файла", async () => {
  for (const s of [1, 2]) {
    add(s, `Show.S0${s}`, [...[1, 2, 3].map(e => [S(s)(e), `${s}/${e}`]), ["Extras/NCOP.mkv", `op${s}`]]);
    await refresh();
    await encode(s);
  }
  const m = list();
  assert.equal(m.length, 1);
  assert.equal(m[0].files.filter(f => f.path.includes("NCOP")).length, 2);
});

test("заказ второго сезона видит готовое записи сериала и не путает сезоны", async () => {
  await ready(1, "Show Season 1", BARE, 3, "a");
  await ready(2, "Show Season 2", BARE, 2, "b");
  index.add("tv", 77, 1);
  const film = { type: "tv", id: 77, title: "Show", original: "Show", year: 2026, seasons: 2, season_episodes: 2 };
  for (const [season, count] of [[2, 2], [1, 3]]) {
    const f = { ...film, season, season_episodes: count };
    orders._setDeps({
      orderAi: { parseQuery: async () => ({ parsed: { kind: "tv", titles: ["Show"], season, episodes: null, audio: [], confidence: 1 }, via: "rules" }), nameFilm: async () => null },
      tmdb: { resolveFilm: async () => ({ status: "one", film: f }), filmById: async () => f }
    });
    const r = await orders.lookup({ query: "Show" }, { id: USER, role: "admin" });
    assert.equal(r.status, "ready", `сезон ${season}`);
    assert.deepEqual(r.available.map(a => a.episode), Array.from({ length: count }, (_, i) => i + 1));
  }
});

test("отмена: сезоны снова отдельно, просмотренное после объединения — у своего", async () => {
  await ready(1, "Show Season 1", BARE, 3, "a");
  await ready(2, "Show Season 2", BARE, 3, "b");
  const second = episodes(list()[0]).find(x => x.key === "2:2").file.path;
  watch(`1|${second}`, 777000);
  cards.unmerge(cards.merges().at(-1).n);
  await refresh();
  assert.equal(list().length, 2, "снова не склеиваются");
  const own = list().find(m => m.id === 2);
  assert.equal(place(`2|${episodes(own)[1].file.path}`), 777000);
});

test("к скрытой записи новый сезон её не возвращает", async () => {
  await ready(1, "Show.S01", S(1));
  cloud.clear();
  await refresh();
  cards.hide("1");
  await ready(2, "Show.S02", S(2));
  assert.deepEqual(list().map(m => [m.id, keys(m)]), [[2, "2:1 2:2 2:3"]]);
});

test("id выдан заново уже известной раздаче с теми же путями: места не смешиваются", async () => {
  await ready(1, "Show Season 1", BARE, 3, "a");
  watch("1|01.mkv", 111000);
  await ready(2, "Alpha Season 2", BARE, 3, "b");
  watch("2|01.mkv", 222000, Date.now() - 5000);
  const again = cloud.get("2");
  cloud.clear();
  await refresh();
  cloud.set("1", { ...again, id: 1 }); // id первой записи выдан второй раздаче
  alldebrid.treeCache.clear();
  await refresh();
  const at = id => {
    const m = list().find(x => x.id === id);
    return place(`${id}|${episodes(m)[0].file.path}`);
  };
  assert.equal(at(1), 111000);
  assert.equal(at(2), 222000);
  assert.equal(place("1|01.mkv"), 222000, "приложение видит место своей раздачи");
});

test("id записи выдан заново раздаче её же другого сезона", async () => {
  await ready(1, "Show Season 1", BARE, 3, "a");
  await ready(2, "Show Season 2", BARE, 3, "b");
  watch("1|01.mkv", 111000);
  watch("2|01.mkv", 222000, Date.now() - 5000);
  const again = cloud.get("2");
  cloud.clear();
  await refresh();
  cloud.set("1", { ...again, id: 1 });
  alldebrid.treeCache.clear();
  await refresh();
  const at = key => place(`1|${episodes(list()[0]).find(x => x.key === key).file.path}`);
  assert.equal(at("1:1"), 111000);
  assert.equal(at("2:1"), 222000);
});

const ep = (root, title, s) => e => `${root}/${title}.S0${s}E${nn(e)}.mkv`;
const APART = {
  "разные сериалы": [["Alpha.S01", ep("a", "Alpha", 1)], ["Beta.S02", ep("b", "Beta", 2)]],
  "ответвление": [["Naruto.S01", ep("a", "Naruto", 1)], ["Naruto.Shippuden.S02", ep("b", "Naruto.Shippuden", 2)]],
  "ремейк через 26 лет": [["Galactica (1978) S01", ep("a", "Galactica", 1)], ["Galactica (2004) S02", ep("b", "Galactica", 2)]],
  "страны US и UK": [["The.Office.UK.S01", ep("a", "The.Office", 1)], ["The.Office.US.S02", ep("b", "The.Office", 2)]],
  "вторая версия того же сезона": [["Show.S01.720p", ep("a", "Show", 1)], ["Show.S01.1080p", ep("b", "Show", 1)]],
  "«Название 3» без второго": [["Lupin", e => `a/Lupin - ${nn(e)}.mkv`], ["Lupin 3", e => `b/Lupin 3 - ${nn(e)}.mkv`]],
  "Part 2 без номера сезона": [["Show", e => `a/Show - ${nn(e)}.mkv`], ["Show Part 2", e => `b/Show - ${nn(e + 3)}.mkv`]],
  "OVA": [["Show", e => `a/Show - ${nn(e)}.mkv`], ["Show OVA", e => `b/Show OVA - ${nn(e + 3)}.mkv`]],
  "далёкие номера одного сезона": [["One Piece", e => `a/One Piece - ${nn(e)}.mkv`], ["One Piece", e => `b/One Piece - ${e + 100}.mkv`]],
  "безымянные папки": [["Season 1", BARE], ["Season 2", e => `x/${nn(e)}.mkv`]]
};
for (const [label, parts] of Object.entries(APART)) {
  test(`не склеивается: ${label}`, async () => {
    for (let i = 0; i < parts.length; i++) await ready(i + 1, parts[i][0], parts[i][1]);
    assert.equal(list().length, 2);
  });
}

test("не склеивается: одно название, разные номера TMDB", async () => {
  index.add("tv", 1, 1);
  index.add("tv", 2, 2);
  await ready(1, "One.Piece.S01", ep("a", "One.Piece", 1));
  await ready(2, "One.Piece.S02", ep("b", "One.Piece", 2));
  assert.equal(list().length, 2);
});

test("не склеивается: части фильма", async () => {
  await ready(1, "Dune (2021)", () => "Dune.2021.mkv", 1);
  await ready(2, "Dune 2 (2024)", () => "Dune.2.2024.mkv", 1);
  assert.equal(list().length, 2);
});

"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-posters-ru-"));
process.env.TMDB_API_KEY = "test-tmdb-key";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

// Название по-русски из переводов TMDB: title_ru — подпись плитки, title — ещё и запасное английское (баннер)
const SEARCH = {
  "dune": { id: 1, media_type: "movie", title: "Dune", original_title: "Dune", original_language: "en", poster_path: "/d.jpg" },
  "frieren": { id: 2, media_type: "tv", name: "Frieren: Beyond Journey's End", original_name: "葬送のフリーレン", original_language: "ja", poster_path: "/f.jpg" },
  "brat": { id: 3, media_type: "movie", title: "Brother", original_title: "Брат", original_language: "ru", poster_path: "/b.jpg" },
  "broken": { id: 4, media_type: "movie", title: "Broken", original_language: "en", poster_path: "/x.jpg" }
};
const COLLECTION = {
  "jumanji welcome to the jungle": {
    id: 11, media_type: "movie", title: "Джуманджи: Зов джунглей",
    original_title: "Jumanji: Welcome to the Jungle", original_language: "en", release_date: "2017-12-20"
  },
  "jumanji the next level": {
    id: 12, media_type: "movie", title: "Jumanji: The Next Level",
    original_title: "Jumanji: The Next Level", original_language: "en", release_date: "2019-12-13"
  },
  "film": { id: 13, media_type: "movie", title: "Film", original_title: "Film", release_date: "2017-01-01" },
  "blade runner 2049": {
    id: 14, media_type: "movie", title: "Blade Runner 2049", original_title: "Blade Runner 2049", release_date: "2017-10-06"
  },
  "1917": { id: 15, media_type: "movie", title: "1917", original_title: "1917", release_date: "2019-12-25" },
  "300": { id: 16, media_type: "movie", title: "300", original_title: "300", release_date: "2006-12-09" },
  "x": { id: 17, media_type: "movie", title: "X", original_title: "X", release_date: "2022-03-18" },
  "железный человек 2": {
    id: 18, media_type: "movie", title: "Железный человек 2", original_title: "Iron Man 2", release_date: "2010-05-07"
  }
};
const TRANSLATIONS = {
  "/movie/1": [
    { iso_639_1: "ru", iso_3166_1: "UA", data: { title: "Дюна (UA)" } },
    { iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Дюна", overview: "" } },
    { iso_639_1: "en", iso_3166_1: "US", data: { title: "Dune" } }],
  "/tv/2": [
    { iso_639_1: "ru", iso_3166_1: "RU", data: { name: "" } },
    { iso_639_1: "en", iso_3166_1: "US", data: { name: "Frieren: Beyond Journey's End" } }],
  "/movie/3": [],
  "/movie/11": [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Джуманджи: Зов джунглей" } }],
  "/movie/12": [],
  "/movie/18": [{ iso_639_1: "ru", iso_3166_1: "RU", data: { title: "Железный человек 2" } }]
};
let brokenCalls = 0;
const collectionSearches = [];
const imageCalls = [];

axios.get = async (url, { params }) => {
  if (params.language === "ru-RU" && /\/search\/(?:multi|movie)$/.test(url)) {
    const query = params.query.toLowerCase();
    collectionSearches.push({ query, year: params.primary_release_year ?? null });
    const film = query === "film" && url.endsWith("/multi") ? null : COLLECTION[query];
    const otherPart = { ...COLLECTION["jumanji the next level"], release_date: "2017-01-01" };
    return { data: { results: [otherPart, film].filter(Boolean) } };
  }
  if (url.endsWith("/search/multi")) {
    assert.equal(params.language, undefined); // постеры не меняются: поиск без языка
    return { data: { results: [SEARCH[params.query.toLowerCase()]].filter(Boolean) } };
  }
  const m = /\/3(\/\w+\/\d+)\/translations$/.exec(url);
  if (m && TRANSLATIONS[m[1]]) return { data: { id: 1, translations: TRANSLATIONS[m[1]] } };
  if (m && Number(m[1].split("/").pop()) >= 13) return { data: { translations: [] } };
  if (m && m[1] === "/movie/4") brokenCalls++;
  if (url.endsWith("/movie/11")) return { data: { runtime: 119, credits: {} } };
  if (url.endsWith("/images")) {
    imageCalls.push(url);
    return {
      data: {
        backdrops: [{ file_path: "/bg.jpg", iso_639_1: null, width: 1920 }],
        logos: [{ file_path: "/logo.png", iso_639_1: "ru" }]
      }
    };
  }
  const hero = Object.values(SEARCH).find(item => url.endsWith("/" + item.media_type + "/" + item.id));
  if (hero) return { data: hero };
  if (/\/3\/\w+\/\d+$/.test(url)) return { data: {} };
  throw new Error("HTTP 500");
};

const { searchPoster } = require("../src/services/posters");

test("posters: русское название из перевода ru-RU", async () => {
  const b = await searchPoster("Dune");
  assert.equal(b.title_ru, "Дюна");
  assert.equal(b.title, "Дюна");
  assert.equal((await searchPoster("Dune", { hero: true })).title, "Дюна");
});

test("posters: перевода нет — title_ru пуст, в баннере название из поиска, а не японский оригинал", async () => {
  const b = await searchPoster("Frieren", { hero: true });
  assert.equal(b.title_ru, null);
  assert.equal(b.title, "Frieren: Beyond Journey's End");
});

test("posters: русский фильм без перевода — оригинальное название", async () => {
  assert.equal((await searchPoster("Brat")).title_ru, "Брат");
});

test("карточка по TMDB ID использует подтверждённый русский перевод или русский оригинал", async () => {
  for (const [tid, title] of [["tmdb:movie:1", "Дюна"], ["tmdb:movie:3", "Брат"]]) {
    const hero = await searchPoster("", { hero: true, tid });
    assert.equal(hero.title, title);
    assert.equal(hero.title_ru, title);
  }
});

test("posters: переводы не пришли — название из поиска, ответ не запоминается", async () => {
  const b = await searchPoster("Broken");
  assert.equal(b.title, "Broken");
  assert.equal(b.title_ru, null);
  await searchPoster("Broken");
  assert.equal(brokenCalls, 2);
});

test("posters: часть сборника находится по оригинальному названию и году даже без постера", async () => {
  const part = await searchPoster("02.Зов.джунглей.Jumanji.Welcome.To.The.Jungle.2017.1080p.mkv", { collectionPart: true });
  assert.equal(part.title_ru, "Джуманджи: Зов джунглей");
  assert.equal(part.original, "Jumanji: Welcome to the Jungle");
  assert.equal(part.runtime, 119);
  assert.equal(part.poster, null);
});

test("posters: у части сборника без перевода и хронометража остаётся оригинальное название", async () => {
  const part = await searchPoster("03.Jumanji.The.Next.Level.2019.mkv", { collectionPart: true });
  assert.equal(part.title_ru, null);
  assert.equal(part.original, "Jumanji: The Next Level");
  assert.equal(part.runtime, undefined);
  const missing = await searchPoster("Missing.Film.2017.mkv", { collectionPart: true });
  assert.equal(missing.original, null);
});

test("posters: разрешение и битрейт не подменяют год выхода части сборника", async () => {
  const start = collectionSearches.length;
  const part = await searchPoster("01.Film.2017.1920x1080.mkv", { collectionPart: true });
  assert.equal(part.original, "Film");
  assert.equal(part.year, "2017");
  assert.deepEqual(collectionSearches.slice(start), [{ query: "film", year: null }, { query: "film", year: 2017 }]);

  const withoutYear = collectionSearches.length;
  const untagged = await searchPoster("Film.1920x1080.mkv", { collectionPart: true });
  assert.equal(untagged.original, "Film");
  assert.deepEqual(collectionSearches.slice(withoutYear), [{ query: "film", year: null }, { query: "film", year: null }]);
  for (const tag of ["1920×1080", "1920p", "2000kbps"]) {
    const start = collectionSearches.length;
    const part = await searchPoster(`Film.${tag}.mkv`, { collectionPart: true });
    assert.equal(part.original, "Film");
    assert.equal(collectionSearches.length, start); // то же имя без года, найдено в кэше
  }
});

test("posters: сохраняет числа в названии и снимает номер перед дефисом", async () => {
  for (const [file, title, year] of [
    ["1 - Jumanji.Welcome.To.The.Jungle.2017.mkv", "Jumanji: Welcome to the Jungle", "2017"],
    ["10 - Jumanji.Welcome.To.The.Jungle.2017.mkv", "Jumanji: Welcome to the Jungle", "2017"],
    ["Blade.Runner.2049.2017.mkv", "Blade Runner 2049", "2017"],
    ["1917.2019.mkv", "1917", "2019"],
    ["300.2006.mkv", "300", "2006"]
  ]) {
    const part = await searchPoster(file, { collectionPart: true });
    assert.equal(part.original, title, file);
    assert.equal(part.year, year, file);
  }
});

test("posters: не ищет часть сборника по одиночному латинскому слову", async () => {
  const start = collectionSearches.length;
  const part = await searchPoster("Форсаж X 2023.mkv", { collectionPart: true });
  assert.equal(part.original, null);
  assert.deepEqual(collectionSearches.slice(start), [{ query: "форсаж x", year: null }, { query: "форсаж x", year: 2023 }]);
});

test("posters: сохраняет номер фильма в обеих частях двуязычного названия", async () => {
  const start = collectionSearches.length;
  const part = await searchPoster("Железный человек 2 Iron Man 2 2010.mkv", { collectionPart: true });
  assert.equal(part.title_ru, "Железный человек 2");
  assert.equal(part.original, "Iron Man 2");
  assert.equal(collectionSearches[start].query, "iron man 2");
  assert.equal(collectionSearches.at(-1).query, "железный человек 2");
});

test("posters: данные части доступны без запроса изображений, изображения загружаются с hero", async () => {
  const start = imageCalls.length;
  const file = "Jumanji.Welcome.To.The.Jungle.2016.mkv";
  const part = await searchPoster(file, { collectionPart: true });
  assert.equal(part.runtime, 119);
  assert.equal(part.year, "2017");
  assert.equal(part.title_ru, "Джуманджи: Зов джунглей");
  assert.equal(part.original, "Jumanji: Welcome to the Jungle");
  assert.equal(part.backdrop, null);
  assert.equal(part.logo, undefined);
  assert.equal(imageCalls.length, start);

  const hero = await searchPoster(file, { collectionPart: true, hero: true });
  assert.equal(hero.runtime, 119);
  assert.equal(hero.backdrop, "/api/poster/img/w1280/bg.jpg");
  assert.equal(hero.logo, "/api/poster/img/w500/logo.png");
  assert.deepEqual(imageCalls.slice(start), ["https://api.themoviedb.org/3/movie/11/images"]);
});

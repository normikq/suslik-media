"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-order-tmdb-test-"));
process.env.TMDB_API_KEY = "test-tmdb-key";
process.env.ORDER_TICKER = "false";

const t = require("../src/services/order-tmdb");

function makeFake({
  searchMovie = () => [],
  searchTv = () => [],
  searchMulti = () => [],
  movies = {},
  tvs = {},
  seasons = {},
} = {}) {
  const calls = [];
  const fn = async (url, params = {}) => {
    calls.push({ url, params });
    if (url.endsWith("/search/movie")) {
      return { results: typeof searchMovie === "function" ? searchMovie(params) : searchMovie };
    }
    if (url.endsWith("/search/tv")) {
      return { results: typeof searchTv === "function" ? searchTv(params) : searchTv };
    }
    if (url.endsWith("/search/multi")) {
      return { results: typeof searchMulti === "function" ? searchMulti(params) : searchMulti };
    }
    const seasonMatch = url.match(/\/tv\/(\d+)\/season\/(\d+)$/);
    if (seasonMatch) {
      const key = `${seasonMatch[1]}:${seasonMatch[2]}`;
      if (seasons[key]) return seasons[key];
      throw Object.assign(new Error("404"), { status: 404 });
    }
    const movieMatch = url.match(/\/movie\/(\d+)$/);
    if (movieMatch) {
      const id = Number(movieMatch[1]);
      if (movies[id]) return movies[id];
      throw Object.assign(new Error("404"), { status: 404 });
    }
    const tvMatch = url.match(/\/tv\/(\d+)$/);
    if (tvMatch) {
      const id = Number(tvMatch[1]);
      if (tvs[id]) return tvs[id];
      throw Object.assign(new Error("404"), { status: 404 });
    }
    throw Object.assign(new Error("404"), { status: 404 });
  };
  return { fn, calls };
}

test("(a) известный год: поиск фильма с primary_release_year возвращает status one и детали", async () => {
  t._reset();
  const { fn, calls } = makeFake({
    searchMovie: (params) =>
      params.primary_release_year === 2021
        ? [{ id: 438631, title: "Дюна", original_title: "Dune", release_date: "2021-09-15", popularity: 50 }]
        : [],
    movies: {
      438631: {
        id: 438631,
        title: "Дюна",
        original_title: "Dune",
        release_date: "2021-09-15",
        runtime: 155,
        credits: { crew: [{ job: "Director", name: "Режиссёр N" }] },
        poster_path: "/p.jpg",
      },
    },
  });
  t._setHttp(fn);

  const res = await t.resolveFilm({ kind: "movie", titles: ["Дюна"], year: 2021 });
  assert.equal(res.status, "one");
  assert.equal(res.film.id, 438631);
  assert.equal(res.film.year, 2021);
  assert.equal(res.film.director, "Режиссёр N");
  assert.equal(res.film.runtime_min, 155);
  assert.ok(calls[0].url.endsWith("/search/movie"));
  assert.equal(calls[0].params.primary_release_year, 2021);
});

test("(a2) известный год: если везде только другой год, сам не выбирает — спрашивает «Вы имели в виду?»", async () => {
  t._reset();
  const wrongMovie = [{ id: 841, title: "Дюна", release_date: "1984-12-14" }];
  const { fn } = makeFake({
    searchMovie: wrongMovie,
    searchTv: wrongMovie,
    searchMulti: [{ id: 841, media_type: "movie", title: "Дюна", release_date: "1984-12-14" }],
  });
  t._setHttp(fn);

  const res = await t.resolveFilm({ kind: "movie", titles: ["Дюна"], year: 2021 });
  assert.equal(res.status, "many");
  assert.deepEqual(res.choices.map(c => c.id), [841]);
});

test("(b) Айда: точное совпадение сериала побеждает частичное совпадение фильма", async () => {
  t._reset();
  const { fn } = makeFake({
    searchTv: [{ id: 1, name: "Айда!", original_name: "Ayda", first_air_date: "2026-03-01", popularity: 5 }],
    searchMovie: [{ id: 2, title: "Опера Айда", original_title: "Opera Ayda", release_date: "2026-01-10", popularity: 20 }],
    tvs: {
      1: {
        id: 1,
        name: "Айда!",
        original_name: "Ayda",
        first_air_date: "2026-03-01",
        created_by: [{ name: "Автор" }],
        episode_run_time: [50],
        poster_path: "/p.jpg",
      },
    },
  });
  t._setHttp(fn);

  const res = await t.resolveFilm({ kind: "unknown", titles: ["Айда"], year: 2026 });
  assert.equal(res.status, "one");
  assert.equal(res.film.type, "tv");
  assert.equal(res.film.id, 1);
});

test("(c) несколько равноценных кандидатов: возвращает status many и choices", async () => {
  t._reset();
  const { fn } = makeFake({
    searchMovie: [
      { id: 841, title: "Dune", release_date: "1984-12-14", popularity: 10 },
      { id: 438631, title: "Dune", release_date: "2021-09-15", popularity: 12 },
    ],
    movies: {
      841: {
        id: 841,
        title: "Dune",
        original_title: "Dune",
        release_date: "1984-12-14",
        runtime: 137,
        credits: { crew: [{ job: "Director", name: "Режиссёр 1984" }] },
        poster_path: "/p.jpg",
      },
      438631: {
        id: 438631,
        title: "Dune",
        original_title: "Dune",
        release_date: "2021-09-15",
        runtime: 155,
        credits: { crew: [{ job: "Director", name: "Режиссёр 2021" }] },
        poster_path: "/p.jpg",
      },
    },
  });
  t._setHttp(fn);

  const res = await t.resolveFilm({ kind: "movie", titles: ["Dune"], year: null });
  assert.equal(res.status, "many");
  assert.equal(res.choices.length, 2);
  for (const ch of res.choices) {
    assert.equal(ch.type, "movie");
    assert.ok(ch.id);
    assert.ok(ch.title);
    assert.ok(ch.year);
    assert.ok(ch.director);
  }
});

test("(d) сериал с сезоном: запрашивает /tv/<id>/season/<n> и возвращает число серий", async () => {
  t._reset();
  const { fn, calls } = makeFake({
    searchTv: [{ id: 95396, name: "Severance", first_air_date: "2022-02-17" }],
    tvs: {
      95396: {
        id: 95396,
        name: "Severance",
        original_name: "Severance",
        first_air_date: "2022-02-17",
        created_by: [{ name: "Автор" }],
        episode_run_time: [50],
        poster_path: "/p.jpg",
      },
    },
    seasons: {
      "95396:2": {
        episodes: Array.from({ length: 10 }, () => ({ runtime: 50 })),
      },
    },
  });
  t._setHttp(fn);

  const res = await t.resolveFilm({ kind: "series", titles: ["Severance"], year: null, season: 2 });
  assert.equal(res.status, "one");
  assert.equal(res.film.type, "tv");
  assert.equal(res.film.season, 2);
  assert.equal(res.film.season_episodes, 10);
  assert.ok(calls.some((c) => c.url.endsWith("/tv/95396/season/2")));
});

test("(e) normTitle: нормализация ё→е, пунктуации и пробелов", () => {
  assert.equal(t.normTitle("Ёлки, 2!"), "елки 2");
});

test("(f) без года: fallback на /search/multi при пустых /search/movie и /search/tv", async () => {
  t._reset();
  const { fn, calls } = makeFake({
    searchMovie: [],
    searchTv: [],
    searchMulti: [
      { id: 7, media_type: "movie", title: "Бьютифул", original_title: "Biutiful", release_date: "2010-05-17" },
    ],
    movies: {
      7: {
        id: 7,
        title: "Бьютифул",
        original_title: "Biutiful",
        release_date: "2010-05-17",
        runtime: 148,
        credits: { crew: [{ job: "Director", name: "Режиссёр N" }] },
        poster_path: "/p.jpg",
      },
    },
  });
  t._setHttp(fn);

  const res = await t.resolveFilm({ kind: "unknown", titles: ["Biutiful"], year: null });
  assert.equal(res.status, "one");
  assert.equal(res.film.id, 7);
  assert.ok(calls.some((c) => c.url.endsWith("/search/multi")));
});

test("(g) сетевая ошибка всех запросов поиска: resolveFilm отклоняется со статусом 502", async () => {
  t._reset();
  t._setHttp(async () => {
    throw new Error("ECONNRESET");
  });

  await assert.rejects(
    () => t.resolveFilm({ kind: "movie", titles: ["Дюна"], year: 2021 }),
    (err) => err && err.status === 502
  );
});

test("(h) filmById с невалидным id: отклоняется со статусом 400", async () => {
  t._reset();
  await assert.rejects(
    () => t.filmById("movie", 0),
    (err) => err && err.status === 400
  );
});

test("(i) «Бегущий по лезвию 2049»: число — часть названия, точное совпадение выбирается само", async () => {
  t._reset();
  const br = { id: 335984, title: "Бегущий по лезвию 2049", original_title: "Blade Runner 2049", release_date: "2017-10-04", popularity: 40 };
  const old = { id: 78, title: "Бегущий по лезвию", original_title: "Blade Runner", release_date: "1982-06-25", popularity: 30 };
  const { fn } = makeFake({
    searchMovie: (params) => (params.primary_release_year ? [] : params.query.includes("2049") ? [br] : [old, br]),
    movies: { 335984: { ...br, runtime: 164 } },
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "movie", titles: ["Бегущий по лезвию"], year: 2049 });
  assert.equal(res.status, "one");
  assert.equal(res.film.id, 335984);
});

test("(j) лишнее слово в конце («Интерстеллар Нолана») — вариант «Вы имели в виду?»", async () => {
  t._reset();
  const film = { id: 157336, title: "Интерстеллар", original_title: "Interstellar", release_date: "2014-11-05", popularity: 80 };
  const { fn, calls } = makeFake({
    searchMovie: (params) => (params.query === "Интерстеллар" ? [film] : []),
    movies: { 157336: { ...film, runtime: 169 } },
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "movie", titles: ["Интерстеллар Нолана"], year: null });
  assert.equal(res.status, "many");
  assert.deepEqual(res.choices.map(c => c.id), [157336]);
  assert.ok(calls.some(c => c.params.query === "Интерстеллар"));
});

test("(k) ничего похожего — по-прежнему status none", async () => {
  t._reset();
  const { fn } = makeFake({ searchMovie: [{ id: 1, title: "Совсем другое", release_date: "2001-01-01" }] });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "movie", titles: ["Несуществующий фильм"], year: 2020 });
  assert.equal(res.status, "none");
});

test("(l) укороченное название не предлагает чужие фильмы («зеленая миля» — не «Зелёная комната»)", async () => {
  t._reset();
  const { fn } = makeFake({
    searchMovie: (params) => (params.query === "зеленая" ? [{ id: 5, title: "Зелёная комната", original_title: "Green Room", release_date: "2016-04-15" }] : []),
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "movie", titles: ["зеленая миля"], year: null });
  assert.equal(res.status, "none");
});

test("(m) единственный кандидат с частичным совпадением названия сам не выбирается", async () => {
  t._reset();
  const { fn } = makeFake({
    searchMovie: [{ id: 7, title: "Ходящий по дюнам", original_title: "Dune Drifter", release_date: "2020-10-01" }],
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "movie", titles: ["Dune"], year: 2020 });
  assert.equal(res.status, "many");
});

test("(n) запрос — название до подзаголовка: единственный кандидат выбирается сам", async () => {
  t._reset();
  const film = { id: 9, name: "Слово пацана. Кровь на асфальте", original_name: "Слово пацана. Кровь на асфальте", first_air_date: "2023-11-09" };
  const { fn } = makeFake({ searchTv: [film], tvs: { 9: { ...film, number_of_seasons: 1 } } });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "series", titles: ["Слово пацана"], year: null });
  assert.equal(res.status, "one");
  assert.equal(res.film.id, 9);
});

test("(n2) «Властелин колец»: дословно — мультфильм 1978, но трилогия с подзаголовками популярнее — спросить", async () => {
  t._reset();
  const old = { id: 123, title: "Властелин колец", original_title: "The Lord of the Rings", release_date: "1978-11-15", popularity: 12 };
  const fellowship = { id: 120, title: "Властелин колец: Братство кольца", original_title: "The Lord of the Rings: The Fellowship of the Ring", release_date: "2001-12-18", popularity: 110 };
  const king = { id: 122, title: "Властелин колец: Возвращение короля", original_title: "The Lord of the Rings: The Return of the King", release_date: "2003-12-01", popularity: 95 };
  const { fn } = makeFake({ searchMovie: [old, fellowship, king], movies: { 123: { ...old, runtime: 132 }, 120: { ...fellowship, runtime: 178 }, 122: { ...king, runtime: 201 } } });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "movie", titles: ["властелин колец"], year: null });
  assert.equal(res.status, "many");
  assert.deepEqual(res.choices.map(c => c.id).sort(), [120, 122, 123]);
  // продолжение примерно так же популярно, как точное совпадение («Дюна» и «Дюна: Часть вторая») — берётся точное
  t._reset();
  const dune = { id: 438631, title: "Дюна", original_title: "Dune", release_date: "2021-09-15", popularity: 60 };
  const two = { id: 693134, title: "Дюна: Часть вторая", original_title: "Dune: Part Two", release_date: "2024-02-27", popularity: 90 };
  t._setHttp(makeFake({ searchMovie: [dune, two], movies: { 438631: { ...dune, runtime: 155 } } }).fn);
  const d = await t.resolveFilm({ kind: "movie", titles: ["дюна"], year: null });
  assert.equal(d.status, "one");
  assert.equal(d.film.id, 438631);
});

test("(o) сериал и год не первого сезона: находится и берётся сезон этого года", async () => {
  t._reset();
  const show = { id: 1396, name: "Во все тяжкие", original_name: "Breaking Bad", first_air_date: "2008-01-20", popularity: 90 };
  const seasons = [1, 2, 3, 4, 5].map(n => ({ season_number: n, air_date: `${2007 + n}-07-01` }));
  const { fn } = makeFake({
    searchTv: (params) => (params.first_air_date_year ? [] : [show]),
    tvs: { 1396: { ...show, number_of_seasons: 5, seasons } },
    seasons: { "1396:5": { episodes: Array.from({ length: 16 }, () => ({ runtime: 47 })) } },
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "series", titles: ["Во все тяжкие"], year: 2012, season: null });
  assert.equal(res.status, "one");
  assert.equal(res.film.season_from_year, 5);
  assert.equal(res.film.season_episodes, 16);
});

test("(p) шаг с годом нашёл только частичные совпадения — поиск идёт дальше и находит точное", async () => {
  t._reset();
  const dark = { id: 70523, name: "Тьма", original_name: "Dark", first_air_date: "2017-12-01", popularity: 60 };
  const { fn } = makeFake({
    searchMovie: (params) => (params.primary_release_year ? [{ id: 3, title: "Тьма: Вторжение", release_date: "2019-05-01" }] : []),
    searchTv: (params) => (params.first_air_date_year ? [] : [dark]),
    tvs: { 70523: { ...dark, number_of_seasons: 3 } },
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "unknown", titles: ["Тьма"], year: 2019 });
  assert.equal(res.status, "one");
  assert.equal(res.film.id, 70523);
});
test("(q) filmById (tv): если в title нет кириллицы, берётся RU-альтернативное название, а film.titles фильтрует языки и повторы", async () => {
  t._reset();
  const { fn } = makeFake({
    tvs: {
      105248: {
        id: 105248,
        name: "Cyberpunk: Edgerunners",
        original_name: "Cyberpunk: Edgerunners",
        first_air_date: "2022-09-13",
        alternative_titles: {
          results: [
            { iso_3166_1: "RU", title: "Киберпанк: Бегущие по краю" },
            { iso_3166_1: "RU", title: "Киберпанк: Бегущие по краю 2" },
            { iso_3166_1: "US", title: "Cyberpunk: Edgerunners 2" },
            { iso_3166_1: "JP", title: "サイバーパンク" },
            { iso_3166_1: "UA", title: "Кіберпанк" },
          ],
        },
        translations: { translations: [] },
      },
    },
  });
  t._setHttp(fn);

  const film = await t.filmById("tv", 105248, { season: 1 });
  assert.equal(film.title, "Киберпанк: Бегущие по краю");
  assert.equal(film.original, "Cyberpunk: Edgerunners");
  assert.ok(film.titles.includes("Киберпанк: Бегущие по краю 2"));
  assert.ok(film.titles.includes("Cyberpunk: Edgerunners 2"));
  assert.ok(!film.titles.includes("サイバーパンク"));
  assert.ok(!film.titles.includes("Кіберпанк"));
  assert.ok(!film.titles.includes("Киберпанк: Бегущие по краю"));
});

test("(r) filmById (movie): кириллический title не меняется, короткие альтернативные названия отбрасываются", async () => {
  t._reset();
  const { fn } = makeFake({
    movies: {
      1001: {
        id: 1001,
        title: "Во все тяжкие",
        original_title: "Breaking Bad",
        release_date: "2008-01-20",
        alternative_titles: {
          titles: [
            { iso_3166_1: "RU", title: "BB" },
            { iso_3166_1: "US", title: "BrBa" },
            { iso_3166_1: "US", title: "Breaking Bad Extended" },
          ],
        },
        translations: { translations: [] },
      },
    },
  });
  t._setHttp(fn);

  const film = await t.filmById("movie", 1001);
  assert.equal(film.title, "Во все тяжкие");
  assert.ok(!film.titles.includes("BB"));
  assert.ok(!film.titles.includes("BrBa"));
  assert.ok(film.titles.includes("Breaking Bad Extended"));
});

test("(s) filmById: запрос деталей содержит append_to_response с alternative_titles и translations", async () => {
  t._reset();
  const { fn, calls } = makeFake({
    movies: {
      438631: {
        id: 438631,
        title: "Дюна",
        original_title: "Dune",
        release_date: "2021-09-15",
      },
    },
  });
  t._setHttp(fn);

  await t.filmById("movie", 438631);
  const detailsCall = calls.find((c) => c.url.endsWith("/movie/438631"));
  assert.ok(detailsCall);
  assert.ok(detailsCall.params.append_to_response.includes("alternative_titles"));
  assert.ok(detailsCall.params.append_to_response.includes("translations"));
});

test("(t) все слова запроса есть в названии не подряд — вариант на выбор («Империя наносит ответный удар»)", async () => {
  t._reset();
  const sw = { id: 1891, title: "Звёздные войны: Эпизод 5 — Империя наносит ответный удар", original_title: "The Empire Strikes Back", release_date: "1980-05-20" };
  const { fn } = makeFake({ searchMovie: [sw], movies: { 1891: sw } });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "movie", titles: ["Звёздные войны: Империя наносит ответный удар"], year: null });
  assert.equal(res.status, "many");
  assert.deepEqual(res.choices.map(c => c.id), [1891]);
});

test("(u) назван сезон N: сериал-тёзка без N сезонов отпадает, оставшийся выбирается сам", async () => {
  t._reset();
  const scrubs = { id: 4556, name: "Клиника", original_name: "Scrubs", first_air_date: "2001-10-02", popularity: 30 };
  const other = { id: 9999, name: "Клиника", original_name: "Klinika", first_air_date: "2026-01-10", popularity: 25 };
  const { fn } = makeFake({
    searchTv: [scrubs, other],
    tvs: { 4556: { ...scrubs, number_of_seasons: 9 }, 9999: { ...other, number_of_seasons: 1 } },
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "series", titles: ["Клиника"], year: null, season: 2 });
  assert.equal(res.status, "one");
  assert.equal(res.film.id, 4556);
});

test("(v) сериал другого года без сезона в году запроса сам не выбирается («Слава 2022» — не «Слава» 1982)", async () => {
  t._reset();
  const old = { id: 50, name: "Слава", original_name: "Fame", first_air_date: "1982-01-07", popularity: 10 };
  const { fn } = makeFake({
    searchTv: (params) => (params.first_air_date_year ? [] : [old]),
    tvs: { 50: { ...old, number_of_seasons: 6, seasons: [1, 2, 3, 4, 5, 6].map(n => ({ season_number: n, air_date: `${1981 + n}-01-01` })) } },
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "series", titles: ["Слава"], year: 2022 });
  assert.equal(res.status, "many");
});

test("(w) пустая запись-дубль «Название 2» уступает сериалу «Название» с сезоном 2", async () => {
  t._reset();
  const stub = { id: 342045, name: "Cyberpunk: Edgerunners 2", original_name: "Cyberpunk: Edgerunners 2", first_air_date: "", popularity: 1 };
  const show = { id: 105248, name: "Cyberpunk: Edgerunners", original_name: "Cyberpunk: Edgerunners", first_air_date: "2022-09-13", popularity: 60 };
  const { fn } = makeFake({
    searchTv: (params) => (/2$/.test(params.query) ? [stub] : [show]),
    tvs: { 342045: { ...stub, number_of_seasons: 1 }, 105248: { ...show, number_of_seasons: 2 } },
    seasons: { "105248:2": { episodes: Array.from({ length: 10 }, () => ({ runtime: 26 })) } },
  });
  t._setHttp(fn);
  const res = await t.resolveFilm({ kind: "unknown", titles: ["cyberpunk edgerunners 2"], year: null, season: null });
  assert.equal(res.status, "one");
  assert.equal(res.film.id, 105248);
  assert.equal(res.film.season_episodes, 10);
});

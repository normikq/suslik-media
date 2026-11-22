"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { parseQuery, normTitle, expandList } = require("../src/services/order-parse");

describe("parseQuery", () => {
  const cases = [
    ["Ведьмак сезон 2", { kind: "series", titles: ["Ведьмак"], season: 2 }],
    ["Ведьмак 2 сезон серии 5–10", { season: 2, episodes: [5, 6, 7, 8, 9, 10] }],
    ["во все тяжкие s2", { season: 2 }],
    ["Тьма s02e05-e10", { season: 2, episodes: [5, 6, 7, 8, 9, 10] }],
    ["Друзья серия 3", { episodes: [3] }],
    ["Друзья 5-10 серии", { episodes: [5, 6, 7, 8, 9, 10] }],
    ["Друзья 3 сезон с 5 по 10", { season: 3, episodes: [5, 6, 7, 8, 9, 10] }],
    ["Сопрано второй сезон 5 и 6 серии", { season: 2, episodes: [5, 6] }],
    ["Бьютифул 2010 с дубляжом", { year: 2010, audio: ["дубляж"], titles: ["Бьютифул"] }],
    ["Мастер и Маргарита 2024 года", { year: 2024, titles: ["Мастер и Маргарита"] }],
    ["1917", { year: null, titles: ["1917"] }],
    ["1917 2019", { titles: ["1917"], year: 2019 }],
    ["Ведьмак с озвучкой OnWave", { audio: ["OnWave"], titles: ["Ведьмак"] }],
    ["сериал Теория большого взрыва с озвучкой «Кубик в Кубе»", { audio: ["Кубик в Кубе"], kind: "series", titles: ["Теория большого взрыва"] }],
    ["Аватар режиссёрская версия", { edition: "режиссёрская", titles: ["Аватар"] }],
    ["Бьютифул / Biutiful", { titles: ["Бьютифул", "Biutiful"] }],
    ["фильм Брат 2", { kind: "movie", titles: ["Брат 2"] }],
    ["В джазе только девушки", { titles: ["В джазе только девушки"] }],
    ["", { titles: [], kind: "unknown" }]
  ];

  for (const [input, expected] of cases) {
    it(`разбирает: ${input || "(пустая строка)"}`, () => {
      const res = parseQuery(input);
      assert.equal(res.hints, null);
      assert.equal(res.confidence, 0.3);
      for (const [k, v] of Object.entries(expected)) {
        assert.deepEqual(res[k], v);
      }
    });
  }

  it("разбирает оригинал и субтитры независимо от порядка", () => {
    const res = parseQuery("Паразиты в оригинале с субтитрами");
    assert.equal(res.hints, null);
    assert.equal(res.confidence, 0.3);
    assert.deepEqual(res.titles, ["Паразиты"]);
    assert.ok(res.audio.includes("оригинал"));
    assert.ok(res.audio.includes("субтитры"));
  });
});

describe("normTitle", () => {
  it("приводит к нижнему регистру, заменяет ё и убирает пунктуацию", () => {
    assert.equal(normTitle("Ёлки-палки!  ВОТ так"), "елки палки вот так");
  });
});

describe("expandList", () => {
  it("разворачивает диапазоны и перечисления", () => {
    assert.deepEqual(expandList("5-7, 10 и 12"), [5, 6, 7, 10, 12]);
  });
});

describe("parseQuery: качество, формат и язык не попадают в название", () => {
  const cases = [
    ["Интерстеллар 1080p", "Интерстеллар", null],
    ["дюна 2021 года в 4к", "дюна", 2021],
    ["Аватар 2009 BDRip", "Аватар", 2009],
    ["Оппенгеймер (2023) дубляж", "Оппенгеймер", 2023],
    ["Дюна: Часть вторая 2024 HDR", "Дюна: Часть вторая", 2024],
    ["Джокер 2019 rus", "Джокер", 2019],
    ["Матрица на русском 1080p", "Матрица", null],
    ["Мстители: Финал 2019 WEB-DL 2160p", "Мстители: Финал", 2019],
    ["Холоп 2 2024", "Холоп 2", 2024],
    ["1917", "1917", null]
  ];
  for (const [q, title, year] of cases) {
    it(q, () => {
      const r = parseQuery(q);
      assert.deepEqual(r.titles, [title]);
      assert.equal(r.year, year);
    });
  }
});

describe("parseQuery: студия из нескольких слов", () => {
  it("с озвучкой Red Head Sound", () => {
    const r = parseQuery("Стражи галактики 3 с озвучкой Red Head Sound");
    assert.deepEqual(r.titles, ["Стражи галактики 3"]);
    assert.deepEqual(r.audio, ["Red Head Sound"]);
  });
  it("с озвучкой LostFilm в 4к", () => {
    const r = parseQuery("Дюна с озвучкой LostFilm в 4к");
    assert.deepEqual(r.titles, ["Дюна"]);
    assert.deepEqual(r.audio, ["LostFilm"]);
  });
});

// Набор test/fixtures/order-queries-rules.json — 219 вариаций запросов (год, сезоны, серии, озвучки, качество, вводные
// слова, регистр, знаки), разбор без ИИ. Порог — не ниже достигнутого 22.11: регрессия в правилах заметна сразу.
describe("parseQuery: широкий набор вариаций (без ИИ)", () => {
  const set = require("./fixtures/order-queries-rules.json");
  const n = s => normTitle(s);
  const has = (list, x) => list.some(g => n(g).includes(n(x)) || n(x).includes(n(g)));
  const score = { year: 0, season: 0, episodes: 0, audio: 0, edition: 0, title: 0 };
  const misses = { title: [] };
  for (const { query, expect: e } of set) {
    const p = parseQuery(query);
    if (p.year === e.year) score.year++;
    if (p.season === e.season) score.season++;
    if (JSON.stringify(p.episodes) === JSON.stringify(e.episodes)) score.episodes++;
    if (e.audio.every(a => has(p.audio, a)) && (e.audio.length > 0 || !p.audio.length)) score.audio++;
    if (e.edition == null ? p.edition == null : n(p.edition || "").slice(0, 5) === n(e.edition).slice(0, 5)) score.edition++;
    if (e.titles.some(t => p.titles.some(g => n(g) === n(t)))) score.title++;
    else misses.title.push(query);
  }
  const min = { year: 218, season: 219, episodes: 219, audio: 219, edition: 219, title: 215 };
  for (const k of Object.keys(min)) {
    it(`${k}: не меньше ${min[k]} из ${set.length}`, () => {
      assert.ok(score[k] >= min[k], `${k}: ${score[k]} из ${set.length}` + (k === "title" ? ` — ${misses.title.join(" | ")}` : ""));
    });
  }
});

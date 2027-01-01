"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { parseMediaName, parseEdition, stripEdition, decimalVersionFallback, collectionBaseTitles, stripMidPartNumber } = require("../src/services/title-parser");

const parse = (name, opts) => parseMediaName(name, { currentYear: 2026, ...opts });

// Названия тем RuTracker. Краткие варианты сохраняют название, год, сезон и
// существенные для разбора маркеры, опуская описания жанров и списки озвучек.
// https://rutr.life/forum/viewforum.php?f=271
const films = [
  ["Дюна", "Dune", 1984, "(Дэвид Линч / David Lynch)", "UHD BDRemux 2160p", "[Theatrical Cut]"],
  ["Дурная кровь", "Mauvais sang / Bad Blood / The Night Is Young", 1986, "", "UHD BDRemux 2160p", "[Criterion Collection]"],
  ["Любовники с Нового моста", "Les Amants du Pont-Neuf / The Lovers on the Bridge", 1991],
  ["Парень встречает девушку", "Boy Meets Girl", 1984],
  ["Думаю, как всё закончить", "I'm Thinking of Ending Things", 2020, "", "WEB-DL 2160p"],
  ["Колесо чудес", "Wonder Wheel", 2017, "(Вуди Аллен / Woody Allen)", "WEB-DL 2160p"],
  ["Беспечный ездок", "Easy Rider", 1969, "", "UHD Blu-ray disc 2160p"],
  ["Секретный агент", "Тайный агент / O Agente Secreto / The Secret Agent", 2025],
  ["Носферату: Призрак ночи", "Nosferatu: Phantom der Nacht", 1979],
  ["Маяк", "The Lighthouse", 2019, "(Роберт Эггерс / Robert Eggers)", "UHD BDRemux 2160p", "Dub (Пифагор)"],
  ["Простая случайность", "Yek tasadef sadeh", 2025],
  ["Уитнэйл и Я", "Withnail & I / Withnail and I", 1987],
  ["Жилец", "The Tenant / Le locataire", 1976],
  ["2001 год: Космическая одиссея", "2001: A Space Odyssey", 1968, "(Стэнли Кубрик / Stanley Kubrick)"],
  ["Идеальные дни", "Perfect Days", 2023],
  ["Земля кочевников", "Nomadland", 2020],
  ["Сука-любовь", "Amores perros", 2000, "(Алехандро Гонсалес Иньярриту / Alejandro González (Gonzalez) Iñárritu (Inarritu))"],
  ["Цельнометаллическая оболочка", "Full Metal Jacket", 1987],
  ["Одержимость", "Одержимая / Одержимая бесом / Possession", 1981],
  ["Чёрная кошка, белый кот", "Crna mačka, beli mačor / Black Cat, White Cat", 1998],
  ["Сталкер", "", 1979, "(Андрей Тарковский)", "WEB-DL 2160p"],
  ["Париж, 13-й округ", "Les Olympiades, Paris 13e", 2021],
  ["Служанка", "Юная леди / Прислуга / Госпожа / The Handmaiden", 2016, "", "WEB-DL 2160p", "[Театральная версия / Theatrical Cut]"],
  ["Простая история", "The Straight Story", 1999, "", "UHD BDRemux 2160p", "[4K Restoration 2024]"],
  ["Сияние", "The Shining", 1980],
  ["Бедные-несчастные", "Poor Things", 2023],
  ["Шоссе в никуда", "Lost Highway", 1997],
  ["На игле", "Trainspotting", 1996],
  ["Седьмая печать", "Det sjunde inseglet / The Seventh Seal", 1957],
  ["Бугония", "Bugonia", 2025],
  ["Пена дней", "L'Écume des jours / Spray of the Days", 1968],
  ["С широко закрытыми глазами", "Eyes Wide Shut", 1999],
  ["Жертвоприношение", "Offret / The Sacrifice", 1986],
  ["Догвилль", "Dogville", 2003],
  ["Кабинет доктора Калигари", "Das Cabinet des Dr. Caligari / The Cabinet of Dr. Caligari", 1920],
  ["Олдбой", "Oldeuboi / Oldboy", 2003],
  ["Небо над Берлином", "Der Himmel über Berlin / Wings of Desire", 1987],
  ["Двойная жизнь Вероники", "La double vie de Véronique / The Double Life of Veronique", 1991],
  ["Мы всем чужие", "All of Us Strangers", 2023],
  ["Исцеление", "Снадобье / Cure / Kyua / キュア", 1997],
  ["Город потерянных детей", "La cité des enfants perdus / The City of Lost Children", 1995],
  ["Семь самураев", "Shichinin no samurai / Seven Samurai", 1954]
];

for (const [title, aliases, year, credits = "", quality = "UHD BDRemux 2160p", suffix = ""] of films) {
  const name = [title + (aliases ? " / " + aliases : ""), credits, `[${year}, ${quality}]`, suffix].filter(Boolean).join(" ");
  test(name, () => {
    const parsed = parse(name);
    assert.equal(parsed.title, title);
    assert.equal(parsed.year, year);
    assert.equal(parsed.collectionHint, false);
    for (const alias of aliases.split(" / ").filter(Boolean)) {
      assert.ok(parsed.queries.includes(alias) || parsed.queries.includes(alias.replaceAll(".", " ").replace(/\s+/g, " ").trim()));
    }
  });
}

// https://rutr.life/forum/viewforum.php?f=1803
const series = [
  ["Декстер: Воскрешение", "Dexter: Resurrection", 2, 8],
  ["Элсбет", "Elsbeth", 4, 3],
  ["12 12 12", "", 1, 8],
  ["Ноктюрн", "Nocturne", 1, 10],
  ["Король Фриско", "Frisco King", 1, 2],
  ["Король Талсы", "Tulsa King", 4, 10],
  ["Линия огня", "Line of Fire", 1, 9],
  ["Король гольфа", "Stick", 2, 9],
  ["Мэйфейрские ведьмы", "Anne Rice's Mayfair Witches", 3, 1],
  ["Плохая обезьяна", "Bad Monkey", 2, 3],
  ["911 служба спасения", "9-1-1", 10, 6],
  ["Страна пожаров", "Fire Country", 5, 7]
];

for (const [title, original, season, episodes] of series) {
  const name = [title, original, `Сезон: ${season}`, `Серии: 1-${episodes} [2026, WEB-DL 1080p] MVO`].filter(Boolean).join(" / ");
  test(name, () => {
    const parsed = parse(name);
    assert.equal(parsed.title, title);
    assert.equal(parsed.enTitle, /\p{Script=Latin}/u.test(original) ? original : null);
    if (original) assert.ok(parsed.queries.includes(original));
    assert.equal(parsed.season, season);
    assert.equal(parsed.episode, 1);
    assert.equal(parsed.year, 2026);
  });
}

const edgeCases = [
  ["Дюна/Dune", { title: "Дюна", queries: ["Dune", "Дюна"] }],
  ["Брат / Brother (1997) WEB-DL", { title: "Брат", enTitle: "Brother", year: 1997 }],
  ["Железный человек 2 Iron Man 2 2010 BDRip", { title: "Железный человек 2", enTitle: "Iron Man 2", year: 2010 }],
  ["Зов джунглей Jumanji Welcome to the Jungle (2017)", { title: "Зов джунглей", enTitle: "Jumanji Welcome to the Jungle", year: 2017 }],
  ["Форсаж X", { title: "Форсаж X", enTitle: null }],
  ["Форсаж X Fast X (2023)", { title: "Форсаж X", enTitle: "Fast X", year: 2023 }],
  ["Матрица: Reloaded", { title: "Матрица: Reloaded", enTitle: null }],
  ["1917 (2019).mkv", { title: "1917", year: 2019, partNumber: null }],
  ["300.mkv", { title: "300", year: null, partNumber: null }],
  ["2001.mkv", { title: "2001", year: null, partNumber: null }],
  ["9-ая рота (2005).mkv", { title: "9-ая рота", queries: ["9-ая рота"] }, { collectionPart: true }],
  ["01. 12-я рота (2005).mkv", { title: "12-я рота", queries: ["12-я рота"] }, { collectionPart: true }],
  ["12.Monkeys.1995.BDRip", { title: "12 Monkeys", year: 1995, partNumber: null }, { collectionPart: true }],
  ["1.Movie.2001.1080p.mkv", { title: "1 Movie", year: 2001, queries: ["1 Movie", "Movie"] }, { collectionPart: true }],
  ["1-Movie (2001).mkv", { title: "1-Movie", year: 2001, queries: ["1-Movie", "Movie"] }, { collectionPart: true }],
  ["2.Fast.2.Furious.2003.mkv", { title: "2 Fast 2 Furious", year: 2003, partNumber: null }, { collectionPart: true }],
  ["8-Bit Christmas (2021).mkv", { title: "8-Bit Christmas", year: 2021, partNumber: null }, { collectionPart: true }],
  ["8-Bit.Christmas.2021.1080p.WEB-DL.mkv", { title: "8-Bit Christmas", year: 2021, queries: ["8-Bit Christmas", "Bit Christmas"] }, { collectionPart: true }],
  ["1-Bit.Movie.2001.1080p.mkv", { title: "1-Bit Movie", year: 2001, queries: ["1-Bit Movie", "Bit Movie"] }, { collectionPart: true }],
  ["01. 1.Movie.2001.1080p.mkv", { title: "1 Movie", year: 2001, partNumber: 1, queries: ["1 Movie", "Movie"] }, { collectionPart: true }],
  ["01. 12.The.Matrix.1999.1080p.mkv", { title: "12 The Matrix", year: 1999, partNumber: 1, queries: ["12 The Matrix", "The Matrix"] }, { collectionPart: true }],
  ["01. 12-Movie.2001.1080p.mkv", { title: "12-Movie", year: 2001, partNumber: 1, queries: ["12-Movie", "Movie"] }, { collectionPart: true }],
  ["01. 0_The.Matrix.1999.1080p.mkv", { title: "0 The Matrix", year: 1999, partNumber: 1, queries: ["0 The Matrix", "The Matrix"] }, { collectionPart: true }],
  ["01. 12.Monkeys.1995.BDRip", { title: "12 Monkeys", year: 1995, partNumber: 1, queries: ["12 Monkeys", "Monkeys"] }, { collectionPart: true }],
  ["01. 2.Fast.2.Furious.2003.mkv", { title: "2 Fast 2 Furious", year: 2003, partNumber: 1 }, { collectionPart: true }],
  ["9-я рота (2005).mkv", { title: "9-я рота", year: 2005, partNumber: null }, { collectionPart: true }],
  ["9-1-1 (2018).mkv", { title: "9-1-1", year: 2018, partNumber: null }, { collectionPart: true }],
  ["Dune.2021.FRENCH.1080p.WEB-DL.mkv", { title: "Dune", year: 2021, queries: ["Dune"] }],
  ["Dune.2021.MULTi.1080p.mkv", { title: "Dune", year: 2021, queries: ["Dune"] }],
  ["Dune.(2021).RUS.ENG.1080p.mkv", { title: "Dune", year: 2021, queries: ["Dune"] }],
  ["8 Mile (2002).mkv", { title: "8 Mile", year: 2002, partNumber: null }, { collectionPart: true }],
  ["Show/Season 2/03.mkv", { season: 2, episode: 3 }],
  ["Blade.Runner.2049.2017.2160p.mkv", { title: "Blade Runner 2049", year: 2017 }],
  ["Blade Runner 2099 S01E02 (2026) HEVC", { title: "Blade Runner 2099", year: 2026, season: 1, episode: 2 }],
  ["WALL-E.2008.BDRip.1080i.mkv", { title: "WALL-E", year: 2008 }],
  ["[SubsPlease] Frieren - 01 (1080p) [ABCD].mkv", { title: "Frieren", episode: 1, year: null }],
  ["Erai-raws - Dungeon Meshi - 07 [1080p].mkv", { title: "Dungeon Meshi", episode: 7 }],
  ["Doctor Who 1x02 WEBRip AAC", { title: "Doctor Who", season: 1, episode: 2 }],
  ["Доктор Кто / Doctor Who / Спецвыпуск 03 [1080p]", { title: "Доктор Кто", season: 0, episode: 3 }],
  ["Zavod_2018_WEB-DL_1080p.mkv", { title: "Zavod", year: 2018 }],
  ["Film.2017.2000kbps.mkv", { title: "Film", year: 2017 }],
  ["Film 1920×1080", { title: "Film", year: null }],
  ["Коллекция / Collection 4K HDR10+ Dolby Vision", { title: "Коллекция", collectionHint: true }],
  ["Box\\01. ＷＡＬＬ－Ｅ (2008) 1920x1080.mkv", { title: "WALL-E", year: 2008, partNumber: 1 }, { collectionPart: true }],
  ["Box/1 - 1917 (2019).mkv", { title: "1917", year: 2019, partNumber: 1 }, { collectionPart: true }],
  ["Box/10 - The Thing (1982) TrueHD Atmos", { title: "The Thing", year: 1982, partNumber: 10 }, { collectionPart: true }],
  ["Alien (1979) Director’s Cut DTS-HD", { title: "Alien", year: 1979, edition: "directors_cut" }],
  ["9-я рота (2005) BDRip 1080p", { title: "9-я рота", year: 2005, partNumber: null }],
  ["13-й район / Banlieue 13 [2004, BDRip 1080p]", { title: "13-й район", enTitle: "Banlieue 13", year: 2004, partNumber: null }],
  ["8-я миля / 8 Mile (2002).mkv", { title: "8-я миля", enTitle: "8 Mile", year: 2002, partNumber: null }],
  ["25-й час / 25th Hour (2002)", { title: "25-й час", enTitle: "25th Hour", year: 2002, partNumber: null }],
  ["9-1-1 / Season 1 [2018, WEB-DL 1080p]", { title: "9-1-1", season: 1, year: 2018, partNumber: null }],
  ["9-я рота (2005).mkv", { title: "9-я рота", year: 2005, partNumber: null }, { collectionPart: true }],
  ["Один дома - 2 / Home Alone 2 [1992, BDRip 1080p]", { title: "Один дома - 2", enTitle: "Home Alone 2", year: 1992, episode: null }],
  ["Брат - 2 (2000)", { title: "Брат - 2", year: 2000, episode: null }],
  ["Терминатор - 2 (1991)", { title: "Терминатор - 2", year: 1991, episode: null }],
  ["Человек-паук - 2 / Spider-Man 2 (2004)", { title: "Человек-паук - 2", enTitle: "Spider-Man 2", year: 2004, episode: null }],
  ["Аполлон - 13 / Apollo 13 [1995, BDRip]", { title: "Аполлон - 13", enTitle: "Apollo 13", year: 1995, episode: null }],
  ["The.Darjeeling.Limited.2007.1080p.BluRay.mkv", { title: "The Darjeeling Limited", enTitle: "The Darjeeling Limited", year: 2007 }],
  ["Вечерний экспресс «Сансет Лимитед» / The Sunset Limited (2011) WEB-DL", { title: "Вечерний экспресс «Сансет Лимитед»", enTitle: "The Sunset Limited", year: 2011 }],
  ["Movie.2007.LIMITED.1080p.BluRay.mkv", { title: "Movie", year: 2007 }],
  ["Dune.2021.IMAX.2160p.WEB-DL.mkv", { title: "Dune", year: 2021 }],
  ["Avatar.2009.Open.Matte.1080p.BDRip.mkv", { title: "Avatar", year: 2009 }],
  ["Spider-Man.No.Way.Home.2021.Hybrid.2160p.WEB-DL.mkv", { title: "Spider-Man No Way Home", year: 2021 }],
  ["Dune.2021.3D.HSBS.1080p.mkv", { title: "Dune", year: 2021 }],
  ["Movie.2020.TVRip.avi", { title: "Movie", year: 2020 }],
  ["Movie.2020.SATRip.mkv", { title: "Movie", year: 2020 }],
  ["Movie.2020.DC.1080p.mkv", { title: "Movie", year: 2020 }],
  ["Дюна.2021.RUS.ENG.1080p.mkv", { title: "Дюна", year: 2021 }],
  ["Во все тяжкие / Breaking Bad (Сезон 1-5) [2008-2013, драма, криминал]", { title: "Во все тяжкие", enTitle: "Breaking Bad", year: 2008, season: 1 }],
  ["Название / Name (Сезон 1, серии 1-10) [2020, США, WEB-DL]", { title: "Название", enTitle: "Name", year: 2020, season: 1, episode: 1 }],
  ["Судная ночь / The Purge (2013) BDRip [AV1/2160p] [4K, SDR, 10-bit] [handmade Upscale AI]", { title: "Судная ночь", enTitle: "The Purge", year: 2013, queries: ["The Purge", "Судная ночь"] }],
  ["Дюна/Dune [AV1/2160p]", { title: "Дюна", enTitle: "Dune", queries: ["Dune", "Дюна"] }],
  ["Movies/The Purge (2013) [AV1/2160p].mkv", { title: "The Purge", enTitle: "The Purge", year: 2013 }],
  ["Фильм / Film (2013) BDRip (Rus/Eng) [HEVC/1080p]", { title: "Фильм", enTitle: "Film", year: 2013 }]
];

for (const [name, expected, opts] of edgeCases) {
  test(name, () => {
    const parsed = parse(name, opts);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(parsed[key], value, key);
  });
}

test("монтажные версии разбираются по отдельным словам", () => {
  for (const [name, edition] of [
    ["Film.Extended.Edition", "extended"],
    ["Film Theatrical Cut", "theatrical"],
    ["Film Unrated", "unrated"],
    ["Film Remastered", "remastered"],
    ["Unratedness", "default"],
    ["Blade Runner Final Cut", "directors_cut"],
    ["Apocalypse Now Redux", "directors_cut"],
    ["Alien 3 Assembly Cut", "directors_cut"],
    ["Batman v Superman Ultimate Cut", "directors_cut"],
    ["Фильм Авторская версия", "directors_cut"],
    ["Film Special Edition", "extended"],
    ["Film Collector's Edition", "extended"],
    ["Film Collector’s Cut", "extended"],
    ["Фильм Полная версия", "extended"],
    ["Film Uncut", "unrated"],
    ["Film (Uncut)", "unrated"],
    ["Uncut Gems (2019)", "default"],
    ["Фильм Без цензуры", "unrated"]
  ]) assert.equal(parseEdition(name), edition, name);
});

test("stripEdition удаляет только явные токены монтажной версии и не ломает числа", () => {
  for (const [raw, title, edition] of [
    ["Apocalypse Now Redux", "Apocalypse Now", "directors_cut"],
    ["Blade Runner (Final Cut)", "Blade Runner", "directors_cut"],
    ["Blade Runner: The Final Cut", "Blade Runner", "directors_cut"],
    ["Alien: Director's Cut", "Alien", "directors_cut"],
    ["Uncut Gems", "Uncut Gems", "default"],
    ["Дюна (Режиссёрская версия)", "Дюна", "directors_cut"],
    ["Фильм — Авторская версия", "Фильм", "directors_cut"],
    ["Film [Special Edition]", "Film", "extended"],
    ["Film - Collector's Cut", "Film", "extended"],
    ["Film, Unrated", "Film", "unrated"],
    ["Final Cut", "Final Cut", "directors_cut"],
    ["Title 2.1", "Title 2.1", "default"],
    ["Evangelion: 2.22", "Evangelion: 2.22", "default"],
    ["1+1", "1+1", "default"],
    ["Cars 2", "Cars 2", "default"],
    ["3.10 to Yuma", "3.10 to Yuma", "default"]
  ]) {
    assert.deepEqual(stripEdition(raw), { title, edition }, raw);
  }
});

test("decimalVersionFallback возвращает целый номер только для буквенных названий с десятичной версией", () => {
  assert.equal(decimalVersionFallback("Spider-Man 2.1"), "Spider-Man 2");
  assert.equal(decimalVersionFallback("Человек-паук 2.1"), "Человек-паук 2");
  assert.equal(decimalVersionFallback("Title 2.1"), "Title 2");
  assert.equal(decimalVersionFallback("Evangelion: 2.22"), "Evangelion: 2");
  assert.equal(decimalVersionFallback("8.5"), null);
  assert.equal(decimalVersionFallback("2.1"), null);
  assert.equal(decimalVersionFallback("1999 2.1"), null);
  assert.equal(decimalVersionFallback("3.10 to Yuma"), null);
  assert.equal(decimalVersionFallback("Cars 2"), null);
});

test("части сборников сохраняют подзаголовки после года и отбрасывают теги раздачи", () => {
  for (const [file, title, year] of [
    ["Матрица (2003) - Перезагрузка.mkv", "Матрица - Перезагрузка", 2003],
    ["Матрица (2003) - Революция.mkv", "Матрица - Революция", 2003],
    ["Star Wars - 01 - The Phantom Menace (1999).mkv", "Star Wars - 01 - The Phantom Menace", 1999],
    ["Che (2008) - Part One.mkv", "Che - Part One", 2008],
    ["Che (2008) - Part Two.mkv", "Che - Part Two", 2008],
    ["Nymphomaniac (2013) - Vol.1.mkv", "Nymphomaniac - Vol 1", 2013],
    ["Nymphomaniac (2013) - Vol.2.mkv", "Nymphomaniac - Vol 2", 2013],
    ["Film.1984.mkv", "Film", 1984],
    ["Film.1984-Group.mkv", "Film", 1984],
    ["Film (1984)-Group.mkv", "Film", 1984],
    ["Film (1984) - Subtitle.mkv", "Film - Subtitle", 1984],
    ["Film.1984.1080p.BDRip-Group.mkv", "Film", 1984],
    ["Film (1984) 2160p HDR - Group.mkv", "Film", 1984],
    ["Film (1984) RUS ENG.mkv", "Film", 1984],
    ["Film.2021.mkv", "Film", 2021],
    ["2001 A Space Odyssey (1968).mkv", "2001 A Space Odyssey", 1968],
    ["1917 (2019).mkv", "1917", 2019],
    ["Blade Runner 2049.mkv", "Blade Runner 2049", null],
    ["1984 (1984).mkv", "1984", 1984]
  ]) {
    const parsed = parse(file, { collectionPart: true });
    assert.equal(parsed.title, title, file);
    assert.equal(parsed.year, year, file);
    assert.deepEqual(parsed.queries, [title], file);
    assert.equal(parsed.episode, null, file);
  }
});

test("части сборников разбирают двуязычные скобки, русские теги после года и родительскую папку", () => {
  const p1 = parse("01. Джуманджи (Jumanji) (1995).mkv", { collectionPart: true });
  assert.equal(p1.title, "Джуманджи");
  assert.equal(p1.enTitle, "Jumanji");
  assert.equal(p1.year, 1995);
  assert.equal(p1.partNumber, 1);

  const p2 = parse("02. Джуманджи - Зов джунглей (Jumanji - Welcome to the Jungle) (2017).mkv", { collectionPart: true });
  assert.equal(p2.title, "Джуманджи - Зов джунглей");
  assert.equal(p2.enTitle, "Jumanji - Welcome to the Jungle");
  assert.equal(p2.year, 2017);

  const p3 = parse("1) Джуманджи (1995) Лицензия.mkv", { collectionPart: true });
  assert.equal(p3.title, "Джуманджи");
  assert.equal(p3.year, 1995);
  assert.equal(p3.partNumber, 1);

  const p4 = parse("Джуманджи.1995.iTunes.mkv", { collectionPart: true });
  assert.equal(p4.title, "Джуманджи");
  assert.equal(p4.year, 1995);

  const p5 = parse("Лицензия на убийство (1989).mkv", { collectionPart: true });
  assert.equal(p5.title, "Лицензия на убийство");
  assert.equal(p5.year, 1989);

  const p6 = parse("Jumanji (1995)/Jumanji.mkv", { collectionPart: true });
  assert.equal(p6.title, "Jumanji");
  assert.equal(p6.year, 1995);

  const p7 = parse("Jumanji - Welcome to the Jungle (2017)/01.mkv", { collectionPart: true });
  assert.equal(p7.title, "Jumanji - Welcome to the Jungle");
  assert.equal(p7.year, 2017);

  assert.deepEqual(collectionBaseTitles("Джуманджи: Кинотрилогия / Jumanji: Trilogy (1995-2019) BDRip"), ["Jumanji", "Джуманджи"]);
  assert.equal(stripMidPartNumber("Джуманджи 2: Зов джунглей"), "Джуманджи Зов джунглей");
  assert.equal(stripMidPartNumber("Spider-Man 2"), null);
  assert.equal(stripMidPartNumber("12 Monkeys"), null);
});

test("диапазоны лет, год в середине, дефис-билингва и русские теги после года", () => {
  const r1 = parse("Джуманджи: Кинотрилогия / Jumanji: Trilogy (1995-2019) BDRip");
  assert.equal(r1.title, "Джуманджи: Кинотрилогия");
  assert.equal(r1.enTitle, "Jumanji: Trilogy");
  assert.equal(r1.year, 1995);

  const r2 = parse("Jumanji.Trilogy.1995-2019.BDRip");
  assert.equal(r2.title, "Jumanji Trilogy");
  assert.equal(r2.year, 1995);

  const r3 = parse("Джуманджи (1995–2019)");
  assert.equal(r3.title, "Джуманджи");
  assert.equal(r3.year, 1995);

  const m1 = parse("Jumanji - 2017 - Welcome to the Jungle.mkv", { collectionPart: true });
  assert.equal(m1.title, "Jumanji - Welcome to the Jungle");
  assert.equal(m1.year, 2017);

  const m2 = parse("Jumanji.2017.Welcome.to.the.Jungle.mkv", { collectionPart: true });
  assert.equal(m2.title, "Jumanji Welcome to the Jungle");
  assert.equal(m2.year, 2017);

  const b1 = parse("1. Джуманджи - Jumanji (1995).mkv", { collectionPart: true });
  assert.equal(b1.title, "Джуманджи");
  assert.equal(b1.enTitle, "Jumanji");
  assert.equal(b1.year, 1995);
  assert.equal(b1.partNumber, 1);

  const b2 = parse("Матрица: Reloaded (2003)");
  assert.equal(b2.title, "Матрица: Reloaded");
  assert.equal(b2.enTitle, null);

  const t1 = parse("Джуманджи (1995) [От Дедушки].mkv", { collectionPart: true });
  assert.equal(t1.title, "Джуманджи");
  assert.equal(t1.year, 1995);

  const t2 = parse("Джуманджи (Jumanji) (1995) [От Дедушки].mkv", { collectionPart: true });
  assert.equal(t2.title, "Джуманджи");
  assert.equal(t2.enTitle, "Jumanji");
  assert.equal(t2.year, 1995);

  const t3 = parse("Jumanji (1995) (От Дедушки).mkv", { collectionPart: true });
  assert.equal(t3.title, "Jumanji");
  assert.equal(t3.enTitle, "Jumanji");
  assert.equal(t3.year, 1995);

  const t4 = parse("Джуманджи.1995.От Дедушки.mkv", { collectionPart: true });
  assert.equal(t4.title, "Джуманджи");
  assert.equal(t4.year, 1995);

  const t5 = parse("Лицензия на убийство (1989).mkv", { collectionPart: true });
  assert.equal(t5.title, "Лицензия на убийство");
  assert.equal(t5.year, 1989);
});

test("форматы Кинозала, Rutor и год в начале двуязычной скобки", () => {
  // Кинозал: сериалы с сезоном/сериями до оригинального названия и года
  const k1 = parse("Голубая шкатулка (2 сезон: 1-12 серии из 12) / Ao no Hako (Blue Box) / 2026 / ДБ (Дубляжная, StudioBand), ЛМ (Dream Cast), СТ / HEVC / WEBRip (1080p)");
  assert.equal(k1.title, "Голубая шкатулка");
  assert.equal(k1.enTitle, "Ao no Hako Blue Box");
  assert.equal(k1.year, 2026);
  assert.equal(k1.season, 2);

  const k2 = parse("Отец Тед (1-3 сезоны: 1-25 серии из 25) / Father Ted / 1995-1998 / СТ / WEB-DLRip (720p)");
  assert.equal(k2.title, "Отец Тед");
  assert.equal(k2.enTitle, "Father Ted");
  assert.equal(k2.year, 1995);
  assert.equal(k2.season, 1);

  // Кинозал: предлог «О» не должен отрезаться как служебная метка, а DVD/SATRip/ТК — должны
  const k3 = parse("О Саре / Om Sara / 2005 / ПМ / SATRip");
  assert.equal(k3.title, "О Саре");
  assert.equal(k3.enTitle, "Om Sara");
  assert.equal(k3.year, 2005);

  const k4 = parse("Седьмой игрок (1 сезон: 1-12 серии из 12) / 2026 / РУ, СТ / ТК / 4K, HEVC, SDR / WEB-DL (2160p)");
  assert.equal(k4.title, "Седьмой игрок");
  assert.equal(k4.year, 2026);
  assert.equal(k4.season, 1);

  const k5 = parse("Приключения Шерлока Холмса и доктора Ватсона (1-11 серии из 11) / 1979-1986 / РУ, СТ / 5 x DVD-9 + DVD-5");
  assert.equal(k5.title, "Приключения Шерлока Холмса и доктора Ватсона");
  assert.equal(k5.year, 1979);

  // Rutor: пакеты серий в квадратных скобках (в т.ч. кириллическая «х») и диапазон лет после [S01-10]
  const r1 = parse("Условный мент / Охта [07х01-24 из 120] (2026-2027) WEB-DL 1080p от Files-x");
  assert.equal(r1.title, "Условный мент / Охта");
  assert.equal(r1.year, 2026);
  assert.equal(r1.season, 7);

  const r2 = parse("Психопаспорт: Грешники системы / Psycho-Pass: Sinners of the System [01-03 из 03] (2019) WEBRip 1080p | D | СВ-Дубль");
  assert.equal(r2.title, "Психопаспорт: Грешники системы");
  assert.equal(r2.enTitle, "Psycho-Pass: Sinners of the System");
  assert.equal(r2.year, 2019);

  const r3 = parse("SpongeBob SquarePants - [S01-10] (1999-2017) HEVC");
  assert.equal(r3.title, "SpongeBob SquarePants");
  assert.equal(r3.year, 1999);
  assert.equal(r3.season, 1);

  // NNM-Club: HDTVRip не должен протекать в название
  const n1 = parse("Охота на пиранью (2006) HDTVRip [AV1/1080p] [Телеверсия]");
  assert.equal(n1.title, "Охота на пиранью");
  assert.equal(n1.year, 2006);

  const n2 = parse("След (2026) HDTVRip [H.264] (серии 3585-3635)");
  assert.equal(n2.title, "След");
  assert.equal(n2.year, 2026);

  // Сборники Джуманджи и Форсаж: одно английское слово, цифра в конце, 10./11. в папке и «2 Fast 2 Furious»
  const j1 = parse("Jumanji/Джуманджи.Jumanji.1995.4K.Remastered.BDRip-HEVC.1080p.mkv", { collectionPart: true });
  assert.equal(j1.title, "Джуманджи");
  assert.equal(j1.enTitle, "Jumanji");
  assert.equal(j1.year, 1995);

  const f2 = parse("Форсаж.Антология.The.Fast.and.the.Furious.Anthology/02.Двойной форсаж.2.Fast.2.Furious.2003.BDRip-HEVC.1080p.mkv", { collectionPart: true });
  assert.equal(f2.title, "Двойной форсаж");
  assert.equal(f2.enTitle, "2 Fast 2 Furious");
  assert.equal(f2.partNumber, 2);
  assert.equal(f2.year, 2003);

  const f6 = parse("Форсаж.Антология.The.Fast.and.the.Furious.Anthology/06.Форсаж.6.Furious.6.2013.Extended.Cut.BDRip-HEVC.1080p.mkv", { collectionPart: true });
  assert.equal(f6.title, "Форсаж 6");
  assert.equal(f6.enTitle, "Furious 6");
  assert.equal(f6.partNumber, 6);
  assert.equal(f6.year, 2013);

  const f9 = parse("Форсаж.Антология.The.Fast.and.the.Furious.Anthology/10.Форсаж.9.F9.2021.Theatrical.Cut.BDRip-HEVC.1080p.mkv", { collectionPart: true });
  assert.equal(f9.title, "Форсаж 9");
  assert.equal(f9.enTitle, "F9");
  assert.equal(f9.partNumber, 10);
  assert.equal(f9.year, 2021);

  const f10 = parse("Форсаж.Антология.The.Fast.and.the.Furious.Anthology/11.Форсаж.10.Fast.X.2023.BDRip-HEVC.1080p.mkv", { collectionPart: true });
  assert.equal(f10.title, "Форсаж 10");
  assert.equal(f10.enTitle, "Fast X");
  assert.equal(f10.partNumber, 11);
  assert.equal(f10.year, 2023);

  // Локальная библиотека: «Русское (ГОД. English).mkv»
  for (const [file, ru, en, year] of [
    ["Солдат (1998. Soldier).mkv", "Солдат", "Soldier", 1998],
    ["Убить пересмешника (1962. To Kill a Mockingbird).mkv", "Убить пересмешника", "To Kill a Mockingbird", 1962],
    ["Гражданин Кейн (1941. Citizen Kane).mkv", "Гражданин Кейн", "Citizen Kane", 1941]
  ]) {
    const p = parse(file);
    assert.equal(p.title, ru, file);
    assert.equal(p.ruTitle, ru, file);
    assert.equal(p.enTitle, en, file);
    assert.equal(p.year, year, file);
  }
});


test("год, входящий в название части сборника, сохраняется в названии", () => {
  for (const [file, title] of [
    ["Космическая одиссея 2001 года.mkv", "Космическая одиссея 2001 года"],
    ["Космическая.одиссея.2001.года.mkv", "Космическая одиссея 2001 года"],
    ["The 2000 Year Old Man.mkv", "The 2000 Year Old Man"]
  ]) {
    const parsed = parse(file, { collectionPart: true, currentYear: 2026 });
    assert.equal(parsed.year, null, file);
    assert.deepEqual(parsed.queries, [title], file);
  }
  const dated = parse("Космическая одиссея 2001 года (1968).mkv", { collectionPart: true, currentYear: 2026 });
  assert.equal(dated.year, 1968);
  assert.equal(dated.title, "Космическая одиссея 2001 года");
});


test("сегменты Кинозала разделяются по позиции года", () => {
  const film = parse("О / O / 2006 / ДБ / WEBRip");
  assert.equal(film.title, "О");
  assert.equal(film.enTitle, "O");
  const titleLikeCredits = parse("СТ: История / Sub Rosa / 2020 / ДБ");
  assert.equal(titleLikeCredits.title, "СТ: История");
  assert.equal(titleLikeCredits.enTitle, "Sub Rosa");
  const series = parse("Тайна (2 сезон) / Sub Rosa / 2020 / ДБ / SDR / Dolby Digital");
  assert.deepEqual(series.queries, ["Sub Rosa", "Тайна"]);
  assert.equal(series.year, 2020);
  assert.equal(series.season, 2);
  assert.deepEqual(parse("Тайна (2 сезон) / 2020 / ДБ / SDR").queries, ["Тайна"]);
  assert.equal(parse("Тайна [S01] (2023-1917).mkv", { currentYear: 2026 }).year, null);
  assert.equal(parse("Тайна [S01] / Dark / 2020-2090 / WEBRip", { currentYear: 2026 }).year, null);
  assert.equal(parse("Тайна [S01] / Dark / 2020-2023 / WEBRip", { currentYear: 2026 }).year, 2020);
  assert.equal(parse("Тайна (2020) [S01] / Original (2019) / 2020 / WEBRip").year, 2020);
});

test("одно латинское слово не отделяется без подтверждения названия", () => {
  for (const file of ["Мир Minecraft (2025).mkv", "Папка/Мир.Minecraft.2025.mkv"]) {
    const parsed = parse(file, { collectionPart: true });
    assert.equal(parsed.title, "Мир Minecraft");
    assert.equal(parsed.enTitle, null);
  }
  const cam = parse("Три богатыря и гуси-лебеди (2026) CamRip [H.264/1080p] [AD] [PR]");
  assert.deepEqual(cam.queries, ["Три богатыря и гуси-лебеди"]);
  const sequel = parse("Красный 2 Red 2 Again (2013).mkv");
  assert.equal(sequel.title, "Красный 2");
  assert.equal(sequel.enTitle, "Red 2 Again");
});

test("номер части с точкой требует подтверждения от родительской папки", () => {
  for (const [file, title] of [
    ["Папка/28.Дней.спустя.2002.mkv", "28 Дней спустя"],
    ["Сборник/12.Разгневанных.мужчин.1957.mkv", "12 Разгневанных мужчин"]
  ]) {
    const parsed = parse(file, { collectionPart: true });
    assert.equal(parsed.title, title);
    assert.equal(parsed.partNumber, null);
  }
  const series = parse("Менталист 1 сезон/10.Красный кирпич и плющ (Red Brick and Ivy).mkv", { collectionPart: true });
  assert.equal(series.title, "Красный кирпич и плющ");
  assert.equal(series.partNumber, 10);
});

test("год в начале скобки извлекается по формату двуязычного имени", () => {
  for (const [file, title, enTitle] of [
    ["Хроники (1917 год).mkv", "Хроники 1917 год", null],
    ["Пункт (1941 - Начало).mkv", "Пункт 1941 - Начало", null],
    ["Космос (2012 Space Odyssey).mkv", "Космос", "2012 Space Odyssey"]
  ]) {
    const parsed = parse(file);
    assert.equal(parsed.title, title);
    assert.equal(parsed.enTitle, enTitle);
    assert.equal(parsed.year, null);
  }
  assert.equal(parse("Солдат (1998. Soldier).mkv").year, 1998);
  assert.equal(parse("Проект X. Дорвались (2012. Project X) [Extended Cut] 1080p.mkv").year, 2012);
});

test("пакет Rutor отличает одиночную серию от диапазона", () => {
  assert.equal(parse("Чародеи (2 серии из 2) / 1982 / РУ / DVDRip").episode, null);
  for (const separator of ["x", "х"]) {
    const episode = parse("Тайна / Original [01" + separator + "03 из 12] (2020) WEBRip");
    assert.equal(episode.enTitle, "Original");
    assert.equal(episode.season, 1);
    assert.equal(episode.episode, 3);
    const pack = parse("Тайна / Original [01" + separator + "03-12 из 12] (2020) WEBRip");
    assert.equal(pack.enTitle, "Original");
    assert.equal(pack.season, 1);
    assert.equal(pack.episode, null);
  }
});

test("неизвестные релиз-теги после года удаляются по формату", () => {
  for (const [name, title, year, queries = [title]] of [
    ["Million Dollar Baby 2004 IVC", "Million Dollar Baby", 2004],
    ["Million.Dollar.Baby.2004.IVC.1080p.BDRemux", "Million Dollar Baby", 2004],
    ["Movie 2012 ARROW", "Movie", 2012],
    ["Movie.2018.CRITERION.1080p.BluRay", "Movie", 2018],
    ["Movie 2009 BFI", "Movie", 2009],
    ["Movie 2020 XYZ", "Movie", 2020],
    ["Film 2015 SomeGroup", "Film", 2015],
    ["Film.2015-GROUP", "Film", 2015],
    ["Три богатыря и гуси-лебеди (2026) CamRip [H.264/1080p]", "Три богатыря и гуси-лебеди", 2026],
    ["Уничтожь их / Bring Them Down (2024) TS 1080p | L", "Уничтожь их", 2024, ["Bring Them Down", "Уничтожь их"]],
    ["Матрица: Трилогия / The Matrix: Trilogy (1999-2003) HD-DVDRip-HEVC", "Матрица: Трилогия", 1999, ["The Matrix: Trilogy", "Матрица: Трилогия"]]
  ]) {
    for (const collectionPart of [false, true]) {
      const p = parse(name, { collectionPart });
      assert.equal(p.title, title, name);
      assert.equal(p.year, year, name);
      assert.deepEqual(p.queries, queries, name);
    }
  }
});

test("слова и числа в названиях не принимаются за хвост релиза", () => {
  for (const [name, title, year, opts, markers = {}] of [
    ["2001: A Space Odyssey", "2001: A Space Odyssey", null],
    ["2001.mkv", "2001", null],
    ["Blade Runner 2049", "Blade Runner 2049", null],
    ["Blade Runner 2049 (2017)", "Blade Runner 2049", 2017],
    ["Blade.Runner.2049.2017.2160p.mkv", "Blade Runner 2049", 2017],
    ["1917 (2019).mkv", "1917", 2019],
    ["Wonder Woman 1984 (2020)", "Wonder Woman 1984", 2020],
    ["Class of 1999 II", "Class of 1999 II", null],
    ["Space 1999: UFO", "Space 1999: UFO", null],
    ["Future: 2024 XYZ", "Future: 2024 XYZ", null],
    ["Film (2019) Space 1999 UFO", "Film Space 1999 UFO", 2019],
    ["Jumanji - 2017 - Welcome to the Jungle.mkv", "Jumanji - Welcome to the Jungle", 2017, { collectionPart: true }],
    ["Dune.2021.FRENCH.1080p.WEB-DL.mkv", "Dune", 2021],
    ["Dune.2021.MULTi.1080p.mkv", "Dune", 2021],
    ["Show 2024 Part 2", "Show 2024 Part 2", null],
    ["Show 2024 Episode 1", "Show", 2024, {}, { episode: 1 }],
    ["Show 2024 Special", "Show", 2024, {}, { season: 0 }],
    ["Show 2024 SPECIAL 1080p", "Show", 2024, {}, { season: 0 }],
    ["Film 2035 XYZ", "Film 2035 XYZ", null]
  ]) {
    const parsed = parse(name, opts);
    assert.equal(parsed.title, title, name);
    assert.equal(parsed.year, year, name);
    assert.deepEqual(parsed.queries, [title], name);
    for (const [key, value] of Object.entries(markers)) assert.equal(parsed[key], value, name);
  }
});

test('DCPRip and SDR release tags preserve the title and year', () => {
  const result = parse('Avengers Doomsday 2026 DCPRip SDR');
  assert.equal(result.title, 'Avengers Doomsday');
  assert.equal(result.year, 2026);
  assert.deepEqual(result.queries, ['Avengers Doomsday']);
});

test("релизные метки после даты не попадают в поисковые запросы", () => {
  for (const tag of ["TSRip", "HDCam", "HD-CAM", "NORDiC", "V2", "AI Upscaled", "MULTI VFF"]) {
    for (const name of [
      `Example 2024 ${tag}`,
      `Example.2024.${tag.replaceAll(" ", ".")}.1080p.mkv`,
      `Example (2024) [${tag}]`,
      `Пример / Example (2024) ${tag} WEB-DL`
    ]) {
      for (const collectionPart of [false, true]) {
        const parsed = parse(name, { collectionPart });
        const bilingual = name.startsWith("Пример");
        assert.equal(parsed.year, 2024, name);
        assert.equal(parsed.title, bilingual ? "Пример" : "Example", name);
        assert.deepEqual(parsed.queries, bilingual ? ["Example", "Пример"] : ["Example"], name);
      }
    }
  }

  const series = parse("Example.S01E02.2020-2024.MULTi.VFQ.NORDiC.V3.AI.Upscaled.HDCam");
  assert.deepEqual([series.title, series.year, series.season, series.episode], ["Example", 2020, 1, 2]);
  const slash = parse("Пример / Example / 2024 / MULTI VFF / NORDiC / HDCam");
  assert.equal(slash.year, 2024);
  assert.deepEqual(slash.queries, ["Example", "Пример"]);
  const twoYears = parse("Example (1999) Returns (2024) V2");
  assert.deepEqual([twoYears.title, twoYears.year], ["Example 1999 Returns", 2024]);
});

test("совпадения с релизными метками в названии сохраняются", () => {
  for (const [name, title, year] of [
    ["Nordic Stories V2 (2024)", "Nordic Stories V2", 2024],
    ["Example V2.1080p.mkv", "Example V2", null],
    ["Example (2024) Nordic Stories", "Example Nordic Stories", 2024],
    ["Example 2024 V2 Stories", "Example 2024 V2 Stories", null],
    ["Example 2035 NORDiC", "Example 2035 NORDiC", null]
  ]) {
    const parsed = parse(name);
    assert.deepEqual([parsed.title, parsed.year], [title, year], name);
  }
});

test("квадратные скобки в начале могут содержать название", () => {
  for (const name of ["[REC].2007.x264.BDRip.mkv", "[REC] (2007).mkv", "[Group] [REC] [2007] [1080p].mkv"]) {
    const parsed = parse(name);
    assert.deepEqual([parsed.title, parsed.year, parsed.queries], ["REC", 2007, ["REC"]], name);
  }
});

test("издания, озвучки и обозначения источника после года", () => {
  for (const [name, title, year, edition = "default"] of [
    ["The.Mule.2018.Lic.BDREMUX.2160p.HDR.seleZen.mkv", "The Mule", 2018],
    ["Scream.2022.Lic.BDRip.1080p.seleZen.mkv", "Scream", 2022],
    ["The.Housemaid.2025.D.BDRip.1080p.seleZen.mkv", "The Housemaid", 2025],
    ["Spider-Man.Into.the.Spider-Verse.2018.Local.BDRip.1080p.seleZen.mkv", "Spider-Man Into the Spider-Verse", 2018],
    ["The Great Dictator.1940.CC. BDRemux. rutracker.mkv", "The Great Dictator", 1940],
    ["Once.Upon.a.Time.in.America.1984.Extended.Cut.Jaskier.mkv", "Once Upon a Time in America", 1984, "extended"],
    ["City Lights.1931.Criterion Collection.BD-Rip.1080p-WiKi.mkv", "City Lights", 1931],
    ["Requiem for a Dream.2000.BD.Rip.1080p.mkv", "Requiem for a Dream", 2000],
    ["American Beauty.1999.BD.Rip.1080p.mkv", "American Beauty", 1999],
    ["Resident.Evil.The.Final.Chapter.2017.Lic.BDRip.1080.ExKinoRay.mkv", "Resident Evil The Final Chapter", 2017],
    ["The.Worst.Person.in.the.World.2021.UK.MUBI.BDRemux.1080p-rutracker.mkv", "The Worst Person in the World", 2021],
    ["Eternal.Sunshine.of.the.Spotless.Mind.2004.Kino.Lorber.UHD.BDRemux.2160p", "Eternal Sunshine of the Spotless Mind", 2004],
    ["When.Harry.Met.Sally.1989.Shout.Factory.BDRemux.1080p", "When Harry Met Sally", 1989]
  ]) {
    for (const collectionPart of [false, true]) {
      const parsed = parse(name, { collectionPart });
      assert.deepEqual([parsed.title, parsed.year, parsed.edition], [title, year, edition], name);
      assert.deepEqual(parsed.queries, [title], name);
      assert.equal(parsed.collectionHint, false, name);
    }
  }

  for (const [name, enTitle, ruTitle, year] of [
    ["Страх.и.ненависть.в.Лас-Вегасе.Fear.and.Loathing.in.Las.Vegas.1998.Arrow.Films.BDRip-HEVC.1080p", "Fear and Loathing in Las Vegas", "Страх и ненависть в Лас-Вегасе", 1998],
    ["Славные.парни.Goodfellas.1990.25th.Anniversary.BDRip-HEVC.1080p", "Goodfellas", "Славные парни", 1990]
  ]) {
    const parsed = parse(name);
    assert.equal(parsed.year, year, name);
    assert.deepEqual(new Set(parsed.queries), new Set([enTitle, ruTitle, `${ruTitle} ${enTitle}`]), name);
  }
});

test("кириллические обозначения качества и Open Matte", () => {
  const leon = parse("Leon Director's cut - Леон 1994 4К.mkv");
  assert.deepEqual([leon.title, leon.enTitle, leon.year, leon.edition], ["Леон", "Leon", 1994, "directors_cut"]);

  for (const [name, title, year] of [
    ["Апгрейд. 2018. 1080р. HEVC. 10bit. (1).mkv", "Апгрейд", 2018],
    ["LOTR Return of the King Open Matte Hybrid 1080p.mkv", "LOTR Return of the King", null],
    ["LOTR Two Towers Open Matte Hybrid 1080p.mkv", "LOTR Two Towers", null],
    ["LOTR the Fellowship of the Ring (2001) custom Open Matte Hybrid 1080p.mkv", "LOTR the Fellowship of the Ring", 2001],
    ["The Local Hero.1983.BD-Rip.mkv", "The Local Hero", 1983],
    ["Open Matte.2024.1080p.mkv", "Open Matte", 2024]
  ]) {
    const parsed = parse(name);
    assert.deepEqual([parsed.title, parsed.year, parsed.queries], [title, year, [title]], name);
  }
});

test("год сериала между сезоном и техническими метками", () => {
  for (const [name, title, year] of [
    ["Ayda!.S01.2026.WEB-DL.2160p.SDR", "Ayda!", 2026],
    ["[Deadmau- RAWS] Cyberpunk.Edgerunners.S01.x264.2022.BDRip.1080p.Deadmauvlad", "Cyberpunk Edgerunners", 2022],
    ["U.kraya.bezdny.S01.2024.WEB-DL.1080p", "U kraya bezdny", 2024],
    ["Blade.Runner.2099.S01.1080p", "Blade Runner 2099", null],
    ["Blade.Runner.2099.S01.2026.1080p", "Blade Runner 2099", 2026]
  ]) {
    const parsed = parse(name);
    assert.deepEqual([parsed.title, parsed.year, parsed.season, parsed.episode], [title, year, 1, null], name);
  }
});

test("характеристики дисков и студии дубляжа не попадают в queries", () => {
  const ruTitle = "Миссия невыполнима: Последствия";
  const enTitle = "Mission: Impossible - Fallout";
  for (const disc of ["DVD5", "DVD9+DVD5"]) {
    const parsed = parse(`${ruTitle} / ${enTitle} (2018) ${disc} | IMAX Edition | Custom`);
    assert.equal(parsed.year, 2018);
    assert.deepEqual(parsed.queries, [enTitle, ruTitle]);
  }
  for (const separator of [" ", " | ", " / "]) {
    const dune = parse(`Дюна: Часть вторая / Dune: Part Two (2024)${separator}WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio`);
    assert.equal(dune.year, 2024);
    assert.deepEqual(dune.queries, ["Dune: Part Two", "Дюна: Часть вторая"]);
  }
});

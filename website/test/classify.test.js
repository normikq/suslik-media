"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { classify } = require("../classify");
const { isNonVideo } = require("../public/searchcore");

test("classify by Torznab/Newznab categories (priority over title)", async (t) => {
  await t.test("Adult 6xxx returns other (highest category priority)", () => {
    assert.equal(classify("Adult Movie 1080p", [6000]), "other");
    assert.equal(classify("Adult S01E01 1080p", [5000, 6000]), "other"); // 6000 beats 5000
    assert.equal(classify("Explicit Content", [6010]), "other");
  });

  await t.test("TV 5xxx returns series", () => {
    assert.equal(classify("Some Show", [5000]), "series");
    assert.equal(classify("Anime 1080p Movie Title", [5070]), "series"); // Anime in 5070
    assert.equal(classify("Documentary HD", [5010]), "series");
  });

  await t.test("Movies 2xxx returns movie", () => {
    assert.equal(classify("Movie Title", [2000]), "movie");
    assert.equal(classify("4K UHD Film", [2045]), "movie");
    // Category takes precedence even if title mentions "Season" or "S01"
    assert.equal(classify("Movie S01 Special", [2000]), "movie");
  });

  await t.test("Other categories (Audio 3xxx, PC/Console 1xxx & 4xxx, Books 7xxx, etc.)", () => {
    assert.equal(classify("Audio album", [3000]), "other");
    assert.equal(classify("PC Game 2024", [4000]), "other");
    assert.equal(classify("Console Game", [1000]), "other");
    assert.equal(classify("E-Book Fiction", [7000]), "other");
    assert.equal(classify("Misc software", [8000]), "other");
  });

  await t.test("Unmapped category (< 1000 or >= 9000) falls back to title heuristics", () => {
    assert.equal(classify("Breaking Bad S01 1080p", [500]), "series");
    assert.equal(classify("Inception 2010 BDRip", [500]), "movie");
    assert.equal(classify("Breaking Bad S01 1080p", [99999]), "series");
    assert.equal(classify("Inception 2010 BDRip", [99999]), "movie");
  });
});

test("classify series by title heuristics", async (t) => {
  await t.test("Standard SxxEyy and Sxx tokens", () => {
    assert.equal(classify("Severance S01E01 1080p"), "series");
    assert.equal(classify("Severance S02E10 WEB-DL"), "series");
    assert.equal(classify("The Office S05 720p"), "series");
  });

  await t.test("English season and episode markers", () => {
    assert.equal(classify("Stranger Things Season 4 BDRip"), "series");
    assert.equal(classify("Westworld Seasons 1-3"), "series");
    assert.equal(classify("Planet Earth Complete Series 1080p"), "series");
    assert.equal(classify("Ted Lasso Episode 05"), "series");
    assert.equal(classify("Ted Lasso Episodes 1-6"), "series");
    assert.equal(classify("Show Name 01 of 10"), "series");
  });

  await t.test("Russian series markers (сезон, сериал, серия, серии, эпизод, X из Y)", () => {
    assert.equal(classify("Чернобыль 1 сезон 1080p"), "series");
    assert.equal(classify("Слово пацана Сезон 2 WEB-DL"), "series");
    assert.equal(classify("Интерны Серия 5"), "series");
    assert.equal(classify("Интерны Серии 1-20"), "series");
    assert.equal(classify("Бригада (сериал) 2002"), "series");
    assert.equal(classify("Новый Эпизод 10"), "series");
    assert.equal(classify("Шоу 03 из 12 1080p"), "series");
  });

  await t.test("TV tag tokens", () => {
    assert.equal(classify("Concert [TV] 720p"), "series");
    assert.equal(classify("Special Event [TV-1]"), "series");
  });
});

test("classify movies by video release tags", async (t) => {
  await t.test("Optical rips and sources", () => {
    assert.equal(classify("Inception 2010 BDRip 1080p"), "movie");
    assert.equal(classify("Gladiator BD-Rip 720p"), "movie");
    assert.equal(classify("The Dark Knight BDRemux"), "movie");
    assert.equal(classify("Interstellar BluRay 1080p"), "movie");
    assert.equal(classify("Avatar Blu-ray 4K"), "movie");
    assert.equal(classify("Old Film DVDRip"), "movie");
    assert.equal(classify("Concert DVD5"), "movie");
    assert.equal(classify("Live Show DVD9"), "movie");
  });

  await t.test("Web and HDTV sources", () => {
    assert.equal(classify("Dune Part Two WEB-DL 2160p"), "movie");
    assert.equal(classify("Dune WEB-DLRip"), "movie");
    assert.equal(classify("Civil War WEBRip"), "movie");
    assert.equal(classify("Broadcast Event HDTVRip"), "movie");
    assert.equal(classify("Live Broadcast TVRip"), "movie");
    assert.equal(classify("Satellite Capture SATRip"), "movie");
  });

  await t.test("Cam, Telesync and Screener", () => {
    assert.equal(classify("New Film CAMRip"), "movie");
    assert.equal(classify("New Film HDCAM"), "movie");
    assert.equal(classify("New Film HDTS"), "movie");
    assert.equal(classify("Award Screener DVDScr"), "movie");
  });

  await t.test("Codecs, resolutions and formats", () => {
    assert.equal(classify("Action Movie 4K"), "movie");
    assert.equal(classify("Epic Movie UHD HDR10"), "movie");
    assert.equal(classify("Adventure Film x265 HEVC"), "movie");
    assert.equal(classify("Classic Film AVC H.264"), "movie");
    assert.equal(classify("Modern Film Dolby Vision IMAX"), "movie");
    assert.equal(classify("Clean 1080i Capture"), "movie");
    assert.equal(classify("Low Res 480p Video"), "movie");
  });
});

test("classify non-video content as other", async (t) => {
  await t.test("Games and Repacks", () => {
    assert.equal(classify("Cyberpunk 2077 PC RePack"), "other");
    assert.equal(classify("Elden Ring FitGirl"), "other");
    assert.equal(classify("GTA V xatab"), "other");
    assert.equal(classify("Game Title R.G. Mechanics"), "other");
    assert.equal(classify("God of War PS4"), "other");
    assert.equal(classify("Zelda Nintendo NSW"), "other");
    assert.equal(classify("Halo Xbox"), "other");
  });

  await t.test("Music and Audio", () => {
    assert.equal(classify("Pink Floyd FLAC Lossless"), "other");
    assert.equal(classify("Best Hits MP3 320kbps"), "other");
    assert.equal(classify("Artist Discography APE"), "other");
    assert.equal(classify("Группа Кино Дискография"), "other");
    assert.equal(classify("Movie Soundtrack OST"), "other");
    assert.equal(classify("Композитор Саундтрек"), "other");
    assert.equal(classify("Книга Аудиокнига MP3"), "other");
    assert.equal(classify("Novel Audiobook"), "other");
    assert.equal(classify("Master Audio WavPack"), "other");
  });

  await t.test("Books and Documents", () => {
    assert.equal(classify("Programming Guide PDF"), "other");
    assert.equal(classify("Fantasy Novel FB2 EPUB"), "other");
    assert.equal(classify("Technical Spec DJVU"), "other");
    assert.equal(classify("Comics Issue CBR CBZ"), "other");
    assert.equal(classify("E-reader file MOBI"), "other");
  });

  await t.test("Software and Operating Systems", () => {
    assert.equal(classify("Adobe Photoshop Portable"), "other");
    assert.equal(classify("Utility Keygen Crack"), "other");
    assert.equal(classify("Tool Activator"), "other");
    assert.equal(classify("Microsoft Office 2021"), "other");
    assert.equal(classify("Windows 11 Pro 64bit"), "other");
    assert.equal(classify("Ubuntu Linux 24.04"), "other");
    assert.equal(classify("Custom ROM Android"), "other");
    assert.equal(classify("macOS Sequoia Installer"), "other");
    assert.equal(classify("Distro [ISO]"), "other");
  });
});

test("classify edge cases and fallbacks", async (t) => {
  await t.test("Series tag takes precedence over video tag in title", () => {
    // Both SERIES and VIDEO match -> must be series
    assert.equal(classify("Breaking Bad S01 1080p BDRip HEVC"), "series");
    assert.equal(classify("The Wire Complete Series 720p WEB-DL"), "series");
  });

  await t.test("Unknown for ambiguous or bare names", () => {
    assert.equal(classify("Just A Name"), "unknown");
    assert.equal(classify(""), "unknown");
    assert.equal(classify(null), "unknown");
    assert.equal(classify(undefined), "unknown");
    assert.equal(classify(12345), "unknown");
  });
});

test("cross-media search applies the same non-video rules in the browser and server", () => {
  const rejected = [
    ["Анджей Сапковский - Ведьмак 8. Сезон гроз (2023) MP3"],
    ["OST - Ведьмак: Сезон 2 / The Witcher: Season 2 [24-bit Hi-Res] (2021) FLAC"],
    ["OST - Arcane - Arcane League of Legends: Season 2 Original Soundtrack [Extended Edition] (2025) MP3 / FLAC"],
    ["VA - Arcane League of Legends: Season 2 (Soundtrack from the Animated Series) (2024) [FLAC|Lossless|WEB-DL|tracks]"],
    ["Серия книг - «Хроники Дюны» (2015-2024) FB2"],
    ["Книжная серия | Вселенная Метро 2033/2035 [139 книг] (2007-2020) [FB2]"],
    ["Николя Денешо - The Last of Us. Как серия исследует человеческую природу (2024) MP3 / FB2"],
    ["Elisabeth Vincentelli | Артбук по мультсериалу Аркейн / The Art and Making of Arcane (2024) [PDF]"],
    ["The Art and Making of Arcane (2024) [CBZ]"],
    ["Minecraft: Story Mode - Season Two. Episode 1-5 [Update 1] (2017) PC | Лицензия"],
    ["Minecraft: Story Mode - A Telltale Games Series. Episode 1-8 (2016) PC | Лицензия"],
    ["{Metal (Lossless)} Crystal Skull - Arcane Tales (2025) [FLAC|Lossless|WEB-DL|tracks]"],
    ["{House, Techno} Arcane - Automaton (2016) [FLAC|Lossless|WEB-DL|24Bit|tracks]"],
    ["{Rock (Lossless)} Arcane Focus - Volume One (2023) [FLAC|Lossless|WEB-DL|tracks]"],
    ["Arcane Focus - Volume One (2023) WEB-DL FLAC"],
    ["Arcane Focus - Volume One (2023) WEB-DL tracks"],
    ["Кип Торн | Интерстеллар: наука за кадром (2015) [TXT, RTF]"],
    ["Blizzard - История мира Warcraft (Lore, Лор) DOC"],
    ["Дмитрий Глуховский | Метро 2033 (2008) [M4B|AAC]"],
    ["3D print - Neko Figurines - Hinako (Silent Hill F) [STL]"],
    ["The Last of Us: Part I (Scene Rune)"],
    ["Warcraft III: Reforged (Scene Razor1911)"],
    ["Resident Evil Requiem (Scene Tenoke)"],
    ["SILENT HILL f (Scene Rune)"],
    ["Metro: Last Light (Scene PLAZA)"],
    ["Minecraft Legends (Scene Tenoke)"],
    ["[Switch] Minecraft Dungeons (2020) [Switch] [USA] 10.2.0 [NSZ]"],
    ["Minecraft Dungeons [Switch]"],
    ["Minecraft: Pocket Edition 1.21.10.20.BETA Mod by MODAPKOKI"],
    ["Arcane Quest Legends 2 Offline v1.0.10"],
    ["Шахматы Гарри Поттер (2011) DjVu"],
    ["Fallout Vibes MP3"],
    ["Fallout Tactics: Brotherhood of Steel [P] [RUS + ENG / RUS + ENG] (2001, RPG, TBS) (1.27) [ReBuild, 02.07.26, Mod]"],
    ["Fallout music group - STIX (KONTAKT)"],
    ["Fallout Антология [Ru] (L) 2008"],
    ["Fallout 4 [Русификатор - Звук] (1.01 + FH 1.2 + NW 1.1) [COOL-GAMES]"],
    ["Arcane Merchant [P] [RUS + ENG + 10 / ENG] (2026, Simulation) (23685272) [Portable]"],
    ["Arcane Trigger [P] [ENG + 2 / ENG + 2] (2025, Arcade) [Portable]"],
    ["Arcane Tales - Ancestral War - 2025 (Power Metal / Symphonic Metal)"],
    ["Librarian: Tidy Up the Arcane Library", "Adventure/Quest"],
    ["{Adventure/Quest} Librarian: Tidy Up the Arcane Library"],
    ["Звуковые библиотеки - Boom Library - Magic - Arcane Forces [WAV]", "Звуковые библиотеки"],
    ["Boom Library - Magic - Arcane Forces [WAV]"],
    ["Mass Effect 2 Arrival (2011) РС | DLC"],
    ["Mortal Kombat 1 (2023) [Ru/Multi] (Build 17941244/dlc) Scene voices38", "Arcade"],
    ["Def Leppard - Diamond Star Halos (2022) [OGG Vorbis|480 Kbps] <Rock, Hard Rock, Pop Rock>", "Rock"],
    ["Mass Effect: Andromeda (2017) WEBRip [H.264/1080p-LQ] [Трейлер#2]", "Игровое видео"],
    ['Fallout 4 - Сборка модов "Безбарьерный моддинг" на основе Horizon [RUS + ENG + 1] (1.9.4d) [1.10.163 Steam]'],
    ["Fallout 2: Restoration Project (2014) [Ru/En] (2.3.3) Mod killap"],
    ["Fallout: Unknown Path (Launcher & Worldmap Randomizer embedded) (2026, RUS, MOD, ver 1.026/1.15/1.02, 02.11.2026) Fallout ET TU (Fallout 1 in 2)"],
    ["Fallout 4 - Локализация игровых текстур от Hiro - Special Edition [+ все DLC] (2016) PC"],
    ["The Elder Scrolls V: Skyrim - Legendary Edition (2011) XBOX360"],
    ["Франк Экстанази - Skyrim. История создания великой игры (2023) МР3"],
    ["Half-Life 2: Episode Two (2007) PC"],
    ["Half-Life 2: Episode One [v48] (2014) Android"],
    ["Terraria (2013) [PSVita] [EUR] 3.60 [HENkaku] [License] [En]", "PS Vita"],
    ["Terraria (2016) [WiiU] [USA] 5.3.2 [Loadiine GX2] [eShop] [En]", "Wii U"],
    ["Gothic Spirits - Collection (2005-2015) ALAC"],
    ["ATFType - Wedding Gothic Font Family [OTF, TTF, WOFF2]", "Шрифты"],
    ["Dark Souls: Desighn Works [1276x1799] (2014) JPG"],
    ["Комикс - Left 4 Dead: The Sacrifice [01-04] (2010) JPEG"],
    ["The Elder Scrolls V: Skyrim Reloaded 2016 4k nextgen (2013-2016) [Ru] (1.9.32.0.8/2.7final/dlc) Repack/Mod MaxiFaxi"],
    ["The Elder Scrolls V: Skyrim (2021) [Ru/Multi] (1.6.318.0.8) License CODEX [Anniversary Edition]"],
    ["[Без таблетки] The Elder Scrolls V: Skyrim (L) [Multi4\\+] 2011"],
    ["The Elder Scrolls V: Skyrim (2011) [En] (1.0) License Razor1911"],
    ["Minecraft 1.19.21.01 [Ru/Multi]"],
    ["Minecraft Preview (beta-1.18.3064.0)"],
    ["Minecraft 1.18.0.02 Final [Ru/Multi]"],
  ];
  for (const [title, forum] of rejected) {
    assert.equal(isNonVideo(title, forum), true, title);
    assert.equal(classify(title, [], forum), "other", title);
  }

  const videoTitles = [
    "Dune.Part.Two.2024.REPACK.1080p",
    "Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) BDRemux 1080p | IMAX Edition",
    "Властелин колец: Братство кольца (2001) BDRip 1080p | Extended Edition",
    "Бэтмен против Супермена [Ultimate Edition]",
    "Парни из Трейлерного парка / Trailer Park Boys",
    "Интерстеллар / Interstellar (2014) BDRemux 1080p | FLAC",
    "Arcane Season 2 WEB-DL 2160p | FLAC",
    "Warcraft (2016) 3D-Video",
    "Harry Potter Blu-ray 3D",
    "Resident Evil HybridRip",
    "Silent Hill Open Matte",
    "Tracks (2013) WEB-DL",
    "The Switch (2010)",
    "Doc (2025) Season 1",
  ];
  for (const title of videoTitles) {
    assert.equal(isNonVideo(title), false, title);
    assert.notEqual(classify(title), "other", title);
  }
  assert.equal(isNonVideo("Игра Престолов / Game of Thrones (2011-2019) BDRip 1080p (сезон 1-8, серии 1-73 из 73)", "Игра престолов / Game of Thrones (сериалы по франшизе)"), false);
  assert.equal(classify("Игра Престолов / Game of Thrones (2011-2019) BDRip 1080p (сезон 1-8, серии 1-73 из 73)", [], "Игра престолов / Game of Thrones (сериалы по франшизе)"), "series");
  assert.equal(isNonVideo("Симпсоны / The Simpsons (2015) HDTVRip [H.264] [MP4|1280x720]", "Архив КПК и Мобильных устройств"), false);
  assert.equal(isNonVideo("Брат / Брат 2: Дилогия (1997/2000) WEB-DLRip [H.264] [MP4|1024x576]", "Архив КПК и Мобильных устройств"), false);
  assert.equal(isNonVideo("Oblivion VPN (Unofficial Warp Client) 6 [Ru/Multi]", "Архив КПК и Мобильных устройств"), true);

  const forums = [
    "OST", "OST (Lossless)", "Артбуки", "Многоавторские серии и сборники", "Звуковые библиотеки", "Игры для Android", "Action (TPS)", "Action (FPS)", "Strategy (RTS/TBS/Grand)", "Adventure/Quest", "Simulation (Other)", "RPG", "TPS", "FPS"
  ];
  for (const forum of forums) {
    const title = "Arcane Season 2 WEB-DL";
    assert.equal(isNonVideo(title, forum), true, forum);
    assert.equal(classify(title, [], forum), "other", forum);
  }
  assert.equal(classify("Interstellar BDRemux 1080p | FLAC"), "movie");
  assert.equal(classify("Arcane Season 2 WEB-DL 2160p | FLAC"), "series");
  assert.equal(classify("Arcane Season 2 OST [FLAC]", [5000]), "other");
});

test("cartoons", () => {
  assert.equal(classify("Король Лев / The Lion King (Мультфильм) BDRip 1080p"), "cartoon");
  assert.equal(classify("Cartoon Movie", [2000]), "cartoon");
  assert.equal(classify("Мультсериал Симпсоны S01 1080p"), "series");
  assert.equal(classify("Фильм 1080p"), "movie");
});

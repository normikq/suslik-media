"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-search-parse-"));

const test = require("node:test");
const assert = require("node:assert/strict");

const search = require("../search");
const providers = search.providers;

const FIXTURES_DIR = path.join(__dirname, "fixtures", "trackers");
const readFixture = name => fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8");

test("RuTracker: разбор страницы поиска", () => {
  const html = readFixture("rutracker-search.html");
  const rows = providers.rutracker.parse(html);
  assert.equal(rows.length, 3);

  const [r0, r1, r2] = rows;
  assert.ok(r0.title.startsWith("Бьютифул / Biutiful (Алехандро Гонсалес Иньярриту / Alejandro González Iñárritu) [2010, Мексика, Испания, драма, BDRip 1080p]"));
  assert.ok(r0.title.endsWith("Dub + MVO + Original + Sub"));
  assert.equal(r0.size, 10522669875);
  assert.equal(r0.seeders, 48);
  assert.equal(r0.leechers, 3);
  assert.equal(r0.date, 1302220800000);
  assert.deepEqual(r0.lazy, { topic: "3330001" });
  assert.equal(r0.infoHash, "");

  assert.ok(r1.title.includes("BDRemux 1080p"));
  assert.ok(r1.title.includes("AVO (Гаврилов)"));
  assert.equal(r1.size, 34359738368);
  assert.equal(r1.seeders, 12);
  assert.equal(r1.leechers, 0);
  assert.equal(r1.lazy.topic, "3330002");

  assert.ok(r2.title.endsWith("MVO & Sub"));
  assert.equal(r2.size, 4724464025);
  assert.equal(r2.seeders, 0);
  assert.equal(r2.leechers, 1);
  assert.equal(r2.date, 1609459200000);

  for (const row of rows) {
    assert.ok(row.title.includes("2010"));
  }
});

test("RuTracker: разбор страницы темы", () => {
  const html = readFixture("rutracker-topic.html");
  const page = providers.rutracker.parsePage(html);
  assert.equal(page.infoHash, "3f1c2a9b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a");
  assert.ok(page.magnet.startsWith("magnet:?xt=urn:btih:3F1C2A9B8D7E6F5A4B3C2D1E0F9A8B7C6D5E4F3A&tr="));
  assert.match(html, /Видео<\/span>: HEVC, 1920x1040, 23\.976 fps, 6 500 kbps, 10 bit, HDR10/);
  assert.match(html, /Аудио 1<\/span>: [^<]*Дубляж/);
});

test("Kinozal: разбор страницы поиска", () => {
  const html = readFixture("kinozal-search.html");
  const rows = providers.kinozal.parse(html);
  assert.equal(rows.length, 3);

  const [r0, r1, r2] = rows;
  assert.equal(r0.title, "Бьютифул / Biutiful / 2010 / ДБ, ПМ, СТ / BDRip (1080p)");
  assert.equal(r0.size, 10522669875);
  assert.equal(r0.seeders, 27);
  assert.equal(r0.leechers, 2);
  assert.equal(r0.date, Date.UTC(2011, 3, 8));
  assert.deepEqual(r0.lazy, { id: "1830001" });

  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  assert.equal(r1.title, "Бьютифул / Biutiful / 2010 / АП (Гаврилов), СТ / WEB-DL (720p)");
  assert.equal(r1.size, Math.round(4.37 * 1024 ** 3));
  assert.equal(r1.seeders, 5);
  assert.equal(r1.leechers, 0);
  assert.equal(r1.date, todayUtc);

  assert.ok(r2.title.includes("(1-8 серии из 8)"));
  assert.ok(r2.title.includes("2024"));
  assert.equal(r2.size, Math.round(1.46 * 1024 ** 3));
  assert.equal(r2.seeders, 0);
  assert.equal(r2.leechers, 4);
  assert.equal(r2.date, Date.UTC(2024, 2, 12));
});

test("Kinozal: разбор страницы деталей и сборка magnet", () => {
  const html = readFixture("kinozal-details.html");
  const page = providers.kinozal.parsePage(html);
  assert.equal(page.infoHash, "9ab1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3d");
  assert.equal(page.magnet, "");
  assert.ok(search.buildMagnet(page.infoHash, "x").startsWith("magnet:?xt=urn:btih:9ab1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3d"));
});

test("Фикстуры: нет чувствительных кук и ключей", () => {
  for (const file of fs.readdirSync(FIXTURES_DIR)) {
    const content = readFixture(file);
    assert.doesNotMatch(content, /bb_session|cf_clearance|passkey/i);
  }
});

test("Пустой HTML и скрытие parse в перечислимых ключах", () => {
  assert.deepEqual(providers.rutracker.parse(""), []);
  assert.deepEqual(providers.kinozal.parse(""), []);
  assert.equal(Object.keys(providers.rutracker).includes("parse"), false);
});

test("Kinozal: инфо-хеш из get_srv_details.php (action=2)", () => {
  const page = providers.kinozal.parsePage(readFixture("kinozal-srv-details.html"));
  assert.equal(page.infoHash, "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c");
  // подпись в другой кодировке: хеш берётся из первого <li>
  const garbled = providers.kinozal.parsePage("<ul><li>Èíôî õåø: 0F1E2D3C4B5A69788796A5B4C3D2E1F00F1E2D3C</li></ul>");
  assert.equal(garbled.infoHash, "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c");
  assert.equal(providers.kinozal.parsePage("<ul><li>Файл.mkv</li></ul>").infoHash, "");
});

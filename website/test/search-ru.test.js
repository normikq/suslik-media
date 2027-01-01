"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const { search } = require("../search");
const { toHit, filter } = require("../public/searchcore");

test("tracker sections classify bare releases and survive deduplication", async t => {
  const overrides = {
    SEARCH_PROVIDERS: "rutracker,nnmclub",
    RUTRACKER_URL: "https://rutracker.example",
    RUTRACKER_COOKIE: "bb_session=test",
    NNMCLUB_URL: "https://nnmclub.example",
    NNMCLUB_COOKIE: "test_sid=test",
    TMDB_API_KEY: "",
  };
  for (const [key, value] of Object.entries(overrides)) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = value;
  }
  const magnet = "magnet:?xt=urn:btih:" + "a".repeat(40);
  const rows = {
    "rutracker.example": `<tr class="tCenter">
      <td><a class="gen f" href="tracker.php?f=2">TV</a></td>
      <td><a class="tLink" href="viewtopic.php?t=11">Arcane Season 2 WEB-DL</a><a href="${magnet}"></a></td>
      <td class="seedmed">12</td></tr>
      <tr class="tCenter">
      <td><a class="gen f" href="viewforum.php?f=23">RPG</a></td>
      <td><a class="tLink" href="viewtopic.php?t=12">Arcane Quest</a></td>
      <td class="seedmed">11</td></tr>`,
    "nnmclub.example": `<tr>
      <td><a href="tracker.php?f=42"><b>OST</b> (Lossless)</a></td>
      <td><a class="topictitle" href="viewtopic.php?t=21">Arcane Season 2 WEB-DL</a><a href="${magnet}"></a></td>
      <td class="seedmed">2</td></tr>
      <tr><td><a class="topictitle" href="viewtopic.php?t=22">{Adventure/Quest} Arcane Library</a></td>
      <td class="seedmed">4</td></tr>
      <tr><td><a class="topictitle" href="viewtopic.php?t=23">Arcane S02E03 1080p WEB-DL | FLAC</a></td>
      <td class="seedmed">5</td></tr>`,
  };
  t.mock.method(axios, "request", async ({ url }) => {
    const fixture = rows[new URL(url).hostname];
    assert.ok(fixture, url);
    return { status: 200, headers: {}, data: Buffer.from(fixture) };
  });

  const { results } = await search("Arcane");
  assert.deepEqual(results.map(({ forum, kind }) => [forum, kind]), [
    ["OST (Lossless)", "other"],
    ["RPG", "other"],
    ["", "series"],
    ["Adventure/Quest", "other"],
  ]);
  assert.equal(results[0].seeders, 12);
  const hits = results.map(toHit);
  assert.deepEqual(filter(hits, { kind: "video" }).map(h => h.title), ["Arcane S02E03 1080p WEB-DL | FLAC"]);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const http = require("node:http");

const config = require("../src/config");
const { getLibrary, libraryChanged } = require("../src/services/library");
const { fetchAvatarImage } = require("../src/services/posters");

test("library SWR: возвращает кеш сразу при >LIBRARY_CACHE_MS и ждёт свежий после libraryChanged()", async () => {
  const origPost = axios.post;
  const origCacheMs = config.LIBRARY_CACHE_MS;
  const origStaleMs = config.LIBRARY_STALE_MS;
  let calls = 0;

  axios.post = async (url) => {
    if (String(url).includes("/magnet/files")) {
      return { status: 200, data: { status: "success", data: { magnets: [] } } };
    }
    calls++;
    await new Promise(r => setTimeout(r, 60));
    return {
      status: 200,
      data: {
        status: "success",
        data: {
          magnets: [{ id: 100 + calls, filename: `Film ${calls}`, status: "Ready", statusCode: 4, size: 1000 }]
        }
      }
    };
  };

  try {
    config.LIBRARY_CACHE_MS = 80;
    config.LIBRARY_STALE_MS = 60_000;
    libraryChanged();

    // 1. Холодный запрос — ждёт AllDebrid
    const r1 = await getLibrary();
    assert.equal(r1.stale, false);
    assert.equal(calls, 1);

    // 2. Проходит > LIBRARY_CACHE_MS — SWR отдаёт прошлый ответ мгновенно и обновляет в фоне
    await new Promise(r => setTimeout(r, 95));
    const t0 = Date.now();
    const r2 = await getLibrary();
    const elapsed = Date.now() - t0;
    assert.equal(r2.stale, false);
    assert.ok(elapsed < 40, `ожидали мгновенный SWR-ответ, получили ${elapsed} мс`);
    assert.equal(r2.data.magnets[0].id, 101);

    // Ждём завершения фонового обновления (60 мс), укладываясь в свежий LIBRARY_CACHE_MS (80 мс)
    await new Promise(r => setTimeout(r, 75));
    assert.equal(calls, 2);
    const r3 = await getLibrary();
    assert.equal(r3.data.magnets[0].id, 102);

    // 3. После libraryChanged() (добавили/удалили раздачу) — SWR не отдаёт старое, ждёт свежий ответ
    libraryChanged();
    const r4 = await getLibrary();
    assert.equal(calls, 3);
    assert.equal(r4.data.magnets[0].id, 103);
  } finally {
    axios.post = origPost;
    config.LIBRARY_CACHE_MS = origCacheMs;
    config.LIBRARY_STALE_MS = origStaleMs;
    libraryChanged();
  }
});

test("fetchAvatarImage: отклоняет не-Discord URL и пустой userId с 404", async () => {
  await assert.rejects(() => fetchAvatarImage("", "https://cdn.discordapp.com/avatars/1/a.png"), err => err.status === 404);
  await assert.rejects(() => fetchAvatarImage("u_1", "https://evil.example/a.png"), err => err.status === 404);
});

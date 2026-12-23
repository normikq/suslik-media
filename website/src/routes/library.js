"use strict";

const express = require("express");
const config = require("../config");
const { apiLimiter } = require("../middleware/rate-limit");
const { requireLogin } = require("../middleware/auth");
const { getLibrary } = require("../services/library");
const { withRemovable } = require("../services/favorites");

const router = express.Router();

/**
 * Только то, что есть на CDN или в архиве (?hls=1 — сайт; приложения ходят без параметра и видят всю медиатеку):
 * постоянные записи каталога (docs/HLS.md §21), есть их раздача в облаке или уже нет. У записи — только готовые видео
 * (остальные файлы раздачи — субтитры, озвучки — остаются).
 */
function onlyOnCdn(data) {
  if (!config.HLS_ENABLED) return { ...data, total: 0, magnets: [] };
  const magnets = require("../services/card-view").siteList(data.magnets);
  return { ...data, total: magnets.length, magnets };
}

router.get("/api/library", requireLogin, apiLimiter, async (req, res) => {
  try {
    const site = req.query.hls === "1";
    let raw;
    let stale;
    let fallbackData = null;
    try {
      ({ data: raw, stale } = await getLibrary());
    } catch (err) {
      // облако недоступно, а сайту оно и не нужно: каталог хранится у нас
      if (!site || !config.HLS_ENABLED) throw err;
      fallbackData = onlyOnCdn({ ok: true, magnets: [] });
      if (!fallbackData.total) throw err;
      stale = true;
    }
    const data = fallbackData || (site ? onlyOnCdn(raw) : raw);
    if (stale) {
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ...withRemovable(data, req), stale: true });
    }
    res.setHeader("Cache-Control", "private, no-cache"); // revalidate; Express adds an ETag, so unchanged = 304
    res.json(withRemovable(data, req));
  } catch (err) {
    console.error("Не удалось получить медиатеку:", err.message);
    res.status(502).json({
      error: err.userMessage || "Не удалось загрузить медиатеку. Попробуйте обновить её через некоторое время."
    });
  }
});

module.exports = router;
module.exports.onlyOnCdn = onlyOnCdn; // для тестов

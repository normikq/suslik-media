"use strict";

const express = require("express");
const config = require("../config");
const { apiLimiter } = require("../middleware/rate-limit");
const { requireLogin } = require("../middleware/auth");
const { getLibrary } = require("../services/library");
const { withRemovable } = require("../services/favorites");

const router = express.Router();

// На CDN: готово, в архиве или возвращается из архива (docs/HLS.md §17, §20) — всё это сайт показывает
const ON_CDN = new Set(["ready", "cold", "restoring"]);

/**
 * Только то, что есть на CDN (?hls=1 — сайт; приложения ходят без параметра и видят всю медиатеку): раздачи, где
 * хотя бы одно видео есть в HLS, и у них — только такие видео (остальные файлы — субтитры, озвучки — остаются).
 */
function onlyOnCdn(data) {
  if (!config.HLS_ENABLED) return { ...data, total: 0, magnets: [] };
  const hls = require("../services/hls");
  const magnets = [];
  for (const m of data.magnets || []) {
    if (m.statusCode !== 4 || !Array.isArray(m.files)) continue;
    const isVideo = f => hls.videoFiles([f]).length > 0;
    const files = m.files.filter(f => !isVideo(f) || ON_CDN.has(hls.statusFor(m.id, f.path).status));
    if (files.some(isVideo)) magnets.push({ ...m, files });
  }
  return { ...data, total: magnets.length, magnets };
}

router.get("/api/library", requireLogin, apiLimiter, async (req, res) => {
  try {
    const { data: raw, stale } = await getLibrary();
    const data = req.query.hls === "1" ? onlyOnCdn(raw) : raw;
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

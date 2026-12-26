"use strict";

const express = require("express");
const { apiLimiter } = require("../middleware/rate-limit");
const { requireLogin, deviceId } = require("../middleware/auth");
const { favoritesOf, setFavorite } = require("../services/favorites");
const { shelfOf, setFilmsOnShelf } = require("../services/shelf");
const { getLibrary } = require("../services/library");

const router = express.Router();

router.get("/api/favorites", requireLogin, apiLimiter, (req, res) => {
  res.json({ ids: [...(favoritesOf(req) || [])] });
});

router.post("/api/favorites", requireLogin, apiLimiter, (req, res) => {
  const id = String(req.body?.id ?? "").trim();
  if (!/^\d{1,20}$/.test(id)) return res.status(400).json({ error: "Некорректный id раздачи." });
  const dev = deviceId(req, res);
  const on = req.body?.favorite !== false;
  setFavorite(dev, id, on);
  res.json({ ok: true, id, favorite: on });
});

// «Мои фильмы»: удаление из личного списка не удаляет раздачи из общей библиотеки.
router.get("/api/shelf", requireLogin, apiLimiter, async (req, res) => {
  const library = await getLibrary().catch(() => null);
  res.json({ ids: [...(shelfOf(req, library?.data.magnets) || [])] });
});

router.post("/api/shelf", requireLogin, apiLimiter, async (req, res) => {
  const id = String(req.body?.id ?? "").trim();
  if (!/^\d{1,20}$/.test(id)) return res.status(400).json({ error: "Некорректный id раздачи." });
  const additional = req.body?.ids;
  if (additional !== undefined && (!Array.isArray(additional) || additional.length > 1000
    || additional.some(value => !/^\d{1,20}$/.test(String(value))))) {
    return res.status(400).json({ error: "Некорректный список раздач." });
  }
  const library = await getLibrary().catch(() => null);
  if (!library || library.stale) {
    return res.status(502).json({ error: "Не удалось обновить медиатеку. Попробуйте ещё раз." });
  }
  const available = new Set(library.data.magnets.map(m => String(m.id)));
  if (!available.has(id)) {
    return res.status(404).json({ error: "Раздача больше не найдена в медиатеке." });
  }
  const owner = deviceId(req, res);
  const on = (req.body?.mine ?? req.body?.on) !== false;
  const selected = [id, ...(additional || []).map(String).filter(value => available.has(value))];
  const ids = setFilmsOnShelf(owner, selected, on, library.data.magnets);
  res.json({ ok: true, id, ids, mine: on });
});

module.exports = router;

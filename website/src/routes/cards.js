"use strict";

const express = require("express");
const config = require("../config");
const { apiLimiter } = require("../middleware/rate-limit");
const { requireLogin } = require("../middleware/auth");
const { isLibraryAdmin, canRemove } = require("../services/downloads");
const cleanup = require("../services/cleanup");
const { libraryChanged } = require("../services/library");

// Постоянные записи каталога (docs/HLS.md §21). Приложения сюда не ходят: они удаляют раздачу (/api/magnets/:id/delete),
// и запись с готовым видео после этого остаётся. Убрать саму запись с сайта — здесь.

const router = express.Router();

const catalogue = () => require("../services/cards");

function enabled(req, res, next) {
  if (!config.HLS_ENABLED) return res.status(404).json({ error: "Каталог сайта выключен." });
  next();
}

function adminOnly(req, res, next) {
  if (!isLibraryAdmin(req)) return res.status(403).json({ error: "Недостаточно прав администратора." });
  next();
}

// «Удалить» на плитке сайта: раздачи записи — из облака, запись — скрыта (добавили снова — вернётся с прогрессом)
router.post("/api/cards/:id/delete", requireLogin, apiLimiter, enabled, async (req, res) => {
  const id = String(req.params.id);
  if (!/^\d{1,15}$/.test(id)) return res.status(400).json({ error: "Некорректный номер записи." });
  if (!canRemove(id, req, 4)) return res.status(403).json({ error: "Удалять фильмы из библиотеки может только админ." });
  const cards = catalogue();
  const target = cards.removal(id);
  if (!target) return res.status(404).json({ error: "Записи нет в каталоге." });
  const deleted = [];
  try {
    for (const ref of target.refs) {
      await cleanup.deleteMagnet(ref);
      deleted.push(ref);
    }
  } catch (err) {
    if (deleted.length) libraryChanged();
    return res.status(err.status || 502).json({ error: err.message || "Не удалось удалить раздачу." });
  }
  cards.hide(target.id, deleted);
  libraryChanged();
  res.json({ ok: true, id: Number(target.id), message: "Удалено из каталога." });
});

// Слияния обновлённых раздач: посмотреть и отменить (пара больше не склеивается сама)
router.get("/api/cards/merges", requireLogin, apiLimiter, enabled, adminOnly, (req, res) => {
  const cards = catalogue();
  cards.init();
  res.set("Cache-Control", "no-store");
  res.json({ merges: cards.merges() });
});

router.post("/api/cards/unmerge", requireLogin, apiLimiter, enabled, adminOnly, (req, res) => {
  try {
    const card = catalogue().unmerge(req.body?.n);
    res.json({ ok: true, id: Number(card.id) });
  } catch (err) {
    res.status(409).json({ error: err.message });
  }
});

module.exports = router;

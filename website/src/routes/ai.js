"use strict";

const express = require("express");
const { requireAdmin } = require("../middleware/auth");
const ai = require("../services/ai");

const router = express.Router();

// Счётчики общего слоя ИИ (services/ai.js) — для админки заказов
router.get("/api/ai/stats", requireAdmin, (req, res) => {
  res.json(ai.stats());
});

module.exports = router;

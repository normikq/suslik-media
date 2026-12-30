"use strict";

const express = require("express");
const { apiLimiter } = require("../middleware/rate-limit");
const { requireLogin } = require("../middleware/auth");
const { apply, changesSince, lookup, OWNER_RE } = require("../services/sync");

const { requestMeta } = require("../services/stats");

const router = express.Router();

// Синхронизация прогресса и выбранных дорожек (services/sync.js) — только по аккаунту Discord:
// при входе по общему паролю у всех один пользователь "shared"
function owner(req, res) {
  const id = req.user && req.user.id;
  if (OWNER_RE.test(String(id || ""))) return id;
  res.status(403).json({ error: "Синхронизация работает только при входе через Discord." });
  return null;
}

// Что изменилось с since (мс сервера из прошлого ответа; 0 — всё)
router.get("/api/sync", requireLogin, apiLimiter, (req, res) => {
  const id = owner(req, res);
  if (!id) return;
  res.set("Cache-Control", "no-store");
  const out = changesSince(id, req.query.since);
  if (typeof req.query.key === "string" || typeof req.query.cid === "string") {
    const { progress, trackChoice } = lookup(id, req.query);
    out.progress = progress;
    out.trackChoice = trackChoice;
  }
  res.json(out);
});

// Отдать свои изменения и сразу получить чужие: { since, watch: [...], tracks: [...] }
router.post("/api/sync", requireLogin, apiLimiter, (req, res) => {
  const id = owner(req, res);
  if (!id) return;
  if (req.body?.owner != null && req.body.owner !== id)
    return res.status(409).json({ error: "Аккаунт синхронизации изменился." });
  const since = req.body?.since;
  const accepted = apply(id, req.body, Date.now(), requestMeta(req));
  res.set("Cache-Control", "no-store");
  res.json({ ...changesSince(id, since), accepted });
});

module.exports = router;

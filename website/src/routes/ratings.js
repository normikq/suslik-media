"use strict";

const express = require("express");
const { apiLimiter, userMutationLimiter } = require("../middleware/rate-limit");
const { requireLogin } = require("../middleware/auth");
const { setRatingsPrivate } = require("../services/users");
const ratings = require("../services/ratings");
const history = require("../services/history");
const { snapshot } = require("../services/titles");
const { requireDiscord, badRequest, parseTid, page, metadata, find, yearFilter, located } = require("./watch-common");

const router = express.Router();
const write = [requireLogin, requireDiscord, userMutationLimiter];

router.get("/api/ratings/summary", requireLogin, apiLimiter, (req, res) => {
  res.set("Cache-Control", "private, no-cache").json(ratings.summary(req.user.id));
});

router.get("/api/ratings/me", requireLogin, requireDiscord, apiLimiter, async (req, res) => {
  const { sort = "recent", kind = "all", q } = req.query;
  if (!["recent", "score_desc", "score_asc"].includes(sort) || !["all", "movie", "tv"].includes(kind)) return badRequest(res);
  const pagination = page(req.query, 48);
  if (!pagination) return badRequest(res);
  const { limit, offset } = pagination;
  const personal = ratings.all(req.user.id);
  const items = [...personal].map(([tid, rating]) => {
    const watched = history.get(req.user.id, tid);
    return {
      ...metadata(tid), tid, score: rating.s, createdAt: rating.ca, updatedAt: rating.ua,
      serverRating: ratings.serverRating(tid), friendsRating: ratings.serverRating(tid, false, req.user.id),
      lastFileKey: watched?.lastFileKey ?? null,
      s: watched?.s ?? null, e: watched?.e ?? null
    };
  }).filter(item => kind === "all" || item.kind === kind);
  items.sort((a, b) => (sort === "score_desc" ? b.score - a.score : sort === "score_asc" ? a.score - b.score : 0)
    || b.updatedAt - a.updatedAt || a.tid.localeCompare(b.tid));
  const filtered = yearFilter(req, find(items, q), item => item.updatedAt || item.createdAt);
  if (!filtered) return badRequest(res);
  const count = filtered.items.length;
  const average = count ? Math.round(filtered.items.reduce((sum, item) => sum + item.score, 0) * 10 / count) / 10 : null;
  res.set("Cache-Control", "private, no-store").json({
    ...await located(filtered.items, limit, offset), years: filtered.years, count, average
  });
});

router.get("/api/ratings/title/:tid", requireLogin, apiLimiter, parseTid, (req, res) => {
  res.set("Cache-Control", "private, no-cache").json(ratings.detail(req.user.id, req.tid));
});

router.put("/api/ratings/:tid", ...write, parseTid, (req, res) => {
  const { score, title } = req.body || {};
  if (!ratings.validScore(score) || (title != null && (typeof title !== "string" || title.length > 300))) return badRequest(res);
  const tid = history.reconcileCollectionHistory(req.user.id, req.tid);
  snapshot(tid, { name: title });
  ratings.set(req.user.id, tid, score);
  res.json(ratings.detail(req.user.id, tid));
});

router.delete("/api/ratings/:tid", ...write, parseTid, (req, res) => {
  const tid = history.reconcileCollectionHistory(req.user.id, req.tid);
  ratings.remove(req.user.id, tid);
  res.json(ratings.detail(req.user.id, tid));
});

router.post("/api/ratings/:tid/prompt-seen", ...write, parseTid, (req, res) => {
  if (typeof req.body?.dismissed !== "boolean") return badRequest(res);
  const tid = history.reconcileCollectionHistory(req.user.id, req.tid);
  if (!req.body.dismissed) {
    const reason = ratings.get(req.user.id, tid) ? "already_rated" : history.promptBlockReason(req.user.id, tid);
    if (reason) return res.json({ ok: false, reason });
  }
  res.json({ ok: history.markPrompt(req.user.id, tid, req.body.dismissed) });
});

router.post("/api/ratings/privacy", ...write, async (req, res) => {
  const value = req.body?.private;
  if (typeof value !== "boolean") return badRequest(res);
  await setRatingsPrivate(req.user.id, value);
  ratings.changed(null, req.user.id);
  res.json({ ok: true, private: value });
});

module.exports = router;

"use strict";

const express = require("express");
const { apiLimiter, userMutationLimiter } = require("../middleware/rate-limit");
const { requireLogin } = require("../middleware/auth");
const history = require("../services/history");
const ratings = require("../services/ratings");
const { snapshot, TID_RE } = require("../services/titles");
const { requireDiscord, badRequest, parseTid, page, metadata, find, yearFilter, located } = require("./watch-common");

const router = express.Router();
const write = [requireLogin, requireDiscord, userMutationLimiter];

router.get("/api/history", requireLogin, requireDiscord, apiLimiter, async (req, res) => {
  const { filter = "all", q } = req.query;
  if (!["all", "completed", "in_progress"].includes(filter)) return badRequest(res);
  const pagination = page(req.query, 30);
  if (!pagination) return badRequest(res);
  const { limit, offset } = pagination;
  const items = history.all(req.user.id)
    .map(({ episodes, ...item }) => {
      const movie = item.e == null && (item.kind === "movie" || !item.kind);
      const current = item.e == null ? item : episodes?.[`S${item.s ?? 1}E${item.e}`];
      const currentCompleted = Boolean(
        item.manualTitleAt || (movie ? item.completed : current?.completed && !current.rewatching)
      );
      return { ...item, currentCompleted };
    })
    .filter(item => filter === "all" || item.currentCompleted === (filter === "completed"))
    .sort((a, b) => b.lastWatchedAt - a.lastWatchedAt || a.tid.localeCompare(b.tid))
    .map(item => ({
      ...metadata(item.tid), ...item,
      myRating: ratings.get(req.user.id, item.tid)?.s ?? null,
      serverRating: ratings.serverRating(item.tid),
      friendsRating: ratings.serverRating(item.tid, false, req.user.id)
    }));
  const filtered = yearFilter(req, find(items, q), item => item.lastWatchedAt);
  if (!filtered) return badRequest(res);
  res.set("Cache-Control", "private, no-store").json({
    ...await located(filtered.items, limit, offset), years: filtered.years
  });
});

router.post("/api/history/:tid/watched", ...write, parseTid, (req, res) => {
  const { completed, s, e, cid, magnetId, title } = req.body || {};
  const episodePart = value => value == null || Number.isInteger(value) && value >= 0 && value <= 9999;
  if (typeof completed !== "boolean" || !episodePart(s) || !episodePart(e)
    || (cid != null && (typeof cid !== "string" || !TID_RE.test("cid:" + cid)))
    || (magnetId != null && !/^\d{1,20}$/.test(String(magnetId)))
    || (title != null && (typeof title !== "string" || title.length > 300))) return badRequest(res);
  const tid = history.reconcileCollectionHistory(req.user.id, req.tid);
  snapshot(tid, { name: title, kind: e != null ? "tv" : null });
  const { watched, progressReset } = history.markWatchedWithMeta(req.user.id, tid, { completed, s, e, cid, magnetId });
  res.json({ ok: true, watched, progressReset });
});

router.delete("/api/history/:tid", ...write, parseTid, (req, res) => {
  history.remove(req.user.id, req.tid);
  res.json({ ok: true });
});

router.delete("/api/history", ...write, (req, res) => {
  history.remove(req.user.id);
  res.json({ ok: true });
});

module.exports = router;

"use strict";

const express = require("express");
const { apiLimiter } = require("../middleware/rate-limit");
const { requireLogin } = require("../middleware/auth");
const comments = require("../services/comments");

// Комментарии на странице фильма (services/comments.js)
const router = express.Router();

const send = (res, fn) => {
  try {
    res.json(fn());
  } catch (e) {
    if (e instanceof comments.CommentError) return res.status(e.status).json({ error: e.message });
    throw e;
  }
};

router.get("/api/comments/:id", requireLogin, apiLimiter, (req, res) => send(res, () => comments.list(req.params.id, req.user)));
router.post("/api/comments/:id", requireLogin, apiLimiter, (req, res) =>
  send(res, () => comments.add(req.params.id, { text: req.body?.text, spoiler: req.body?.spoiler === true, parent: typeof req.body?.parent === "string" ? req.body.parent.slice(0, 32) : null }, req.user)));
router.delete("/api/comments/:id/:cid", requireLogin, apiLimiter, (req, res) =>
  send(res, () => comments.remove(req.params.id, req.params.cid, req.user)));

module.exports = router;

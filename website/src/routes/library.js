"use strict";

const express = require("express");
const { apiLimiter } = require("../middleware/rate-limit");
const { requireLogin, resolveAuth } = require("../middleware/auth");
const { getLibrary, getLibraryRevision, onLibraryChanged } = require("../services/library");
const { withRemovable } = require("../services/favorites");
const { sseSender } = require("../utils/helpers");

const router = express.Router();

router.get("/api/library", requireLogin, apiLimiter, async (req, res) => {
  try {
    const { data, stale } = await getLibrary();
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

// Поток уведомлений об изменениях медиатеки (новая раздача, завершение загрузки, удаление, правки ИИ):
// клиенты обновляют список автоматически, не уходя на главную страницу и не нажимая «Обновить».
router.get("/api/library/events", requireLogin, (req, res) => {
  if (req.socket && typeof req.socket.setKeepAlive === "function") {
    req.socket.setKeepAlive(true, 10000);
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  res.on("error", () => {});
  const send = sseSender(res);
  send(`data: ${JSON.stringify({ event: "init", rev: getLibraryRevision() })}\n\n`);

  let closed = false;
  const unsubscribe = onLibraryChanged(rev => {
    if (closed) return;
    if (!resolveAuth(req) || req.user.role === "denied") {
      cleanup();
      return res.end();
    }
    send(`data: ${JSON.stringify({ event: "library_changed", rev })}\n\n`);
  });

  const pingTimer = setInterval(() => {
    if (closed) return;
    if (!resolveAuth(req)) {
      cleanup();
      return res.end();
    }
    send(": ping\n\n");
  }, 25000);
  pingTimer.unref?.();

  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    unsubscribe();
  }

  req.on("close", cleanup);
  res.on("close", cleanup);
});

module.exports = router;

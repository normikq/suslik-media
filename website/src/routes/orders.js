"use strict";

// Заказ фильмов (docs/AI-ORDER.md §4, контракт «HTTP API»). Все — requireLogin + apiLimiter; админские — isLibraryAdmin.
// Логика — services/orders.js; здесь только разбор запроса и коды ответа.

const express = require("express");
const { apiLimiter } = require("../middleware/rate-limit");
const { requireLogin, deviceId } = require("../middleware/auth");
const { isLibraryAdmin } = require("../services/downloads");
const orders = require("../services/orders");

const router = express.Router();
const ID = /^o_[0-9a-f]{8}$/;

const body = req => (req.body && typeof req.body === "object" ? req.body : {});

function wrap(fn) {
  return async (req, res) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out);
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof orders.OrderError || (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600 && err.code)) {
        const r = { error: err.message, code: err.code || null };
        if (err.limits) r.limits = err.limits;
        return res.status(err.status).json(r);
      }
      if (err && err.status === 503) return res.status(503).json({ error: err.message || "Сервис недоступен.", code: "unavailable" });
      if (err && err.status === 400) return res.status(400).json({ error: err.message || "Неверный запрос.", code: "bad_request" });
      console.error("[orders]", err && err.message);
      res.status(502).json({ error: "Не удалось выполнить запрос, попробуйте позже.", code: "upstream" });
    }
  };
}

const checkId = (req, res, next) => (ID.test(req.params.id) ? next() : res.status(404).json({ error: "Заказ не найден.", code: "unknown_order" }));
const admin = (req, res, next) => (isLibraryAdmin(req) ? next() : res.status(403).json({ error: "Недостаточно прав администратора.", code: "forbidden" }));
// Вошедшие по общему паролю — один пользователь "shared" на всех: заказы, лимиты и отмена разводятся по устройству
// (подписанная cookie sdev, как у избранного и «Моих фильмов»), иначе каждый видел бы и отменял чужие заказы
function ownDevice(req, res, next) {
  if (req.user && req.user.id === "shared") req.user = { ...req.user, id: `shared:${deviceId(req, res)}` };
  next();
}
const user = [requireLogin, apiLimiter, ownDevice];

router.post("/api/order/lookup", ...user, wrap(req => {
  const b = body(req);
  if (b.tmdb && typeof b.tmdb === "object") {
    return orders.lookup({
      tmdb: { type: String(b.tmdb.type || ""), id: Number(b.tmdb.id) },
      season: Number.isInteger(b.season) ? b.season : null,
      episodes: Array.isArray(b.episodes) ? b.episodes : null,
      audio: Array.isArray(b.audio) ? b.audio.filter(a => typeof a === "string") : [],
      source: typeof b.source === "string" ? b.source : "site"
    }, req.user);
  }
  return orders.lookup({ query: typeof b.query === "string" ? b.query : "", source: typeof b.source === "string" ? b.source : "site" }, req.user);
}));

router.get("/api/order/:id", ...user, checkId, wrap(req => orders.get(req.params.id, req.user)));
router.post("/api/order/:id/submit", ...user, checkId, wrap(req => orders.submit(req.params.id, { candidate: body(req).candidate }, req.user)));
router.post("/api/order/:id/answer", ...user, checkId, wrap(req => orders.answer(req.params.id, { choice: body(req).choice }, req.user)));
router.post("/api/order/:id/cancel", ...user, checkId, wrap(req => orders.cancel(req.params.id, req.user)));
router.post("/api/order/:id/notify", ...user, checkId, wrap(req => orders.notify(req.params.id, { on: body(req).on }, req.user)));

router.get("/api/orders", ...user, wrap(req => orders.list(req.user)));

router.get("/api/orders/admin", ...user, admin, wrap(req => {
  const status = typeof req.query.status === "string" ? req.query.status : "";
  const out = orders.adminList({ status }, req.user);
  try {
    out.ai = require("../services/ai").stats();
  } catch {
    out.ai = null;
  }
  return out;
}));

router.post("/api/orders/:id/seen", ...user, checkId, wrap(req => orders.seen(req.params.id, req.user)));
router.post("/api/orders/:id/approve", ...user, admin, checkId, wrap(req => orders.approve(req.params.id, req.user)));
router.post("/api/orders/:id/reject", ...user, admin, checkId, wrap(req => orders.reject(req.params.id, { reason: body(req).reason }, req.user)));
router.post("/api/orders/:id/choose", ...user, admin, checkId, wrap(req => orders.choose(req.params.id, { candidate: body(req).candidate }, req.user)));

module.exports = router;

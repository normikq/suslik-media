"use strict";

const express = require("express");
const config = require("../config");
const { requireLogin, requireAdmin } = require("../middleware/auth");
const { apiLimiter } = require("../middleware/rate-limit");
const stats = require("../services/stats");
const recap = require("../services/recap");
const { archetype } = require("../services/recap-archetype");
const { userVoiceChannel } = require("../services/discord");
const { recapWindow } = require("../utils/recap-session");

const router = express.Router();
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_IHDR = Buffer.from("IHDR");
const PNG_MAX = 2 * 1024 * 1024;
const shares = new Map();
const pendingShares = new Set();

function validPng(body) {
  if (!Buffer.isBuffer(body) || body.length < 33 || body.length > PNG_MAX
    || !body.subarray(0, 8).equals(PNG_MAGIC) || body.readUInt32BE(8) !== 13
    || !body.subarray(12, 16).equals(PNG_IHDR)) return false;
  const width = body.readUInt32BE(16);
  const height = body.readUInt32BE(20);
  return width >= 1 && height >= 1 && width <= 4096 && height <= 4096;
}

function fail(res, code, error) {
  return res.status(code).json({ error });
}

function discordAccount(req, res, next) {
  res.set("Cache-Control", "no-store");
  if (!stats.isOwner(req.user?.id)) return fail(res, 403, "Рекап доступен при входе через Discord.");
  next();
}

function enabled(req, res, next) {
  if (!stats.enabled) return fail(res, 503, "Сбор статистики отключён.");
  next();
}

function inSeason(req, res, next) {
  const tz = stats.validateTz(req.query.fallbackTz) || stats.validateTz(req.get("X-Suslik-Tz"));
  const { open, maxYear } = recapWindow(Date.now(), tz);
  if (!open) return fail(res, 403, "Итоги года откроются 16 декабря.");
  req.recap = { tz, maxYear };
  next();
}

function validYear(req, res, next) {
  const { year } = req.query;
  if (typeof year !== "string" || !/^[1-9]\d{3}$/.test(year)) return fail(res, 400, "Укажите год в формате YYYY.");
  req.recap.year = Number(year);
  if (req.recap.year > req.recap.maxYear) return fail(res, 404, "Итоги за этот год ещё не готовы.");
  next();
}

function shareState(uid, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const previous = shares.get(uid);
  return { day, count: previous?.day === day ? previous.count : 0, last: previous?.last ?? -Infinity };
}

setInterval(() => {
  const now = Date.now();
  for (const [uid, share] of shares) {
    if (now - share.last >= 86_400_000) shares.delete(uid);
  }
}, 3600_000).unref();

async function destination(req) {
  const token = config.DISCORD_BOT_TOKEN;
  const toVoice = req.query.mode === "voice";
  const channel = toVoice
    ? token && config.DISCORD_GUILD_ID && await userVoiceChannel(req.user.discord_id)
    : config.DISCORD_RECAP_CHANNEL_ID;
  if (token && /^\d{1,25}$/.test(channel)) {
    return { url: `https://discord.com/api/v10/channels/${channel}/messages`, headers: { Authorization: `Bot ${token}` } };
  }
  return !toVoice && config.DISCORD_RECAP_WEBHOOK_URL ? { url: config.DISCORD_RECAP_WEBHOOK_URL } : null;
}

function discordText(value) {
  return value.replace(/[\\`*_~|<>&@]/g, "\\$&");
}

router.get("/api/admin/stats-health", requireAdmin, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(stats.health());
});

router.get("/api/recap/years", requireLogin, discordAccount, apiLimiter, inSeason, enabled, async (req, res) => {
  const { tz, maxYear } = req.recap;
  res.json({ years: await recap.getYears(req.user.id, tz, maxYear) });
});

router.get("/api/recap", requireLogin, discordAccount, apiLimiter, inSeason, validYear, enabled, async (req, res) => {
  const { year, tz } = req.recap;
  const result = await recap.getRecap(req.user.id, year, tz);
  if (!result.eligible) return fail(res, 404, "В этом году ты пока мало смотрел — загляни позже.");
  res.json({ ...result, archetype: await archetype(result) });
});

router.post("/api/recap/opt-out", requireLogin, discordAccount, apiLimiter, async (req, res) => {
  const value = req.body?.enabled;
  if (typeof value !== "boolean") return fail(res, 400, "Укажите enabled как логическое значение.");
  if (!await stats.optOut(req.user.id, value)) return fail(res, 404, "Пользователь не найден.");
  res.json({ enabled: value });
});

router.delete("/api/recap/history", requireLogin, discordAccount, enabled, apiLimiter, async (req, res) => {
  await stats.forgetUser(req.user.id);
  await recap.invalidateUser(req.user.id);
  res.sendStatus(204);
});

router.post("/api/recap/share", requireLogin, discordAccount, apiLimiter, inSeason, validYear, enabled,
  express.raw({ type: "image/png", limit: "2mb", inflate: false }), async (req, res) => {
    const { year, tz } = req.recap;
    if (!req.is("image/png") || !validPng(req.body)) return fail(res, 400, "Нужен PNG до 2 МБ и 4096 × 4096 пикселей.");
    const uid = req.user.id;
    const now = Date.now();
    const { count, last } = shareState(uid, now);
    if (pendingShares.has(uid) || count >= 5 || now - last < 300_000) {
      return fail(res, 429, "Публиковать итоги можно раз в 5 минут и до 5 раз в сутки.");
    }
    pendingShares.add(uid);
    try {
      let target;
      try {
        target = await destination(req);
      } catch {
        stats.counters.stats_share_errors++;
        return fail(res, 502, "Не удалось связаться с Discord.");
      }
      if (!target) return fail(res, 503, "Публикация в Discord недоступна. Скачайте PNG на устройство.");
      const result = await recap.getRecap(uid, year, tz);
      if (!result.eligible) return fail(res, 404, "За этот год пока нет итогов.");
      const { title } = await archetype(result);
      const discordId = uid.slice(2);
      const hours = Math.round(result.totalHours * 10) / 10;
      const body = new FormData();
      body.set("payload_json", JSON.stringify({
        content: `🎬 Итоги ${year} года от <@${discordId}>: **${hours} ч** · **${result.movies}** фильм. · Архетип: «${discordText(title)}»`,
        allowed_mentions: { parse: [], users: [discordId] },
        attachments: [{ id: 0, filename: `recap-${year}.png` }]
      }));
      body.set("files[0]", new Blob([req.body], { type: "image/png" }), `recap-${year}.png`);
      try {
        const response = await fetch(target.url, {
          method: "POST", headers: target.headers, body, signal: AbortSignal.timeout(10_000), redirect: "error"
        });
        if (!response.ok) throw new Error("Discord status " + response.status);
      } catch {
        stats.counters.stats_share_errors++;
        return fail(res, 502, "Discord не принял карточку.");
      }
      const at = Date.now();
      const published = shareState(uid, at);
      shares.set(uid, { day: published.day, count: published.count + 1, last: at });
      stats.onAction(uid, "recap_share", null, at);
      res.json({ ok: true });
    } finally {
      pendingShares.delete(uid);
    }
  }
);

module.exports = router;
module.exports.validPng = validPng;

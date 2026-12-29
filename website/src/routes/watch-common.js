"use strict";

const { TID_RE, resolveTid, titles, kindOf, fallbackTitle } = require("../services/titles");
const { OWNER_RE } = require("../services/history");
const { libraryLocations } = require("../services/watch-titles");
const { validateTz } = require("../services/stats");
const { localParts } = require("../utils/recap-session");

function requireDiscord(req, res, next) {
  if (OWNER_RE.test(req.user.id)) return next();
  return res.status(403).json({ error: "Войдите через Discord, чтобы пользоваться этой функцией." });
}

function badRequest(res) {
  return res.status(400).json({ error: "Некорректные параметры запроса." });
}

function parseTid(req, res, next) {
  if (!TID_RE.test(req.params.tid)) return badRequest(res);
  req.tid = resolveTid(req.params.tid);
  next();
}

function page(query, defaultLimit) {
  const number = (value, fallback) => {
    if (value === undefined) return fallback;
    return typeof value === "string" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
  };
  const limit = number(query.limit, defaultLimit);
  const offset = number(query.offset, 0);
  return limit > 0 && offset !== null ? { limit: Math.min(100, limit), offset } : null;
}

function metadata(tid) {
  const meta = titles.items[tid];
  const title = meta?.updatedAt ? meta.title : fallbackTitle(meta?.title);
  return {
    title: title || tid,
    kind: kindOf(tid),
    year: meta?.year ?? null,
    tmdbRating: meta?.rating ?? null,
    poster: /^[\w.-]+\.(?:jpg|jpeg|png|webp)$/i.test(meta?.posterPath || "") ? "/api/poster/img/w342/" + meta.posterPath : null
  };
}

function find(items, query) {
  const q = typeof query === "string" ? query.trim().slice(0, 160).toLocaleLowerCase("ru") : "";
  return q ? items.filter(item => `${item.title} ${item.year ?? ""} ${titles.items[item.tid]?.origTitle || ""}`.toLocaleLowerCase("ru").includes(q)) : items;
}

function yearFilter(req, items, timestamp) {
  const value = req.query.year;
  if (value !== undefined && (typeof value !== "string" || !/^[1-9]\d{3}$/.test(value))) return null;
  const selected = Number(value) || 0;
  const tz = validateTz(req.get("X-Suslik-Tz")) || "UTC";
  const years = new Set();
  const matches = items.filter(item => {
    const ts = timestamp(item);
    const year = Number.isFinite(ts) && ts > 0 ? localParts(ts, tz).year : 0;
    if (year) years.add(year);
    return !selected || year === selected;
  });
  return { items: matches, years: [...years].sort((a, b) => b - a) };
}

async function located(items, limit, offset) {
  const chunk = items.slice(offset, offset + limit);
  const locate = chunk.length ? await libraryLocations() : null;
  return {
    items: chunk.map(item => ({ ...item, ...locate(item.tid, item.lastFileKey, item.s, item.e) })),
    total: items.length,
    limit,
    offset,
    hasMore: offset + limit < items.length
  };
}

module.exports = { requireDiscord, badRequest, parseTid, page, metadata, find, yearFilter, located };

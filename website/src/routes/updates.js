"use strict";

const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const config = require("../config");
const { apiLimiter, reportLimiter, anonReportLimiter, serviceLimiter } = require("../middleware/rate-limit");
const { requireLogin, isTester, updateTokenOk, secretEquals, resolveAuth } = require("../middleware/auth");
const { readCookie } = require("../utils/helpers");
const {
  UPDATE_KINDS,
  isUpdatePlatform,
  completeUpdates,
  updateSha256,
  versionOf,
  cmpVersion,
  vparts,
  latestUpdate,
  publish,
  scanUpdates,
  pruneOldUpdates,
  clearBetas,
  cleanReleases,
  readChangelog,
  saveChangelog,
  saveCrashReport,
  listCrashReports
} = require("../services/updates");

const router = express.Router();

router.get("/api/app/changelog", apiLimiter, async (req, res) => {
  const platform = String(req.query.platform || "");
  if (!isUpdatePlatform(platform)) return res.status(400).json({ error: "platform: android | desktop" });
  let upto = typeof req.query.upto === "string" && /^\d+(\.\d+){0,3}$/.test(req.query.upto) ? req.query.upto : "";
  if (!upto) {
    try {
      upto = (await latestUpdate(platform))?.version || "";
    } catch {}
  }
  const limit = Math.min(10, Math.max(1, parseInt(req.query.limit, 10) || 3));
  const releases = (await readChangelog(platform))
    .filter(r => !upto || cmpVersion(vparts(r.version), vparts(upto)) <= 0)
    .slice(0, limit);
  res.setHeader("Cache-Control", "no-cache");
  res.json({ releases });
});

router.post("/api/app/changelog", serviceLimiter, async (req, res) => {
  if (!updateTokenOk(req)) {
    return res.status(403).json({ error: "Загрузка выключена или неверный X-Update-Token." });
  }
  const platform = String(req.query.platform || "");
  if (!isUpdatePlatform(platform)) return res.status(400).json({ error: "platform: android | desktop" });
  const list = cleanReleases(req.body);
  if (!list.length) return res.status(400).json({ error: "Ожидается JSON-массив [{ version, title, items: [...] }]" });
  try {
    await saveChangelog(platform, list);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  res.json({ ok: true, versions: list.map(r => r.version) });
});

router.get("/api/app/update", requireLogin, apiLimiter, async (req, res) => {
  const platform = String(req.query.platform || "");
  if (!isUpdatePlatform(platform)) return res.status(400).json({ error: "platform: android | desktop" });
  const stable = await latestUpdate(platform);
  // Тестировщик получает бету, если она новее того, что вышло для всех.
  const beta = isTester(req) ? await latestUpdate(platform, config.BETA_DIR) : null;
  const u = beta && (!stable || cmpVersion(beta.v, stable.v) > 0) ? beta : stable;
  if (!u) return res.json({ available: false });
  const ch = u === beta ? "beta" : "stable";
  const sha256 = await updateSha256(u.full, u.size, u.at);
  res.json({
    available: true,
    channel: ch,
    version: u.version,
    size: u.size,
    sha256,
    signature: u.signature,
    notes: u.notes,
    file: u.name,
    publishedAt: Math.round(u.at),
    url: `/api/app/download/${platform}/${encodeURIComponent(u.name)}${ch === "beta" ? "?ch=beta" : ""}`
  });
});

// Проверка кода тестировщика (поле в «Настройках»).
router.get("/api/app/beta", requireLogin, apiLimiter, (req, res) => res.json({ tester: isTester(req) }));

// Первая установка беты на устройство, где ещё нет поля для кода
router.get("/api/app/beta-download/:platform", requireLogin, serviceLimiter, async (req, res) => {
  if (!secretEquals(String(req.query.code || ""), config.BETA_CODE)) {
    return res.status(403).json({ error: "Неверный код тестировщика." });
  }
  const u = await latestUpdate(String(req.params.platform), config.BETA_DIR);
  if (!u) return res.status(404).json({ error: "В бета-канале сейчас нет версии для этой платформы." });
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Limit-Rate", config.APP_DOWNLOAD_RATE_LIMIT);
  res.download(u.full, u.name, { dotfiles: "deny" });
});

router.get("/api/app/download/:platform/:name", requireLogin, async (req, res) => {
  const beta = req.query.ch === "beta";
  if (beta && !isTester(req)) return res.status(403).json({ error: "Бета-версии доступны только тестировщикам." });
  const u = await latestUpdate(String(req.params.platform), beta ? config.BETA_DIR : config.UPDATES_DIR);
  if (!u || u.name !== req.params.name) {
    return res.status(404).json({ error: "Файл обновления не найден (возможно, уже вышла новее)." });
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Limit-Rate", config.APP_DOWNLOAD_RATE_LIMIT);
  res.download(u.full, u.name, { dotfiles: "deny" }); // поддерживает Range: прерванная загрузка докачивается
});

router.post("/api/app/upload", serviceLimiter, async (req, res) => {
  // express.json / urlencoded уже прочитали тело (в том числе пустой {}): дальше на диск попал бы 0 байт
  if (req.is(["application/json", "application/x-www-form-urlencoded"]) || (req.body && Object.keys(req.body).length)) {
    return res.status(400).json({ error: 'Укажите -H "Content-Type: application/octet-stream"' });
  }
  if (!updateTokenOk(req)) {
    return res.status(403).json({ error: "Загрузка выключена или неверный X-Update-Token." });
  }
  const name = path
    .basename(String(req.get("X-File-Name") || ""))
    .replace(/[^\w .()+-]/g, "_")
    .slice(0, 120);
  if (!name || !versionOf(name) || !Object.values(UPDATE_KINDS).some(re => re.test(name))) {
    return res.status(400).json({
      error: "X-File-Name: имя с версией и расширением .apk / .msi / .exe, например suslik-media-1.3.4.apk"
    });
  }
  const channel = req.get("X-Channel");
  if (channel !== "beta" && channel !== "stable") return res.status(400).json({ error: "X-Channel: beta | stable" });
  const platform = UPDATE_KINDS.desktop.test(name) ? "desktop" : "android";
  const signature = req.get("X-Update-Signature");
  if (platform === "desktop" && !/^[A-Za-z0-9+/]{86}==$/.test(signature || "")) {
    return res.status(400).json({ error: "X-Update-Signature: Ed25519 (base64)" });
  }
  const dir = channel === "beta" ? config.BETA_DIR : config.UPDATES_DIR;
  const tmp = path.join(dir, `.upload-${crypto.randomBytes(6).toString("hex")}`);
  const out = fs.createWriteStream(tmp);
  let size = 0;
  const LIMIT = 500 * 1024 * 1024;
  req.on("data", c => {
    size += c.length;
    if (size > LIMIT) req.destroy(new Error("Слишком большой файл."));
  });
  // На диск потоком — без буфера в памяти. pipeline закрывает файл и при обрыве загрузки: недокачанное не
  // становится релизом (до rename дело не доходит), временный файл удаляется
  try {
    await require("stream/promises").pipeline(req, out);
    if (!size || size > LIMIT) return res.status(400).json({ error: "Пустой или слишком большой файл." });
    const full = path.join(dir, name);
    await publish(async () => {
      if (platform === "desktop") {
        await fs.promises.writeFile(tmp + ".sig", signature);
        await fs.promises.rename(tmp + ".sig", full + ".sig");
      }
      await fs.promises.rename(tmp, full);
      completeUpdates.add(full);
      await pruneOldUpdates(platform, dir);
      if (channel === "stable") await clearBetas(platform);
    });
    res.json({ ok: true, file: name, size, channel });
  } finally {
    await fs.promises.rm(tmp, { force: true });
    await fs.promises.rm(tmp + ".sig", { force: true });
  }
});

router.get("/api/app/status", serviceLimiter, async (req, res) => {
  if (!updateTokenOk(req)) return res.status(403).json({ error: "Нужен X-Update-Token." });
  const list = async dir => {
    try {
      return (await fs.promises.readdir(dir)).filter(n => /\.(apk|msi|exe)$/i.test(n));
    } catch {
      return [];
    }
  };
  const pick = u => (u ? { file: u.name, version: u.version } : null);
  const out = {
    rev: config.SERVER_REV,
    node: process.version,
    betaCodeSet: !!config.BETA_CODE,
    stable: {},
    beta: {}
  };
  for (const p of Object.keys(UPDATE_KINDS)) {
    out.stable[p] = pick(await latestUpdate(p));
    out.beta[p] = pick(await latestUpdate(p, config.BETA_DIR));
  }
  out.files = { stable: await list(config.UPDATES_DIR), beta: await list(config.BETA_DIR) };
  res.json(out);
});

router.post("/api/app/promote", serviceLimiter, async (req, res) => {
  if (!updateTokenOk(req)) return res.status(403).json({ error: "Неверный X-Update-Token." });
  const platform = String(req.query.platform || "");
  if (!isUpdatePlatform(platform)) return res.status(400).json({ error: "platform: android | desktop" });
  await publish(async () => {
    const b = await scanUpdates(platform, config.BETA_DIR);
    if (!b) return res.status(404).json({ error: "В бета-канале нет версии для " + platform });
    // A beta older than the release would be moved and deleted at once as an «old version» while answering ok.
    const st = await scanUpdates(platform, config.UPDATES_DIR);
    if (st && cmpVersion(b.v, st.v) <= 0) {
      return res.status(409).json({ error: `Бета ${b.version} не новее релиза ${st.version}.` });
    }
    const dest = path.join(config.UPDATES_DIR, b.name);
    if (platform === "desktop") {
      if (!b.signature) return res.status(409).json({ error: "Нет подписи обновления." });
      await fs.promises.copyFile(b.full + ".sig", dest + ".sig");
    }
    await fs.promises.rename(b.full, dest);
    completeUpdates.delete(b.full);
    completeUpdates.add(dest);
    await fs.promises.rm(b.full + ".sig", { force: true });
    try {
      await fs.promises.rename(b.full.replace(/\.[^.]+$/, ".txt"), dest.replace(/\.[^.]+$/, ".txt"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    await pruneOldUpdates(platform, config.UPDATES_DIR);
    console.log(`[updates] ${b.name}: бета → всем`);
    res.json({ ok: true, file: b.name, version: b.version });
  });
});

router.post(
  "/api/app/report",
  reportLimiter,
  anonReportLimiter,
  // без входа тело не больше 64 КБ ещё до разбора (раньше читался 1 МБ и только потом обрезался)
  (req, res, next) => express.text({ type: () => true, limit: resolveAuth(req) ? "1mb" : "64kb" })(req, res, next),
  async (req, res) => {
    const platform = String(req.get("X-Platform") || "").replace(/[^a-z]/gi, "").slice(0, 12) || "unknown";
    const version = String(req.get("X-App-Version") || "").replace(/[^\w.-]/g, "").slice(0, 20) || "0";
    const kind = String(req.get("X-Report-Kind") || "report").replace(/[^\w-]/g, "").slice(0, 30) || "report";
    const known = !!resolveAuth(req); // и приложение с X-Device-Token без cookie — не аноним
    let text = typeof req.body === "string" ? req.body : "";
    if (!text.trim()) return res.status(400).json({ error: "Пустой отчёт." });
    if (!known && text.length > 64 * 1024) text = "…" + text.slice(-64 * 1024);
    // Journals can carry signed mirror addresses (valid for 12 hours): the signature is not kept.
    text = text.replace(/([?&](?:sig|code)=)[^&\s"']+/g, "$1…");
    const device = readCookie(req, "sdev");
    const ua = req.get("user-agent");
    try {
      await saveCrashReport({ platform, version, kind, known, device, ua }, text);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
    res.json({ ok: true });
  }
);

router.get("/api/app/reports", serviceLimiter, async (req, res) => {
  if (!updateTokenOk(req)) return res.status(403).json({ error: "Неверный X-Update-Token." });
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
  const tail = Math.min(200_000, Math.max(500, parseInt(req.query.tail, 10) || 6000));
  res.setHeader("Cache-Control", "no-store");
  res.json(await listCrashReports(limit, tail));
});

module.exports = router;

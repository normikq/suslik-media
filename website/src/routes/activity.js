"use strict";

// Discord Activity: совместный просмотр прямо в голосовом канале (docs/DISCORD-ACTIVITY.md).
// Страница (public/activity/) — пульт комнаты: что играет, медиатека, голосование, кнопки «Открыть в приложении».
// Само видео идёт в приложениях (ПК, Android, ТВ): раздачи тяжёлые, iframe Discord их не потянет.

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const config = require("../config");
const { requireLogin, resolveAuth } = require("../middleware/auth");
const { activityAuthLimiter, roomLimiter, roomLookupLimiter, apiLimiter, searchLimiter, speakingLimiter } = require("../middleware/rate-limit");
const { DISCORD_FRAME_ANCESTORS, isActivityPage } = require("../middleware/security");
const { exchangeOAuthCode, fetchMe, revokeOAuthToken, checkGuildMember, inviteMessage, sendChannelMessage, userVoiceChannel } = require("../services/discord");
const { findOrCreateUser } = require("../services/users");
const { issueActivityToken, verifyActivityToken, revokeActivityToken } = require("../services/activity");
const { basePath, sseSender } = require("../utils/helpers");
const { recapSession, recapUser } = require("../utils/recap-session");
const { validateTz } = require("../services/stats");
const rooms = require("../services/rooms");
const pcSearch = require("../services/pc-search");
const { getVoiceDuck, setVoiceDuck } = require("../services/voice-duck");
const { getLibraryRevision, onLibraryChanged } = require("../services/library");

const router = express.Router();

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://cdn.discordapp.com",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  DISCORD_FRAME_ANCESTORS
].join("; ");

// Скрипты и стили с ?v= сервер отдаёт «навсегда» (app.js, immutable), поэтому v — хеш содержимого файла:
// новая выкладка меняет адрес, и Discord не держит старый activity.js. Считается один раз за запуск сервера.
const assetHashes = new Map();
function assetHash(rel) { // rel — от public/: «activity/activity.js», «searchcore.js»
  if (!assetHashes.has(rel)) {
    let v = "0";
    try { v = crypto.createHash("sha256").update(fs.readFileSync(path.join(config.PUBLIC_DIR, rel))).digest("hex").slice(0, 10); } catch { /* нет файла */ }
    assetHashes.set(rel, v);
  }
  return assetHashes.get(rel);
}
function withAssetVersions(html) {
  return html.replace(/((?:src|href)=")((?:\.\.\/)?)((?:activity\/)?[\w.-]+\.(?:js|css))\?v=\w+/g,
    (_, attr, up, rel) => `${attr}${up}${rel}?v=${assetHash(rel)}`);
}

const pages = new Map();
function pageHtml(file) {
  if (!pages.has(file)) {
    let html = "";
    try { html = withAssetVersions(fs.readFileSync(path.join(config.PUBLIC_DIR, file), "utf8")); } catch { /* нет файла */ }
    pages.set(file, html);
  }
  return pages.get(file);
}

function sendPage(res, file, csp) {
  const html = pageHtml(file);
  if (!html) return res.status(404).end();
  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("Cache-Control", "no-cache");
  res.type("html").send(html);
}

// Discord открывает корень сопоставления адресов с frame_id и instance_id («/?activity» — напрямую, для проверки).
// Страница лежит в корне: её относительные адреса (activity/…, api/…) работают и за путём сервера (/media/…)
function activityPage(req, res, next) {
  if (!isActivityPage(req)) return next();
  sendPage(res, "activity/index.html", PAGE_CSP);
}

// Адрес сайта для ссылок наружу (браузер, приложения). Внутри Activity страница видна как <id>.discordsays.com —
// туда приложение не сходит. ACTIVITY_SITE_URL в .env главнее; иначе адрес из запроса, иначе из DISCORD_REDIRECT_URI.
function siteUrl(req) {
  if (config.ACTIVITY_SITE_URL) return config.ACTIVITY_SITE_URL;
  const host = String(req.get("host") || "");
  if (host && !/discordsays\.com$/i.test(host.split(":")[0])) {
    return `${req.protocol}://${host}${basePath(req)}${config.SITE_PREFIX || ""}`;
  }
  try {
    const u = new URL(config.DISCORD_REDIRECT_URI);
    return `${u.origin}${u.pathname.replace(/\/api\/auth\/discord\/callback\/?$/, "")}`.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

// 0. ID приложения Discord для рукопожатия с клиентом (публичный: он и так в ссылке входа)
router.get("/api/activity/config", apiLimiter, (req, res) => {
  res.json({
    ok: true,
    client_id: config.DISCORD_CLIENT_ID || "",
    enabled: config.DISCORD_ENABLED,
    recap_link_id: config.DISCORD_RECAP_LINK_ID,
    room_link_id: config.DISCORD_ROOM_LINK_ID
  });
});

// Одноразовый код OAuth2 Discord — несколько десятков латинских букв и цифр. Мусор отсекаем до запроса к Discord
// и до счётчика входов (activityAuthLimiter стоит после этой проверки)
function isOAuthCode(code) {
  return typeof code === "string" && /^[A-Za-z0-9_-]{10,100}$/.test(code);
}
function requireOAuthCode(req, res, next) {
  if (!config.DISCORD_ENABLED) return res.status(503).json({ error: "Вход через Discord не настроен на сервере." });
  if (!isOAuthCode(typeof req.body?.code === "string" ? req.body.code.trim() : "")) {
    return res.status(400).json({ error: "Discord не прислал код входа." });
  }
  next();
}

// Дополнительные scope для статуса Discord и событий речи.
const DISCORD_RPC_SCOPES = ["rpc.activities.write", "rpc.voice.read"];

// 1. Вход: одноразовый код из commands.authorize Discord SDK → ключ Activity.
// Даже с одним identify клиенту нужен OAuth-токен для AUTHENTICATE перед SHARE_LINK.
// Сервер передаёт токен одобренной Activity и не хранит его.
router.post("/api/auth/discord/activity", requireOAuthCode, activityAuthLimiter, async (req, res) => {
  if (!config.DISCORD_ENABLED) return res.status(503).json({ error: "Вход через Discord не настроен на сервере." });
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
  if (!isOAuthCode(code)) return res.status(400).json({ error: "Discord не прислал код входа." });
  // При сбое или отказе в доступе отзываем OAuth-токен, который ещё не передали странице.
  let outstanding = null;
  try {
    const tokenData = await exchangeOAuthCode(code, null);
    outstanding = tokenData.access_token;
    const me = await fetchMe(outstanding);
    const scopes = String(tokenData.scope || "").split(/\s+/);
    const rpcScopes = DISCORD_RPC_SCOPES.filter(sc => scopes.includes(sc));
    const check = await checkGuildMember(me.id);
    if (!check.allowed) {
      revokeOAuthToken(outstanding);
      outstanding = null;
      const error =
        check.reason === "not_in_guild"
          ? "Нет доступа: ваш аккаунт Discord не состоит на сервере Suslik Media."
          : check.reason === "no_role"
            ? "Нет доступа: у вашего аккаунта нет нужной роли на сервере Discord."
            : "Нет доступа к медиатеке.";
      return res.status(403).json({ error });
    }
    const user = findOrCreateUser(me, check.role);
    const { token, expires_in } = issueActivityToken(user.id);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      token,
      expires_in,
      site_url: siteUrl(req),
      user: { id: user.id, name: user.name, avatar: user.avatar, role: user.role, ...recapUser(user) },
      ...recapSession(validateTz(req.get("X-Suslik-Tz"))),
      discord_token: outstanding,
      discord_scopes: rpcScopes
    });
    outstanding = null;
  } catch (err) {
    if (outstanding) revokeOAuthToken(outstanding);
    console.error("Вход из Discord Activity:", err.response?.status || "", err.message);
    res.status(502).json({ error: "Не удалось войти через Discord. Попробуйте открыть Activity ещё раз." });
  }
});

router.post("/api/auth/discord/activity/logout", (req, res) => {
  const token = (req.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  // The window can close before its last stop event reaches the server.
  const user = verifyActivityToken(token);
  if (user) {
    rooms.clearSpeakingSource(token);
    const roomId = typeof req.body?.room_id === "string" ? req.body.room_id : "";
    if (roomId) rooms.leaveWatcherPolling(roomId, user.id);
  }
  revokeActivityToken(token);
  res.json({ ok: true });
});

// Человек сейчас в этом голосовом канале? Спрашиваем бота (ответ помним VOICE_CHECK_MS). channel_id присылает
// клиент: без проверки любой вошедший мог бы заранее создать комнату чужого канала и стать в ней ведущим.
// Бот не настроен или Discord не ответил — пропускаем (null): Activity и так открыта
// внутри Discord, а сломать вход из-за сбоя Discord хуже.
async function voiceCheck(user, channelId, fresh = false) {
  if (!config.DISCORD_BOT_TOKEN || !config.DISCORD_GUILD_ID || !user || !user.discord_id) return null;
  const known = knownVoiceChannel(String(user.discord_id));
  // При назначении ведущего проверяем канал заново: пользователь мог перейти в другой.
  if (!fresh && known) return known.channel === channelId;
  try {
    const channel = await userVoiceChannel(user.discord_id);
    voiceChecks.set(String(user.discord_id), { channel, at: Date.now() });
    return channel === channelId;
  } catch {
    return null;
  }
}

// Discord может передать channel_id и при запуске карточки из текстового канала.
router.get("/api/activity/voice-context", requireLogin, apiLimiter, async (req, res) => {
  if (!req.activity) return res.status(403).json({ error: "Только из Discord Activity." });
  const channelId = req.query.channel_id;
  const inVoice = typeof channelId === "string" && /^\d{5,25}$/.test(channelId)
    ? await voiceCheck(req.user, channelId)
    : false;
  res.setHeader("Cache-Control", "no-store");
  res.json({ in_voice: inVoice });
});

// 2. Комната голосового канала: первый, кто открыл Activity, — ведущий
router.post("/api/activity/room", requireLogin, roomLimiter, async (req, res) => {
  if (!req.activity) return res.status(403).json({ error: "Только из Discord Activity." });
  const channelId = String(req.body?.channel_id ?? "");
  if (/^\d{5,25}$/.test(channelId) && (await voiceCheck(req.user, channelId, !rooms.hasChannelRoom(channelId))) === false) {
    return res.status(403).json({ error: "Откройте Activity в голосовом канале, где вы сейчас." });
  }
  const room = rooms.getOrCreateChannelRoom(channelId, req.user);
  if (!room) return res.status(400).json({ error: "Activity открыта не в голосовом канале." });
  res.json({
    ok: true,
    room: rooms.getRoomPublicData(room),
    library_rev: getLibraryRevision(),
    me: { id: req.user.id, name: req.user.name, avatar: req.user.avatar }
  });
});

// Карточка приглашает к пульту по коду комнаты. Обычный запуск проверяет голосовой канал.
function limitInvitedRoomLookup(req, res, next) {
  if (req.query.invite === "1") return roomLookupLimiter(req, res, next);
  next();
}

async function activityRoom(req, res, next) {
  if (!req.activity) return res.status(403).json({ error: "Только из Discord Activity." });
  const room = rooms.getRoom(req.params.id);
  if (!room || !room.channel_id) return res.status(404).json({ error: "Комната не найдена." });
  if (req.query.invite !== "1" && (await voiceCheck(req.user, room.channel_id)) === false) {
    return res.status(403).json({ error: "Вы не в голосовом канале этой комнаты." });
  }
  if (rooms.getRoom(room.id) !== room) return res.status(404).json({ error: "Комната не найдена." });
  req.activityRoom = room;
  next();
}

// 3. Поток событий пульта: без входа в плеер комнаты (иначе ПК того же человека не смог бы войти)
router.get("/api/activity/rooms/:id/events", requireLogin, limitInvitedRoomLookup, activityRoom, (req, res) => {
  const room = req.activityRoom;
  // TCP keepalive на соединении с reverse proxy (реальный обрыв внешнего клиента ловит nginx при отправке пинга)
  if (req.socket && typeof req.socket.setKeepAlive === "function") {
    req.socket.setKeepAlive(true, 10000);
  }

  res.setHeader("Content-Type", "text/event-stream");
  // no-transform: модуль compression иначе копит поток для сжатия (браузер всегда шлёт Accept-Encoding)
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  res.on("error", () => {});
  const send = sseSender(res);
  // Сначала «у пульта» (остальным — activity_changed), потом свой поток: себе — снимок init, где ты уже есть
  let closed = false;
  const leave = rooms.addWatcher(room, req.user);
  const removeListener = rooms.addListener(room.id, msg => {
    if (closed) return;
    if (req.user.role === "denied") {
      cleanup();
      return res.end();
    }
    send(`data: ${msg}\n\n`);
  });
  const unsubscribeLibrary = onLibraryChanged(rev => {
    if (closed) return;
    if (!resolveAuth(req) || req.user.role === "denied") {
      cleanup();
      return res.end();
    }
    send(`data: ${JSON.stringify({ event: "library_changed", rev })}\n\n`);
  });
  send(`data: ${JSON.stringify({ event: "init", room: rooms.getRoomPublicData(room), server_time: Date.now(), library_rev: getLibraryRevision() })}\n\n`);
  const pingTimer = setInterval(() => {
    if (closed) return;
    if (!resolveAuth(req)) {
      cleanup();
      return res.end();
    }
    send(": ping\n\n");
  }, 20000);
  pingTimer.unref?.();
  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    unsubscribeLibrary();
    removeListener();
    leave();
  }
  req.on("close", cleanup);
  res.on("close", cleanup);
});

// Тот же поток событий, но опросом: если прокси Discord держит поток пачкой (тогда страница переходит на опрос)
router.get("/api/activity/rooms/:id", requireLogin, limitInvitedRoomLookup, activityRoom, (req, res) => {
  const room = req.activityRoom;
  // Опрос из Activity держит человека «у пульта», как открытый поток (rooms.touchWatcher)
  rooms.touchWatcher(room, req.user, req.query.fg === "1");
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    room: rooms.getRoomPublicData(room),
    server_time: Date.now(),
    library_rev: getLibraryRevision(),
    ...(req.query.invite === "1" && { channel_id: room.channel_id })
  });
});

// 3а. Приглушение фильма, когда говорят в Discord (docs/DISCORD-ACTIVITY.md, «Приглушение»).
// Настройка — на аккаунте: меню в Activity, читают и плееры (init потока комнаты и settings_changed).
router.get("/api/activity/voice-duck", requireLogin, apiLimiter, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true, voice_duck: getVoiceDuck(req.user.id) });
});
router.post("/api/activity/voice-duck", requireLogin, roomLimiter, (req, res) => {
  if (!req.activity) return res.status(403).json({ error: "Только из Discord Activity." });
  const saved = setVoiceDuck(req.user.id, { enabled: req.body?.enabled, level: req.body?.level, min_ms: req.body?.min_ms });
  if (!saved) return res.status(400).json({ error: "Уровень — от 0 до 100 % с шагом 10, задержка — от 0 до 2000 мс с шагом 100." });
  rooms.notifyUserSettings(req.user.id, { voice_duck: saved });
  res.json({ ok: true, voice_duck: saved });
});

// Событие речи от клиента Discord (SPEAKING_START / SPEAKING_STOP): user_id — id Discord того, кто говорит.
// Ключ Activity можно взять и вне Discord, поэтому говорящий проверяется ботом: он сейчас в голосовом канале комнаты
// (ответ помним VOICE_CHECK_MS). Бота нет или Discord не ответил — верим пульту: последствие — только громкость.
// Начало речи засчитывается сразу, а бот спрашивается в фоне: если ждать его ответа, короткая фраза успевала
// закончиться раньше — «замолчал» отбрасывался (записи ещё нет), а «говорит» вставал после него и держал фильм
// приглушённым до следующей фразы. Бот сказал «не в канале» — запись снимается.
const VOICE_CHECK_MS = 10 * 1000;
const voiceChecks = new Map(); // discord id -> { channel, at }
const voiceChecking = new Map(); // discord id -> Promise (один запрос к боту на человека)
function knownVoiceChannel(discordId, now = Date.now()) {
  const c = voiceChecks.get(discordId);
  return c && now - c.at <= VOICE_CHECK_MS ? c : null;
}
function checkSpeakerLater(discordId, roomId, channelId) {
  if (!config.DISCORD_BOT_TOKEN || !config.DISCORD_GUILD_ID || voiceChecking.has(discordId)) return;
  const p = userVoiceChannel(discordId).then(channel => {
    const now = Date.now();
    voiceChecks.set(discordId, { channel, at: now });
    if (voiceChecks.size > 500) for (const [id, v] of voiceChecks) if (now - v.at > VOICE_CHECK_MS) voiceChecks.delete(id);
    if (channel !== channelId) rooms.dropSpeaker(roomId, `u_${discordId}`);
  }, () => { /* Discord не ответил — верим пульту */ }).finally(() => voiceChecking.delete(discordId));
  voiceChecking.set(discordId, p);
}
router.post("/api/activity/rooms/:id/speaking", requireLogin, speakingLimiter, async (req, res) => {
  if (!req.activity) return res.status(403).json({ error: "Только из Discord Activity." });
  const room = rooms.getRoom(req.params.id);
  if (!room || !room.channel_id) return res.status(404).json({ error: "Комната не найдена." });
  const discordId = String(req.body?.user_id ?? "");
  if (!/^\d{5,25}$/.test(discordId)) return res.status(400).json({ error: "Нет участника канала." });
  if ((await voiceCheck(req.user, room.channel_id)) === false) {
    return res.status(403).json({ error: "Вы не в голосовом канале этой комнаты." });
  }
  const speaking = req.body?.speaking === true;
  // Конец фразы не проверяем: он только возвращает громкость
  const known = speaking ? knownVoiceChannel(discordId) : null;
  if (known && known.channel !== room.channel_id) return res.json({ ok: true, changed: false });
  // The token may have been revoked by logout while we waited for Discord.
  if (!verifyActivityToken(req.activityToken)) return res.status(401).json({ error: "Требуется вход." });
  const r = rooms.reportSpeaking(room.id, req.user, `u_${discordId}`, speaking, Date.now(), req.activityToken);
  if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
  if (speaking && !known) checkSpeakerLater(discordId, room.id, room.channel_id);
  res.json({ ok: true, changed: r.changed });
});

// 4. Предложения и голосование
function reply(res, result) {
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ok: true });
}
// Действия пульта — только из Activity и только тот, кто сейчас у пульта этой комнаты (поток событий или опрос).
// Иначе любой вошедший на сайт, зная код, предлагал бы фильмы, голосовал и через «Добавить с RuTracker» заставлял
// чужой ПК комнаты скачивать раздачи с его аккаунта.
function atConsole(req, res) {
  if (!req.activity) { res.status(403).json({ error: "Только из Discord Activity." }); return null; }
  const room = rooms.getRoom(req.params.id);
  if (!room || !room.channel_id) { res.status(404).json({ error: "Комната не найдена." }); return null; }
  if (!room.watchers.has(req.user.id)) { res.status(403).json({ error: "Вы не в этой комнате." }); return null; }
  return room;
}
const consoleAction = act => (req, res) => { if (atConsole(req, res)) reply(res, act(req)); };
router.post("/api/activity/rooms/:id/suggest", requireLogin, roomLimiter, consoleAction(req =>
  rooms.suggestFile(req.params.id, req.user, req.body?.file)));
router.post("/api/activity/rooms/:id/unsuggest", requireLogin, roomLimiter, consoleAction(req =>
  rooms.unsuggestFile(req.params.id, req.user, String(req.body?.key || ""))));
router.post("/api/activity/rooms/:id/poll", requireLogin, roomLimiter, consoleAction(req =>
  rooms.startPoll(req.params.id, req.user)));
router.post("/api/activity/rooms/:id/poll/cancel", requireLogin, roomLimiter, consoleAction(req =>
  rooms.cancelPoll(req.params.id, req.user)));
router.post("/api/activity/rooms/:id/vote", requireLogin, roomLimiter, consoleAction(req =>
  rooms.vote(req.params.id, req.user, String(req.body?.key || ""))));
// «Итог сейчас» и «Рулетка» — только ведущий
router.post("/api/activity/rooms/:id/poll/finish", requireLogin, roomLimiter, consoleAction(req =>
  rooms.finishPollNow(req.params.id, req.user)));
router.post("/api/activity/rooms/:id/roulette", requireLogin, roomLimiter, consoleAction(req =>
  rooms.spinRoulette(req.params.id, req.user, rooms.spinMs(req.body?.seconds))));
router.post("/api/activity/rooms/:id/roulette/cancel", requireLogin, roomLimiter, consoleAction(req =>
  rooms.cancelSpin(req.params.id, req.user)));
// Ведущий: передать комнату тому, кто в ней сейчас; закрыть комнату (код перестаёт работать)
router.post("/api/activity/rooms/:id/host", requireLogin, roomLimiter, consoleAction(req =>
  rooms.transferHost(req.params.id, req.user, String(req.body?.user_id ?? ""))));
router.post("/api/activity/rooms/:id/close", requireLogin, roomLimiter, consoleAction(req =>
  rooms.closeRoom(req.params.id, req.user)));

// «Позвать в чат»: бот пишет в текстовый чат голосового канала код комнаты и ссылку /join/<код>.
// Бот не настроен или не может писать в канал — { fallback: true, link }: страница копирует ссылку сама.
// Одно приглашение на комнату раз в INVITE_GAP_MS, чтобы чат не засыпали.
const INVITE_GAP_MS = 30 * 1000;
const lastInvite = new Map(); // room id -> когда звали
router.post("/api/activity/rooms/:id/invite", requireLogin, roomLimiter, async (req, res) => {
  const room = rooms.getRoom(req.params.id);
  if (!room || !room.channel_id) return res.status(404).json({ error: "Комната не найдена." });
  if (!room.watchers.has(req.user.id)) return res.status(403).json({ error: "Позвать может тот, кто в комнате." });
  const site = siteUrl(req);
  const link = site ? `${site}/join/${room.id}` : "";
  const fallback = reason => res.json({ ok: true, fallback: true, reason, link });
  if (!config.DISCORD_BOT_TOKEN) return fallback("no_bot");
  const now = Date.now();
  const left = (lastInvite.get(room.id) || 0) + INVITE_GAP_MS - now;
  if (left > 0) return res.status(429).json({ error: `Приглашение уже отправлено. Ещё раз — через ${Math.ceil(left / 1000)} с.`, link });
  // channel_id комнаты прислал клиент: бот пишет туда, только если позвавший сейчас сам в этом голосовом канале
  // на сервере проекта — иначе ключом Activity можно было бы слать сообщения бота в любой канал, куда ему можно писать
  if (!config.DISCORD_GUILD_ID || !req.user.discord_id) return fallback("no_access");
  try {
    if (await userVoiceChannel(req.user.discord_id) !== room.channel_id) return fallback("not_in_channel");
  } catch (err) {
    console.warn("Приглашение в чат канала, проверка голосового канала:", err.response?.status || "", err.message);
    return fallback("failed");
  }
  lastInvite.set(room.id, now);
  for (const [id, at] of lastInvite) if (at + INVITE_GAP_MS < now) lastInvite.delete(id);
  try {
    await sendChannelMessage(room.channel_id, inviteMessage({ code: room.id, film: room.file && room.file.name, by: req.user.name, link }));
    res.json({ ok: true, sent: true, link });
  } catch (err) {
    lastInvite.delete(room.id);
    const st = err.response?.status;
    console.warn("Приглашение в чат канала:", st || "", err.response?.data?.message || err.message);
    fallback(st === 403 || st === 404 ? "no_access" : "failed");
  }
});

// 5. Поиск раздач: серверные трекеры Activity берёт обычным /api/search, а RuTracker и Kinozal — у ПК комнаты (services/pc-search.js)
const PC_TRACKERS = {
  rutracker: "RuTracker",
  kinozal: "Kinozal"
};
function pcReasons(tracker) {
  const label = PC_TRACKERS[tracker] || "RuTracker";
  return {
    no_pc: tracker === "kinozal" ? "В комнате нет ПК с версией Suslik Media, поддерживающей поиск Kinozal."
      : `В комнате нет ПК с Suslik Media: ${label} ищет приложение на компьютере, вошедшее в эту комнату.`,
    busy: "ПК уже ищет. Подождите несколько секунд.",
    timeout: "ПК в комнате не ответил.",
    unknown: "ПК начал загрузку, но результат неизвестен. Проверьте раздел «Загрузки» перед повтором.",
    failed: "ПК не смог выполнить запрос."
  };
}
function pcAnswer(res, r, tracker = "rutracker") {
  res.setHeader("Cache-Control", "no-store");
  if (r.ok) return res.json(r);
  const reasons = pcReasons(tracker);
  res.json({ ok: false, reason: r.reason, error: r.error || reasons[r.reason] || reasons.failed });
}
router.get("/api/activity/rooms/:id/pc-search/:requestId", requireLogin, roomLimiter, (req, res) => {
  const room = atConsole(req, res);
  if (!room) return;
  const result = pcSearch.status(room, req.user, req.params.requestId);
  if (!result) return res.status(404).json({ error: "Запрос устарел." });
  pcAnswer(res, result.value, result.tracker);
});
for (const tracker of Object.keys(PC_TRACKERS)) {
  router.post(`/api/activity/rooms/:id/${tracker}/search`, requireLogin, searchLimiter, async (req, res) => {
    const room = atConsole(req, res);
    if (!room) return;
    const query = typeof req.body?.query === "string" ? req.body.query.trim().slice(0, 200) : "";
    if (query.length < 2) return res.status(400).json({ error: "Введите хотя бы два символа." });
    pcAnswer(res, await pcSearch.search(room, req.user, query, tracker, req.body?.deferred === true), tracker);
  });
  // Раздача без magnet: .torrent (или инфо-хеш Kinozal) есть только у того ПК, что её нашёл, — он её и добавляет
  router.post(`/api/activity/rooms/:id/${tracker}/add`, requireLogin, apiLimiter, async (req, res) => {
    const room = atConsole(req, res);
    if (!room) return;
    const target = typeof req.body?.pc === "string" ? req.body.pc.slice(0, 64) : "";
    const topicId = /^\d{1,12}$/.test(String(req.body?.topic_id ?? "")) ? String(req.body.topic_id) : "";
    if (!target || !topicId) return res.status(400).json({ error: "Нет номера раздачи." });
    const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 200) : "";
    pcAnswer(res, await pcSearch.add(room, req.user, { target, topicId, title }, tracker, req.body?.deferred === true), tracker);
  });
}
// Ответ ПК (приложение Qt): только участник этой комнаты со своим client_id
router.post("/api/rooms/:id/rutracker/reply", requireLogin, roomLimiter, (req, res) => {
  const r = pcSearch.reply(String(req.params.id), req.user, req.body);
  if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
  res.json({ ok: true });
});

// 6. Страница «Открыть в приложении»: Activity открывает её в браузере (commands.openExternalLink), а она —
// suslik://room/<код> (ПК и Android). Здесь же код для ТВ и ссылки на скачивание. Входа не нужно: только код.
let joinTemplate = null;
function joinPage() {
  if (joinTemplate === null) {
    try { joinTemplate = withAssetVersions(fs.readFileSync(path.join(config.PUBLIC_DIR, "activity", "join.html"), "utf8")); } catch { joinTemplate = ""; }
  }
  return joinTemplate;
}
router.get("/join/:code", apiLimiter, (req, res) => {
  // /join/842-190/ → без слэша: иначе относительные ../activity/… уходят мимо
  if (req.path.endsWith("/")) {
    const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
    return res.redirect(301, `${basePath(req)}${config.SITE_PREFIX || ""}${req.path.replace(/\/+$/, "")}${query}`);
  }
  const code = String(req.params.code || "").replace(/[^0-9a-z]/gi, "").toLowerCase().slice(0, 24);
  const html = joinPage();
  if (!code || !html) return res.status(404).type("text").send("Нет такой комнаты.");
  const pretty = /^\d{6}$/.test(code) ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.type("html").send(html.replaceAll("{{CODE}}", code).replaceAll("{{PRETTY}}", pretty));
});

module.exports = { router, activityPage, siteUrl };

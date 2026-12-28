"use strict";

const express = require("express");
const { requestMeta } = require("../services/stats");
const { requireLogin, resolveAuth } = require("../middleware/auth");
const { roomLimiter, roomLookupLimiter } = require("../middleware/rate-limit");
const { sseSender } = require("../utils/helpers");
const { getVoiceDuck } = require("../services/voice-duck");
const {
  createRoom,
  getRoom,
  getRoomPublicData,
  addListener,
  joinRoom,
  moveDevice,
  moveAccount,
  registerMemberStream,
  unregisterMemberStream,
  previewMember,
  publicMember,
  leaveRoom,
  handleRoomAction,
  transferHost,
  isDeviceDisplaced
} = require("../services/rooms");

const router = express.Router();

// 1. Создание новой комнаты совместного просмотра
router.post("/api/rooms", requireLogin, roomLimiter, (req, res) => {
  const { file, controls, client_id } = req.body || {};
  // При общем пароле ведущего отличает только устройство: без client_id комнату не создать (все приложения его шлют)
  if (req.user && req.user.id === "shared" && !(typeof client_id === "string" && client_id.trim())) {
    return res.status(400).json({ error: "Не хватает client_id устройства: обновите приложение." });
  }
  // Перемещение аккаунта и устройства: старые комнаты освобождаются (выключился свет, другое устройство)
  moveAccount(req.user, client_id, null);
  moveDevice(client_id, null);

  const room = createRoom(req.user, file, controls, client_id, null, requestMeta(req));
  res.json({ ok: true, room: getRoomPublicData(room) });
});

// 2. Получение информации о комнате
router.get("/api/rooms/:id", requireLogin, roomLookupLimiter, (req, res) => {
  const room = getRoom(req.params.id);
  if (!room) return res.status(404).json({ error: "Комната не найдена." });
  res.json({ ok: true, room: getRoomPublicData(room) });
});

// 3. Вход в комнату
router.post("/api/rooms/:id/join", requireLogin, roomLookupLimiter, roomLimiter, (req, res) => {
  const room = getRoom(req.params.id);
  if (!room) return res.status(404).json({ error: "Комната не найдена." });

  const { client_id } = req.body || {};
  // Вход с нового устройства того же аккаунта (или переподключение): старое зависшее место освобождается,
  // при отключении питания на ПК или смене устройства человек спокойно входит с телефона
  moveAccount(req.user, client_id, room.id);
  moveDevice(client_id, room.id);

  // В список участников попадают с открытием потока событий (/events), здесь только «кто я»
  res.json({ ok: true, room: getRoomPublicData(room), member: previewMember(req.user, client_id) });
});

// 4. Выход из комнаты
router.post("/api/rooms/:id/leave", requireLogin, (req, res) => {
  const { client_id } = req.body || {};
  if (client_id) {
    // При общем пароле место отличает закрытый client_id. Для аккаунта проверяем и владельца.
    const room = getRoom(req.params.id);
    const member = room && room.members.get(String(client_id));
    if (member) {
      if (String(member.id) !== String(req.user.id)) {
        return res.status(403).json({ error: "Нельзя выйти за другого участника." });
      }
      leaveRoom(req.params.id, member.client_id, true);
    }
  } else if (req.user && req.user.id && req.user.id !== "shared") {
    const room = getRoom(req.params.id);
    if (room) {
      for (const m of room.members.values()) {
        if (m && String(m.id) === String(req.user.id)) {
          leaveRoom(req.params.id, m.client_id, true);
        }
      }
    }
  }
  res.json({ ok: true });
});

// 5. Отправка команды управления (play, pause, seek, rate, buffering)
router.post("/api/rooms/:id/action", requireLogin, roomLimiter, (req, res) => {
  // Аккаунт перешёл на другое устройство: это — старое, его команды не принимаются (приложение ставит плеер на паузу)
  if (isDeviceDisplaced(req.user, req.body && req.body.client_id)) {
    return res.status(403).json({ error: "Вы вошли в комнату с другого устройства.", code: "displaced" });
  }
  const result = handleRoomAction(req.params.id, req.user, req.body);
  if (!result.ok) {
    return res.status(400).json({ error: result.error });
  }
  res.json(result);
});

// 5а. Передать ведущего тому, кто сейчас в комнате (user_id или key — отпечаток устройства; client_id — своё устройство)
router.post("/api/rooms/:id/host", requireLogin, roomLimiter, (req, res) => {
  const { user_id, key, client_id } = req.body || {};
  if (isDeviceDisplaced(req.user, client_id)) {
    return res.status(403).json({ error: "Вы вошли в комнату с другого устройства.", code: "displaced" });
  }
  const result = transferHost(req.params.id, req.user, user_id, typeof client_id === "string" ? client_id : null, key);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ok: true });
});

// 6. Поток событий реального времени (Server-Sent Events)
// После close участника уже нет в members. Исключение действует только для
// успешного входа с тем же аккаунтом и устройством в тот же экземпляр комнаты.
const reconnects = new WeakMap();
function reconnectKey(req) {
  const id = req.query.client_id;
  return typeof id === "string" && id.trim() ? JSON.stringify([req.user.id, id.trim().slice(0, 64)]) : null;
}

function limitFirstConnection(req, res, next) {
  const room = getRoom(req.params.id);
  const key = reconnectKey(req);
  if (room && key) {
    const member = room.members.get(req.query.client_id.trim().slice(0, 64));
    if (member?.streams > 0 && String(member.id) === String(req.user.id)) return next();
    if (reconnects.get(room)?.get(key) > Date.now()) return next();
  }
  return roomLookupLimiter(req, res, next);
}

router.get("/api/rooms/:id/events", requireLogin, limitFirstConnection, (req, res) => {
  const room = getRoom(req.params.id);
  if (!room) return res.status(404).json({ error: "Комната не найдена." });

  const clientId = req.query.client_id;

  // TCP keepalive на соединении с reverse proxy (реальный обрыв внешнего клиента ловит nginx при отправке пинга)
  if (req.socket && typeof req.socket.setKeepAlive === "function") {
    req.socket.setKeepAlive(true, 10000);
  }

  const joined = joinRoom(room.id, req.user, clientId);
  if (!joined || !joined.ok || !joined.member) {
    return res.status(joined?.code || 400).json({ error: joined?.error || "Не удалось подключиться к комнате." });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // nginx отдаёт события сразу, а не пачкой
  res.flushHeaders?.();

  const key = reconnectKey(req);
  if (key) {
    const recent = reconnects.get(room) || new Map();
    const remember = () => {
      recent.delete(key);
      recent.set(key, Date.now() + 30000);
      if (recent.size > 256) recent.delete(recent.keys().next().value);
    };
    reconnects.set(room, recent);
    remember();
    res.once("close", remember);
  }
  registerMemberStream(room.id, joined.member.client_id, res);

  // Отправляем текущее состояние сразу при подключении
  // Себе — и свой client_id, остальные видят только отпечаток (key)
  const me = { ...publicMember(joined.member), client_id: joined.member.client_id };
  // my_voice_duck — своя настройка приглушения (в комнате голосового канала Discord приходит voice_changed)
  res.write(`data: ${JSON.stringify({ event: "init", room: getRoomPublicData(room), member: me, my_voice_duck: getVoiceDuck(req.user.id) })}\n\n`);

  // Запись в оборванный поток — не повод падать: ошибку сокета гасим, закрытие разберёт «close»
  res.on("error", () => {});
  const send = sseSender(res);

  const removeListener = addListener(room.id, msg => send(`data: ${msg}\n\n`));

  const pingTimer = setInterval(() => {
    // Вход отозван (бот снял роль, вышли, пароль отключён): поток закрывается, а не слушает комнату дальше.
    // Заодно так раз в 15 минут перепроверяется роль у тех, кто только смотрит.
    if (!resolveAuth(req)) {
      clearInterval(pingTimer);
      return res.end();
    }
    send(": ping\n\n");
  }, 20000);

  // Обрыв соединения (res, а не req: у req «close» бывает и раньше, когда запрос просто дочитан)
  let closed = false;
  const onClose = () => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    removeListener();
    unregisterMemberStream(room.id, joined.member.client_id, res);
    // Только своё место: устройство могло уже перейти в другую комнату и вернуться сюда новым участником (moveDevice)
    if (joined && joined.member && room.members.get(joined.member.client_id) === joined.member) {
      leaveRoom(room.id, joined.member.client_id);
    }
  };
  res.on("close", onClose);
  // Клиент ушёл раньше, чем подписались на «close» (событие уже было): иначе он остался бы в комнате призраком
  if (res.destroyed || (req.socket && req.socket.destroyed)) onClose();
});

module.exports = router;

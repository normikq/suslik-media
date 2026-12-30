"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-speaking-ttl-"));
process.env.DATA_DIR = tmpDir;

const rooms = require("../src/services/rooms");
const { findOrCreateUser } = require("../src/services/users");
const { issueActivityToken } = require("../src/services/activity");
const { createApp } = require("../src/app");

const dan = findOrCreateUser({ id: "200000000000000001", username: "dan", global_name: "Дэн", avatar: null });
const eve = findOrCreateUser({ id: "200000000000000002", username: "eve", global_name: "Ева", avatar: null });

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("обрыв последнего пульта (leave без /logout) сразу сбрасывает говорящих и очищает таймеры", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  const room = rooms.getOrCreateChannelRoom("911111111111111111", dan);
  const events = [];
  const stopListen = rooms.addListener(room.id, msg => {
    const m = JSON.parse(msg);
    if (m.event === "voice_changed") events.push(m.data);
  });

  const leave = rooms.addWatcher(room, dan);
  rooms.reportSpeaking(room.id, dan, eve.id, true, Date.now());
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: true,
    speakers: [eve.id],
    talking: [eve.id]
  });
  assert.equal(events.length, 1);

  // Аварийное закрытие / потеря сети: SSE-поток рвётся, /logout не пришёл
  leave();
  assert.equal(room.watchers.size, 0, "у пульта больше никого нет");
  assert.equal(room.speakers.size, 0, "room.speakers очищен сразу");
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: false,
    speakers: [],
    talking: []
  });
  assert.equal(events.length, 2, "пришло событие voice_changed со сбросом");
  assert.deepEqual(events.at(-1), { active: false, speakers: [], talking: [] });

  // Активные таймеры SPEAK_TTL_MS были очищены и не срабатывают повторно через 90 с
  t.mock.timers.tick(90_000);
  t.mock.timers.tick(10_000);
  assert.equal(events.length, 2, "повторных voice_changed по истечении 90 с нет");
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: false,
    speakers: [],
    talking: []
  });

  stopListen();
});

test("несколько пультов: уход одного не сбрасывает говорящих, уход последнего сбрасывает сразу", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  const room = rooms.getOrCreateChannelRoom("915555555555555555", dan);
  const events = [];
  const stopListen = rooms.addListener(room.id, msg => {
    const m = JSON.parse(msg);
    if (m.event === "voice_changed") events.push(m.data);
  });

  const leaveDan = rooms.addWatcher(room, dan);
  const leaveEve = rooms.addWatcher(room, eve);

  rooms.reportSpeaking(room.id, dan, eve.id, true, Date.now());
  assert.equal(events.length, 1);

  // Уходит первый пульт, но второй ещё на месте — говорящие сохраняются
  leaveDan();
  assert.equal(room.watchers.size, 1);
  assert.equal(room.speakers.size, 1);
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: true,
    speakers: [eve.id],
    talking: [eve.id]
  });
  assert.equal(events.length, 1, "сброс не рассылается, пока остались другие пульты");

  // Уходит второй (последний) пульт — говорящие сбрасываются сразу
  leaveEve();
  assert.equal(room.watchers.size, 0);
  assert.equal(room.speakers.size, 0);
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: false,
    speakers: [],
    talking: []
  });
  assert.equal(events.length, 2);
  assert.deepEqual(events.at(-1), { active: false, speakers: [], talking: [] });

  t.mock.timers.tick(95_000);
  assert.equal(events.length, 2, "очищенные таймеры не срабатывают после ухода последнего пульта");

  stopListen();
});

test("повторный вход (addWatcher) после обрыва последнего пульта: комната чистая и speaking снова работает", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  const room = rooms.getOrCreateChannelRoom("916666666666666666", dan);
  const events = [];
  const stopListen = rooms.addListener(room.id, msg => {
    const m = JSON.parse(msg);
    if (m.event === "voice_changed") events.push(m.data);
  });

  const leave1 = rooms.addWatcher(room, dan);
  rooms.reportSpeaking(room.id, dan, eve.id, true, Date.now());
  leave1();
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: false,
    speakers: [],
    talking: []
  });

  // Повторный вход после обрыва
  const leave2 = rooms.addWatcher(room, dan);
  assert.equal(rooms.getRoomPublicData(room).voice.active, false);
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: false,
    speakers: [],
    talking: []
  });

  // Новые события речи снова корректно работают
  const started = rooms.reportSpeaking(room.id, dan, eve.id, true, Date.now());
  assert.equal(started.ok, true);
  assert.equal(started.changed, true);
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: true,
    speakers: [eve.id],
    talking: [eve.id]
  });

  const stopped = rooms.reportSpeaking(room.id, dan, eve.id, false, Date.now());
  assert.equal(stopped.ok, true);
  assert.equal(stopped.changed, true);
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: true,
    speakers: [eve.id],
    talking: []
  });

  t.mock.timers.tick(1_500);
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: false,
    speakers: [],
    talking: []
  });

  leave2();
  stopListen();
});

test("потеря speaking=false при живом пульте: документированное снятие по истечении SPEAK_TTL_MS (90 с)", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  const room = rooms.getOrCreateChannelRoom("922222222222222222", dan);
  const leave = rooms.addWatcher(room, dan);

  rooms.reportSpeaking(room.id, dan, eve.id, true, Date.now());
  assert.equal(rooms.getRoomPublicData(room).voice.active, true);

  // Сеть потеряла speaking=false при живом пульте: 90 с TTL держит запись на случай троттлинга Chromium (~60 с)
  t.mock.timers.tick(89_000);
  assert.equal(rooms.getRoomPublicData(room).voice.active, true, "до 90 с запись ещё активна");

  t.mock.timers.tick(1_000); // итого 90 с
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: false,
    speakers: [],
    talking: []
  });

  leave();
});

test("штатный выход через /api/auth/discord/activity/logout: talking пустой сразу, speakers уходит через 1.5 с", async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const room = rooms.getOrCreateChannelRoom("933333333333333333", dan);
    const { token } = issueActivityToken(dan.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const leave = rooms.addWatcher(room, dan);

    const sp = await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ user_id: eve.discord_id, speaking: true })
    });
    assert.equal(sp.status, 200);
    assert.deepEqual(rooms.getRoomPublicData(room).voice.talking, [eve.id]);

    const res = await fetch(`${base}/api/auth/discord/activity/logout`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ room_id: room.id, stop_speakers: [eve.discord_id] })
    });
    assert.equal(res.status, 200);
    // Сразу после /logout talking пустой (SSE ещё открыт, speakers уйдёт через SPEAK_LINGER_MS = 1.5 с)
    assert.deepEqual(rooms.getRoomPublicData(room).voice.talking, []);

    await new Promise(r => setTimeout(r, 1700));
    assert.deepEqual(rooms.getRoomPublicData(room).voice, {
      active: false,
      speakers: [],
      talking: []
    });
    leave();
  } finally {
    server.close();
  }
});

test("polling (fg=1): при аварийном закрытии видимого пульта watcher и speakers сбрасываются за 15 с (не 90 с)", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  const room = rooms.getOrCreateChannelRoom("944444444444444444", dan);
  const events = [];
  const stopListen = rooms.addListener(room.id, msg => {
    const m = JSON.parse(msg);
    if (m.event === "voice_changed") events.push(m.data);
  });

  // Видимый клиент на polling (fg=1)
  rooms.touchWatcher(room, dan, true);
  const w = room.watchers.get(dan.id);
  assert.ok(w.seen_until - Date.now() <= 15_000);
  rooms.reportSpeaking(room.id, dan, eve.id, true, Date.now());
  assert.equal(rooms.getRoomPublicData(room).voice.active, true);

  // Через 10 с ещё жив
  t.mock.timers.tick(10_000);
  assert.equal(room.watchers.size, 1);
  assert.equal(rooms.getRoomPublicData(room).voice.active, true);

  // Через 15.1 с без опросов — watcher удалён, говорящий сброшен сразу
  t.mock.timers.tick(5_100);
  assert.equal(room.watchers.size, 0);
  assert.deepEqual(rooms.getRoomPublicData(room).voice, {
    active: false,
    speakers: [],
    talking: []
  });
  assert.deepEqual(events.at(-1), { active: false, speakers: [], talking: [] });

  stopListen();
});

test("polling: /api/auth/discord/activity/logout с room_id сразу снимает polling-пульт и говорящих (даже без stop_speakers)", async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const room = rooms.getOrCreateChannelRoom("955555555555555555", dan);
    const { token } = issueActivityToken(dan.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // Опрос комнаты с ?fg=1 ставит 15-секундную аренду
    const fgRes = await fetch(`${base}/api/activity/rooms/${room.id}?fg=1`, { headers: auth });
    assert.equal(fgRes.status, 200);
    const wFg = room.watchers.get(dan.id);
    assert.ok(wFg && wFg.seen_until - Date.now() <= 15_500);

    // Опрос комнаты без fg (скрытое окно) продлевает до 90 с
    const bgRes = await fetch(`${base}/api/activity/rooms/${room.id}`, { headers: auth });
    assert.equal(bgRes.status, 200);
    assert.ok(wFg.seen_until - Date.now() > 60_000);

    const sp = await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ user_id: eve.discord_id, speaking: true })
    });
    assert.equal(sp.status, 200);
    assert.equal(rooms.getRoomPublicData(room).voice.active, true);

    // Выход через /logout с room_id (даже без stop_speakers) сразу убирает polling-пульт и сбрасывает speakers
    const res = await fetch(`${base}/api/auth/discord/activity/logout`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ room_id: room.id })
    });
    assert.equal(res.status, 200);
    assert.equal(room.watchers.size, 0);
    assert.deepEqual(rooms.getRoomPublicData(room).voice, {
      active: false,
      speakers: [],
      talking: []
    });
  } finally {
    server.close();
  }
});

"use strict";

// Файл комнаты из тела запроса проходит cleanFile: при создании и в change_file (аудит PR #83)
const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-rooms-file-test-"));

const test = require("node:test");
const assert = require("node:assert/strict");
const rooms = require("../src/services/rooms");

const host = { id: "u_host", name: "Ведущий" };
const guest = { id: "u_guest", name: "Гость" };

function listen(roomId) {
  const events = [];
  rooms.addListener(roomId, (payload) => events.push(JSON.parse(payload)));
  return events;
}

function playbackRoom() {
  const file = { key: "42|Episode.mkv", name: "Серия" };
  const room = rooms.createRoom(host, file, "host", "pc_host");
  rooms.joinRoom(room.id, host, "pc_host");
  rooms.joinRoom(room.id, guest, "pc_guest");
  const send = (user, client_id, body) => rooms.handleRoomAction(room.id, user, { ...body, client_id });
  return {
    room, file,
    hostAction: body => send(host, "pc_host", body),
    guestAction: body => send(guest, "pc_guest", body)
  };
}

test("выбор фильма ведущим публикует стартовую позицию в превью и оставляет комнату на паузе", () => {
  const { room, hostAction, guestAction } = playbackRoom();
  const events = listen(room.id);
  hostAction({ type: "buffering", watching: true });
  hostAction({ type: "play", pos: 10 });
  const file = { key: "42|Show.S01E02.mkv", name: "Серия 2" };
  assert.equal(guestAction({ type: "change_file", file, pos: 730.5 }).ok, false);

  const selected = hostAction({ type: "change_file", file, pos: 730.5 });
  assert.equal(selected.ok, true);
  const { data: preview } = events.findLast(event => event.event === "state_changed");
  assert.equal(preview.file.key, file.key);
  assert.equal(preview.state.current_pos, 730.5);
  assert.equal(preview.state.playing, false);
  assert.equal(preview.state.waiting, false);

  const started = hostAction({ type: "play", pos: preview.state.current_pos });
  assert.equal(started.room.state.playing, true);
  assert.equal(started.room.state.pos, 730.5);
  const restarted = hostAction({ type: "change_file", file, pos: 0 });
  assert.equal(restarted.room.state.playing, false);
  assert.equal(restarted.room.state.pos, 0);
});

test("предложения сохраняют выбранную серию и её метаданные в пределах лимита очереди", () => {
  const { room, guestAction } = playbackRoom();
  const events = listen(room.id);
  const suggest = episode => guestAction({
    type: "suggest",
    file: {
      key: `45|Show.S01E${String(episode).padStart(2, "0")}.mkv`, name: `Серия ${episode}`,
      canonical_id: "s:show", poster: "/api/poster/img/show.jpg", year: 2022
    }
  });
  const first = suggest(1);
  assert.equal(first.ok, true);
  const [entry] = events.find(event => event.event === "activity_changed").data.candidates;
  assert.equal(entry.name, "Серия 1");
  assert.equal(entry.key, "45|Show.S01E01.mkv");
  assert.equal(entry.canonical_id, "s:show");
  assert.equal(entry.poster, "/api/poster/img/show.jpg");
  assert.equal(entry.year, 2022);
  for (let episode = 2; episode <= 8; episode++) assert.equal(suggest(episode).ok, true);
  const full = suggest(9);
  assert.equal(full.ok, false);
  assert.match(full.error, /8/);
});

test("передача ведущего сохраняет момент фильма на шкале новой раздачи", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const a = "42|Movie.long.mkv", b = "43|Movie.short.mkv";
  const room = rooms.createRoom(host, {
    key: a, name: "Фильм", variants: [{ key: a, name: "Длинная" }, { key: b, name: "Короткая" }]
  }, "host", "pc_host");
  rooms.joinRoom(room.id, host, "pc_host");
  rooms.joinRoom(room.id, guest, "pc_guest");
  const send = (user, client_id, body) => rooms.handleRoomAction(room.id, user, { ...body, client_id });
  assert.equal(send(host, "pc_host", { type: "variant_change", variant_key: a, duration_ms: 120_000 }).ok, true);
  assert.equal(send(guest, "pc_guest", { type: "variant_change", variant_key: b, duration_ms: 90_000 }).ok, true);
  assert.equal(send(host, "pc_host", { type: "play", pos: 99 }).ok, true);
  const seq = room.state.seq;
  now += 1000;

  assert.equal(rooms.transferHost(room.id, host, guest.id, "pc_host").ok, true);
  rooms.sweepRooms();
  assert.equal(room.state.pos, 70);
  assert.equal(room.state.playing, true);
  assert.equal(room.state.seq, seq + 1);

  require("../src/services/variant-offsets").set(b, a, 25_000);
  assert.equal(rooms.transferHost(room.id, guest, host.id, "pc_guest").ok, true);
  assert.equal(room.state.pos, 95);
  assert.equal(room.state.playing, true);
});

test("до получения длительности новый ведущий может начать за пределами старой раздачи", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const a = "48|Short.mkv", b = "49|Long.mkv";
  const room = rooms.createRoom(host, {
    key: a, name: "Фильм", variants: [{ key: a, name: "Короткая" }, { key: b, name: "Длинная" }]
  }, "host", "pc_host");
  rooms.joinRoom(room.id, host, "pc_host");
  rooms.joinRoom(room.id, guest, "pc_guest");
  const send = (user, client_id, body) => rooms.handleRoomAction(room.id, user, { ...body, client_id });
  assert.equal(send(host, "pc_host", { type: "variant_change", variant_key: a, duration_ms: 90_000 }).ok, true);
  assert.equal(send(guest, "pc_guest", { type: "variant_change", variant_key: b }).ok, true);
  send(host, "pc_host", { type: "pause", pos: 70 });
  assert.equal(rooms.transferHost(room.id, host, guest.id, "pc_host").ok, true);

  const started = send(guest, "pc_guest", { type: "play", pos: 110 });
  assert.equal(started.room.state.current_pos, 110);
  assert.equal(started.room.state.playing, true);
  now += 1_000;
  rooms.sweepRooms();
  assert.equal(rooms.getRoomPublicData(room).state.current_pos, 111);

  const reported = send(guest, "pc_guest", { type: "variant_change", variant_key: b, duration_ms: 120_000 });
  assert.equal(reported.room.state.current_pos, 111);
  assert.equal(reported.room.state.playing, true);
  now += 10_000;
  rooms.sweepRooms();
  assert.equal(room.state.pos, 120);
  assert.equal(room.state.playing, false);
});

test("запоздавшая длительность переносит позицию, оставшуюся на прежней шкале", () => {
  const a = "50|Short.mkv", b = "51|Long.mkv";
  const room = rooms.createRoom(host, {
    key: a, name: "Фильм", variants: [{ key: a, name: "Короткая" }, { key: b, name: "Длинная" }]
  }, "host", "pc_host");
  rooms.joinRoom(room.id, host, "pc_host");
  rooms.joinRoom(room.id, guest, "pc_guest");
  const send = (user, client_id, body) => rooms.handleRoomAction(room.id, user, { ...body, client_id });
  send(host, "pc_host", { type: "variant_change", variant_key: a, duration_ms: 90_000 });
  send(host, "pc_host", { type: "pause", pos: 70 });
  assert.equal(rooms.transferHost(room.id, host, guest.id, "pc_host").ok, true);

  const reported = send(guest, "pc_guest", { type: "variant_change", variant_key: b, duration_ms: 120_000 });
  assert.equal(reported.room.state.current_pos, 100);
  assert.equal(reported.room.state.playing, false);
});

test("после отключения ведущего новый ведущий продолжает с той же сцены", () => {
  const a = "44|Long.mkv", b = "45|Short.mkv";
  const room = rooms.createRoom(host, {
    key: a, name: "Фильм", variants: [{ key: a, name: "Длинная" }, { key: b, name: "Короткая" }]
  }, "host", "pc_host");
  rooms.joinRoom(room.id, host, "pc_host");
  rooms.joinRoom(room.id, guest, "pc_guest");
  const send = (user, client_id, body) => rooms.handleRoomAction(room.id, user, { ...body, client_id });
  send(host, "pc_host", { type: "variant_change", variant_key: a, duration_ms: 120_000 });
  send(guest, "pc_guest", { type: "variant_change", variant_key: b, duration_ms: 90_000 });
  send(host, "pc_host", { type: "pause", pos: 100 });

  rooms.leaveRoom(room.id, "pc_host", true);
  assert.equal(rooms.promoteIfHostGone(room), true);
  assert.equal(room.host_id, guest.id);
  assert.equal(room.state.pos, 70);
  assert.equal(room.state.playing, false);
});

test("передача ведущего без поправки не увеличивает seq дважды при остановке", () => {
  const a = "46|Long.mkv", b = "47|Short.mkv";
  const room = rooms.createRoom(host, {
    key: a, name: "Фильм", variants: [{ key: a, name: "Длинная" }, { key: b, name: "Короткая" }]
  }, "host", "pc_host");
  rooms.joinRoom(room.id, host, "pc_host");
  rooms.joinRoom(room.id, guest, "pc_guest");
  const send = (user, client_id, body) => rooms.handleRoomAction(room.id, user, { ...body, client_id });
  send(host, "pc_host", { type: "variant_change", variant_key: a, duration_ms: 300_000 });
  send(guest, "pc_guest", { type: "variant_change", variant_key: b, duration_ms: 90_000 });
  send(host, "pc_host", { type: "play", pos: 100 });
  const seq = room.state.seq;
  assert.equal(rooms.transferHost(room.id, host, guest.id, "pc_host").ok, true);
  assert.equal(room.state.pos, 90);
  assert.equal(room.state.playing, false);
  assert.equal(room.state.seq, seq + 1);
});

test("таймер комнаты останавливается на длительности ведущего даже на повышенной скорости", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { room, file, hostAction, guestAction } = playbackRoom();
  hostAction({ type: "variant_change", variant_key: file.key, duration_ms: 24_500 });
  guestAction({ type: "variant_change", variant_key: file.key, duration_ms: 60_000 });
  hostAction({ type: "rate", rate: 2 });
  hostAction({ type: "play", pos: 20 });
  const seq = room.state.seq;
  const events = listen(room.id);
  now += 60_000;

  assert.equal(rooms.getRoomPublicData(room).state.current_pos, 24.5);
  rooms.sweepRooms();
  const end = events.at(-1).data.state;
  assert.equal(end.playing, false);
  assert.equal(end.waiting, false);
  assert.equal(end.pos, 24.5);
  assert.equal(end.seq, seq + 1);
  rooms.sweepRooms();
  assert.equal(events.length, 1);

  for (const type of ["seek", "play", "pause"]) {
    const result = hostAction({ type, pos: 90 });
    assert.equal(result.room.state.pos, 24.5);
    assert.equal(result.room.state.current_pos, 24.5);
    assert.equal(result.room.state.playing, false);
  }
  assert.equal(hostAction({ type: "play", pos: 0 }).room.state.playing, true);
});

test("закрытие плеера ведущего останавливает комнату, пока гость ещё смотрит", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { room, hostAction, guestAction, file } = playbackRoom();
  hostAction({ type: "buffering", watching: true });
  guestAction({ type: "buffering", watching: true });
  hostAction({ type: "play", pos: 10 });
  now += 2300;
  const seq = room.state.seq;
  const events = listen(room.id);
  const result = hostAction({ type: "buffering", watching: false });
  assert.equal(room.members.size, 2);
  assert.equal(result.room.file.key, file.key);
  assert.equal(result.room.state.playing, false);
  assert.equal(result.room.state.pos, 12.3);
  assert.equal(result.room.state.seq, seq + 1);
  assert.equal(events.at(-1).data.state.playing, false);
});

test("последний открытый плеер закрыт, хотя участники остаются в комнате", () => {
  const { room, hostAction, guestAction } = playbackRoom();
  hostAction({ type: "buffering", watching: false });
  guestAction({ type: "buffering", watching: true, buffering: true });
  assert.equal(hostAction({ type: "play", pos: 10 }).room.state.waiting, true);
  guestAction({ type: "buffering", watching: false });
  assert.equal(room.members.size, 2);
  assert.equal(room.state.playing, false);
  assert.equal(room.state.waiting, false);
  assert.equal(hostAction({ type: "play", pos: 10 }).room.state.playing, false);
});

test("отключение плеера ведущего тоже рассылает паузу", () => {
  const { room, hostAction, guestAction } = playbackRoom();
  hostAction({ type: "buffering", watching: true });
  guestAction({ type: "buffering", watching: true });
  hostAction({ type: "play", pos: 10 });
  const events = listen(room.id);
  rooms.leaveRoom(room.id, "pc_host", true);
  assert.equal(room.members.size, 1);
  assert.equal(room.state.playing, false);
  assert.equal(events.at(-1).data.state.playing, false);
});

test("старый клиент без watching может продолжать смотреть", () => {
  const { room, hostAction, guestAction } = playbackRoom();
  hostAction({ type: "buffering", buffering: false });
  hostAction({ type: "play", pos: 10 });
  guestAction({ type: "buffering", watching: true });
  guestAction({ type: "buffering", watching: false });
  assert.equal(room.members.get("pc_host").watching, undefined);
  assert.equal(room.state.playing, true);
});

test("change_file: файл очищается, лишние поля не рассылаются", () => {
  const room = rooms.createRoom(host);
  const events = listen(room.id);
  const res = rooms.handleRoomAction(room.id, host, {
    type: "change_file",
    file: { key: "42|Film/Film.2020.mkv", name: "  Фильм  ", ad_id: 7, evil: "x".repeat(10000), nested: { a: 1 } }
  });
  assert.equal(res.ok, true);
  assert.deepEqual(room.file, { key: "42|Film/Film.2020.mkv", name: "Фильм", ad_id: 42 });
  assert.deepEqual(events.map(e => e.event), ["state_changed", "refresh_library"]);
  assert.deepEqual(events[1].data.file, room.file);
  assert.equal(JSON.stringify(events).includes("evil"), false);
});

test("change_file: длинные строки обрезаются", () => {
  const room = rooms.createRoom(host);
  rooms.handleRoomAction(room.id, host, { type: "change_file", file: { key: "5|" + "a".repeat(5000), name: "б".repeat(5000) } });
  assert.equal(room.file.key.length, 1000);
  assert.equal(room.file.name.length, 300);
});

test("change_file: неверный файл отклоняется, фильм комнаты не меняется", () => {
  const room = rooms.createRoom(host);
  rooms.handleRoomAction(room.id, host, { type: "change_file", file: { key: "1|a.mkv", name: "А" } });
  const seq = room.state.seq;
  const events = listen(room.id);
  for (const bad of [{ key: "bad" }, { key: "0|a.mkv" }, { key: "1|" }, { key: 5 }, "1|a.mkv", 42, []]) {
    const res = rooms.handleRoomAction(room.id, host, { type: "change_file", file: bad });
    assert.equal(res.ok, false, JSON.stringify(bad));
  }
  assert.equal(room.file.key, "1|a.mkv");
  assert.equal(room.state.seq, seq);
  assert.equal(events.length, 0);
});

test("change_file: null закрывает фильм без refresh_library; гостю нельзя", () => {
  const room = rooms.createRoom(host, { key: "3|b.mkv", name: "Б" });
  assert.equal(room.file.key, "3|b.mkv");
  assert.equal(rooms.handleRoomAction(room.id, guest, { type: "change_file", file: null }).ok, false);
  const events = listen(room.id);
  assert.equal(rooms.handleRoomAction(room.id, host, { type: "change_file", file: null }).ok, true);
  assert.equal(room.file, null);
  assert.deepEqual(events.map(e => e.event), ["state_changed"]);
});

test("создание комнаты: файл тоже очищается, неверный — без фильма", () => {
  assert.deepEqual(rooms.createRoom(host, { key: "9|c.mkv", name: "В", junk: 1 }).file, { key: "9|c.mkv", name: "В", ad_id: 9 });
  assert.equal(rooms.createRoom(host, { key: "nope" }).file, null);
  assert.equal(rooms.createRoom(host, "9|c.mkv").file, null);
});

test("change_file: canonical_id, edition и variants сохраняются", () => {
  const room = rooms.createRoom(host);
  const variants = [
    { key: "101|dune.2160p.mkv", label: "4K · DV · Atmos", quality: "4K", audio: "TrueHD Atmos", bitrate: 48.2, offset_ms: 0 },
    { key: "102|dune.1080p.mkv", label: "1080p · AC3", quality: "1080p", audio: "AC3 5.1", bitrate: 8.1, offset_ms: 0 }
  ];
  const res = rooms.handleRoomAction(room.id, host, {
    type: "change_file",
    file: {
      key: "101|dune.2160p.mkv",
      name: "Дюна (2021)",
      canonical_id: "m:dune_2021:theatrical",
      edition: "theatrical",
      variants
    }
  });
  assert.equal(res.ok, true);
  assert.equal(room.file.canonical_id, "m:dune_2021:theatrical");
  assert.equal(room.file.edition, "theatrical");
  assert.equal(room.file.variants.length, 2);
  assert.equal(room.file.variants[0].quality, "4K");
  assert.equal(room.file.variants[1].bitrate, 8.1);
});

test("variant_change: мусорный ключ отклоняется, а при смене фильма ключи качества у всех сбрасываются", () => {
  const room = rooms.createRoom(host);
  rooms.joinRoom(room.id, host, "pc_host");
  rooms.joinRoom(room.id, guest, "pc_guest");
  rooms.handleRoomAction(room.id, host, { type: "change_file", client_id: "pc_host", file: { key: "101|a.mkv", name: "A" } });
  assert.equal(rooms.handleRoomAction(room.id, guest, { type: "variant_change", client_id: "pc_guest", variant_key: "мусор" }).ok, false);
  assert.equal(rooms.handleRoomAction(room.id, guest, { type: "variant_change", client_id: "pc_guest", variant_key: "102|a.1080.mkv" }).ok, true);
  assert.equal(room.members.get("pc_guest").variant_key, "102|a.1080.mkv");
  rooms.handleRoomAction(room.id, host, { type: "change_file", client_id: "pc_host", file: { key: "201|b.mkv", name: "B" } });
  assert.equal(room.members.get("pc_guest").variant_key, null);
});

test("variant_change: ключ и серия файла комнаты не меняются (старый клиент ищет только key)", () => {
  const room = rooms.createRoom(host);
  rooms.joinRoom(room.id, guest, "pc_guest2");
  const file = { key: "101|S01E02.2160p.mkv", name: "Серия", canonical_id: "s:x_s1:default",
    variants: [{ key: "101|S01E02.2160p.mkv", label: "4K" }, { key: "102|S01E02.1080p.mkv", label: "1080p" }] };
  rooms.handleRoomAction(room.id, host, { type: "change_file", file });
  const before = JSON.stringify(room.file);
  const res = rooms.handleRoomAction(room.id, guest, { type: "variant_change", client_id: "pc_guest2", variant_key: "102|S01E02.1080p.mkv" });
  assert.equal(res.ok, true);
  assert.equal(JSON.stringify(room.file), before);
  assert.equal(res.room.file.key, "101|S01E02.2160p.mkv");
});

test("current title and poll candidates show only participating public viewers and update on rating changes", async () => {
  const { findOrCreateUser, setRatingsPrivate } = require("../src/services/users");
  const ratings = require("../src/services/ratings");
  const history = require("../src/services/history");
  const { linkAlias } = require("../src/services/titles");
  const visible = findOrCreateUser({ id: 7401, username: "Visible" });
  const hidden = findOrCreateUser({ id: 7402, username: "Hidden" });
  const outside = findOrCreateUser({ id: 7403, username: "Outside" });
  const room = rooms.getOrCreateChannelRoom("74000", visible);
  assert.equal(rooms.joinRoom(room.id, visible, "pc_visible").ok, true);
  const leaveWatcher = rooms.addWatcher(room, hidden);
  const file = { key: "741|Film.mkv", name: "Фильм" };
  assert.equal(rooms.handleRoomAction(room.id, visible, { type: "change_file", file }, "pc_visible").ok, true);
  assert.equal(rooms.suggestFile(room.id, hidden, { key: "742|Other.mkv", name: "Другой" }).ok, true);
  linkAlias("magnet:741", "tmdb:movie:741");
  history.markWatched(visible.id, "tmdb:movie:741", { completed: true });
  history.markWatched(hidden.id, "tmdb:movie:741", { completed: true });
  ratings.set(hidden.id, "tmdb:movie:741", 5);
  ratings.set(outside.id, "tmdb:movie:741", 3);
  ratings.set(visible.id, "magnet:742", 7);
  const output = listen(room.id);
  ratings.set(visible.id, "tmdb:movie:741", 9);
  const live = output.at(-1);
  assert.equal(live.event, "watch_activity");
  assert.equal(live.data.current.viewers.length, 2);
  assert.equal(live.data.candidates[0].viewers[0].score, 7);
  await setRatingsPrivate(hidden.id, true);
  ratings.changed(null, hidden.id);
  const after = output.at(-1).data;
  assert.deepEqual(after.current.viewers, [{ id: visible.id, name: "Visible", watched: true, score: 9 }]);
  assert.deepEqual(rooms.getRoomPublicData(room).watch_activity, after);
  assert.equal(ratings.serverRating("tmdb:movie:741").count, 3);
  leaveWatcher();
});

test("a room shows watched status for the selected episode and still shows the series rating", () => {
  const { findOrCreateUser } = require("../src/services/users");
  const ratings = require("../src/services/ratings");
  const history = require("../src/services/history");
  const { linkAlias } = require("../src/services/titles");
  const user = findOrCreateUser({ id: 7430, username: "Viewer" });
  const tid = "tmdb:tv:743";
  linkAlias("magnet:743", tid);
  const room = rooms.createRoom(user, { key: "743|Series.S01E02.mkv", name: "Сериал" });
  rooms.joinRoom(room.id, user, "pc_episode");
  history.markWatched(user.id, tid, { completed: true, s: 1, e: 1 });
  ratings.set(user.id, tid, 8);
  assert.deepEqual(rooms.getRoomPublicData(room).watch_activity.current.viewers,
    [{ id: user.id, name: "Viewer", watched: false, score: 8 }]);
  const events = listen(room.id);
  history.markWatched(user.id, tid, { completed: true, s: 1, e: 2 });
  assert.equal(events.at(-1).data.current.viewers[0].watched, true);
});

test("room members can suggest a film without changing playback, and the author or host can remove it", () => {
  const room = rooms.createRoom(host);
  rooms.joinRoom(room.id, host, "pc_host");
  rooms.joinRoom(room.id, guest, "pc_guest");
  const file = { key: "42|Film.mkv", name: "Film" };
  const suggest = { type: "suggest", client_id: "pc_guest", file };
  assert.equal(rooms.handleRoomAction(room.id, host, suggest).ok, false);
  assert.equal(rooms.handleRoomAction(room.id, guest, { ...suggest, client_id: "missing" }).ok, false);
  assert.equal(rooms.handleRoomAction(room.id, guest, suggest).ok, true);
  const next = rooms.handleRoomAction(room.id, guest, suggest).room;
  assert.equal(next.watch_activity.candidates.length, 1);
  assert.equal(next.watch_activity.candidates[0].by_name, guest.name);
  assert.equal(room.file, null);
  const remove = { type: "remove_suggestion", key: file.key };
  const other = { id: "u_other", name: guest.name };
  rooms.joinRoom(room.id, other, "pc_other");
  assert.equal(rooms.handleRoomAction(room.id, other, { ...remove, client_id: "pc_other" }).ok, false);
  assert.equal(rooms.handleRoomAction(room.id, guest, { ...remove, client_id: "pc_guest" }).ok, true);
  assert.equal(rooms.handleRoomAction(room.id, guest, suggest).ok, true);
  assert.equal(rooms.handleRoomAction(room.id, host, { ...remove, client_id: "pc_host" }).ok, true);
  assert.equal(room.candidates.length, 0);
  assert.equal(rooms.handleRoomAction(room.id, guest, suggest).ok, true);
  assert.equal(rooms.handleRoomAction(room.id, host, { type: "change_file", client_id: "pc_host", file }).ok, true);
  assert.equal(room.candidates.length, 0);
  assert.equal(rooms.handleRoomAction(room.id, guest, suggest).error, "Этот фильм уже выбран.");
});

test("suggestions keep distinct files from the same magnet with a shared title ID", () => {
  const room = rooms.getOrCreateChannelRoom("123456799", host);
  const first = { key: "759|Film.1080p.mkv", name: "Film", canonical_id: "m:film_2020:default" };
  const second = { ...first, key: "759|Film.2160p.mkv" };
  for (const file of [first, second, first]) {
    assert.equal(rooms.suggestFile(room.id, host, file).ok, true);
  }
  assert.deepEqual(room.candidates.map(c => c.key), [first.key, second.key]);
});

test("desktop suggestions deduplicate by canonical ID and publish poster and year to Activity", () => {
  const pcUser = { id: "u_suggest_metadata", name: "Участник с ПК" };
  const room = rooms.getOrCreateChannelRoom("123456791", pcUser);
  const client_id = "pc_suggest_metadata";
  assert.equal(rooms.joinRoom(room.id, pcUser, client_id).ok, true);
  const events = listen(room.id);
  const file = {
    key: "42|Film.1080p.mkv",
    name: "Film",
    canonical_id: "m:film_2020:default",
    poster: "/api/poster/img/w500/film.jpg",
    year: 2020
  };
  const suggest = file => rooms.handleRoomAction(room.id, pcUser, { type: "suggest", client_id, file });
  assert.equal(rooms.suggestFile(room.id, guest, {
    key: "41|Film.mkv", name: file.name, canonical_id: file.canonical_id
  }).ok, true);
  assert.equal(suggest(file).ok, true);
  assert.equal(suggest({ ...file, key: "43|Film.2160p.mkv" }).ok, true);
  assert.equal(room.candidates.length, 1);
  const [candidate] = room.candidates;
  assert.equal(candidate.key, "41|Film.mkv");
  assert.equal(candidate.by, guest.id);
  assert.equal(candidate.canonical_id, file.canonical_id);
  assert.equal(candidate.poster, file.poster);
  assert.equal(candidate.year, file.year);
  assert.deepEqual(events.filter(e => e.event === "activity_changed").at(-1).data.candidates, [candidate]);

  assert.equal(suggest({ ...file, canonical_id: "tmdb:movie:123" }).ok, true);
  assert.equal(room.candidates.length, 2);
  assert.equal(room.candidates[1].poster, file.poster);
  assert.equal(room.candidates[1].year, file.year);
});

test("desktop playback updates the Activity queue and compares cleaned keys", () => {
  const room = rooms.getOrCreateChannelRoom("123456789", host);
  rooms.joinRoom(room.id, host, "pc_channel_host");
  const file = { key: "42|" + "a".repeat(1000), name: "Film" };
  const author = { id: "u_author", name: "Автор" };
  assert.equal(rooms.suggestFile(room.id, author, file).ok, true);
  rooms.joinRoom(room.id, author, "pc_channel_author");
  assert.equal(rooms.handleRoomAction(room.id, author, {
    type: "remove_suggestion", client_id: "pc_channel_author", key: room.candidates[0].key
  }).ok, true);
  assert.equal(rooms.suggestFile(room.id, author, file).ok, true);
  const events = listen(room.id);
  const result = rooms.handleRoomAction(room.id, host, { type: "change_file", client_id: "pc_channel_host", file });
  assert.equal(result.ok, true);
  assert.equal(result.room.file.key, file.key.slice(0, 1000));
  assert.deepEqual(result.room.candidates, []);
  assert.deepEqual(events.find(e => e.event === "activity_changed").data.candidates, []);
  assert.deepEqual(events.find(e => e.event === "watch_activity").data.candidates, []);
  const suggest = { type: "suggest", client_id: "pc_channel_author", file };
  assert.equal(rooms.handleRoomAction(room.id, author, suggest).error, "Этот фильм уже выбран.");
  assert.equal(rooms.suggestFile(room.id, author, file).error, "Этот фильм уже выбран.");
});

test("desktop playback preserves candidates during an Activity vote or spin and removes the current film on cancel", () => {
  const room = rooms.getOrCreateChannelRoom("123456790", host);
  rooms.joinRoom(room.id, host, "pc_channel_host");
  const film = { key: "42|Film.mkv", name: "Film" };
  const another = { key: "43|Another.mkv", name: "Another" };
  const change = file => rooms.handleRoomAction(room.id, host, { type: "change_file", client_id: "pc_channel_host", file });
  for (const [start, cancel] of [[rooms.startPoll, rooms.cancelPoll], [rooms.spinRoulette, rooms.cancelSpin]]) {
    assert.equal(change(null).ok, true);
    assert.equal(rooms.suggestFile(room.id, host, film).ok, true);
    assert.equal(rooms.suggestFile(room.id, host, another).ok, true);
    assert.equal(start(room.id, host).ok, true);
    assert.equal(change(film).ok, true);
    assert.equal(room.candidates.length, 2);
    assert.equal(cancel(room.id, host).ok, true);
    assert.deepEqual(room.candidates.map(c => c.key), [another.key]);
  }
});

test("participants using a shared password can only remove their own proposals", () => {
  const shared = { id: "shared", name: "Участник" };
  const room = rooms.createRoom(shared, null, "all", "shared_host");
  for (const client of ["shared_author", "shared_other"]) rooms.joinRoom(room.id, shared, client);
  const file = { key: "42|Film.mkv", name: "Film" };
  assert.equal(rooms.handleRoomAction(room.id, shared, { type: "suggest", client_id: "shared_author", file }).ok, true);
  const remove = { type: "remove_suggestion", key: file.key };
  assert.equal(rooms.handleRoomAction(room.id, shared, { ...remove, client_id: "shared_other" }).ok, false);
  assert.equal(rooms.handleRoomAction(room.id, shared, { ...remove, client_id: "shared_author" }).ok, true);
});

test("a whole-series mark applies to the playing and suggested episodes until cleared", () => {
  const { findOrCreateUser } = require("../src/services/users");
  const history = require("../src/services/history");
  const { linkAlias } = require("../src/services/titles");
  const user = findOrCreateUser({ id: 7480, username: "Viewer" });
  const tid = "tmdb:tv:748";
  linkAlias("magnet:748", tid);
  const room = rooms.getOrCreateChannelRoom("74800", user);
  rooms.joinRoom(room.id, user, "pc_episode");
  rooms.handleRoomAction(room.id, user, { type: "change_file", file: { key: "748|Show.S02E02.mkv", name: "Сериал" } }, "pc_episode");
  assert.equal(rooms.suggestFile(room.id, user, { key: "748|Show.S01E02.mkv", name: "Сериал" }).ok, true);
  history.markWatched(user.id, tid, { completed: true });
  const activity = rooms.getRoomPublicData(room).watch_activity;
  assert.equal(activity.current.viewers[0].watched, true);
  assert.equal(activity.candidates[0].viewers[0].watched, true);
  history.markWatched(user.id, tid, { completed: false });
  assert.deepEqual(rooms.getRoomPublicData(room).watch_activity.current.viewers, []);
});

test("launching another release removes all matching candidates and rejects re-suggesting the current film", () => {
  const matchHost = { id: "u_match_host", name: "Ведущий" };
  const matchGuest = { id: "u_match_guest", name: "Гость" };
  const room = rooms.getOrCreateChannelRoom("123456801", matchHost);
  assert.equal(rooms.joinRoom(room.id, matchHost, "pc_match_host").ok, true);
  assert.equal(rooms.joinRoom(room.id, matchGuest, "pc_match_guest").ok, true);
  const cid = "m:film_all_matches_2020:default";
  const first = { key: "801|Film.1080p.mkv", name: "Film", canonical_id: cid };
  const second = { key: "801|Film.2160p.mkv", name: "Film", canonical_id: cid };
  const other = { key: "802|Other.mkv", name: "Other", canonical_id: "m:other_2021:default" };
  const launched = { key: "803|Film.Remux.mkv", name: "Film", canonical_id: cid };

  assert.equal(rooms.suggestFile(room.id, matchGuest, first).ok, true);
  assert.equal(rooms.suggestFile(room.id, matchGuest, second).ok, true);
  assert.equal(rooms.suggestFile(room.id, matchGuest, other).ok, true);
  assert.deepEqual(room.candidates.map(c => c.key), [first.key, second.key, other.key]);

  const events = listen(room.id);
  const changed = rooms.handleRoomAction(room.id, matchHost, {
    type: "change_file", client_id: "pc_match_host", file: launched
  });
  assert.equal(changed.ok, true);
  assert.deepEqual(room.candidates.map(c => c.key), [other.key]);
  assert.deepEqual(events.find(e => e.event === "activity_changed").data.candidates.map(c => c.key), [other.key]);
  assert.deepEqual(events.find(e => e.event === "watch_activity").data.candidates.map(c => c.key), [other.key]);

  assert.equal(rooms.suggestFile(room.id, matchGuest, first).error, "Этот фильм уже выбран.");
  assert.equal(rooms.handleRoomAction(room.id, matchGuest, {
    type: "suggest", client_id: "pc_match_guest", file: second
  }).error, "Этот фильм уже выбран.");
  // Different release with same series canonical_id and different episode stays allowed.
  const ep1 = { key: "810|Show.S01E01.mkv", name: "Show S01E01", canonical_id: "s:match_show:default" };
  const ep1Alt = { key: "811|Show.S01E01.WEB.mkv", name: "Show S01E01", canonical_id: "s:match_show:default" };
  const ep2 = { key: "811|Show.S01E02.WEB.mkv", name: "Show S01E02", canonical_id: "s:match_show:default" };
  assert.equal(rooms.handleRoomAction(room.id, matchHost, {
    type: "change_file", client_id: "pc_match_host", file: ep1
  }).ok, true);
  assert.equal(rooms.suggestFile(room.id, matchGuest, ep1Alt).error, "Этот фильм уже выбран.");
  assert.equal(rooms.suggestFile(room.id, matchGuest, ep2).ok, true);
  assert.equal(rooms.suggestFile(room.id, matchGuest, ep1).error, "Этот фильм уже выбран.");
});

test("cancelling poll/spin or finishing poll without winner removes matching releases of current film", () => {
  const cancelHost = { id: "u_cancel_host", name: "Ведущий" };
  const room = rooms.getOrCreateChannelRoom("123456802", cancelHost);
  assert.equal(rooms.joinRoom(room.id, cancelHost, "pc_cancel_host").ok, true);
  const cid = "m:cancel_film_2022:default";
  const a1 = { key: "820|Film.1080p.mkv", name: "Film", canonical_id: cid };
  const a2 = { key: "820|Film.2160p.mkv", name: "Film", canonical_id: cid };
  const launched = { key: "821|Film.Remux.mkv", name: "Film", canonical_id: cid };
  const keep = { key: "822|Keep.mkv", name: "Keep", canonical_id: "m:keep_2022:default" };
  const change = file => rooms.handleRoomAction(room.id, cancelHost, {
    type: "change_file", client_id: "pc_cancel_host", file
  });

  for (const [start, finish] of [
    [rooms.startPoll, () => rooms.cancelPoll(room.id, cancelHost)],
    [rooms.startPoll, () => rooms.finishPoll(room)],
    [rooms.spinRoulette, () => rooms.cancelSpin(room.id, cancelHost)]
  ]) {
    assert.equal(change(null).ok, true);
    assert.equal(rooms.suggestFile(room.id, cancelHost, a1).ok, true);
    assert.equal(rooms.suggestFile(room.id, cancelHost, a2).ok, true);
    assert.equal(rooms.suggestFile(room.id, cancelHost, keep).ok, true);
    assert.equal(start(room.id, cancelHost).ok, true);
    assert.equal(change(launched).ok, true);
    assert.equal(room.candidates.length, 3);
    const events = listen(room.id);
    finish();
    assert.deepEqual(room.candidates.map(c => c.key), [keep.key]);
    assert.ok(events.some(e => e.event === "activity_changed"));
    assert.ok(events.some(e => e.event === "watch_activity"));
  }
});

test("collection part matches standalone release in both directions by reliable film ID only", () => {
  const { treeCache } = require("../src/services/alldebrid");
  const { linkAlias, rawTid } = require("../src/services/titles");
  const colHost = { id: "u_col_host", name: "Ведущий" };
  const colId = 830;
  const part1 = "Dune (2021).mkv";
  const part2 = "Dune Part Two (2024).mkv";
  const partUnresolved = "Dune Messiah (2027).mkv";
  treeCache.set(colId, [
    { path: part1, size: 2_000_000_000 },
    { path: part2, size: 2_000_000_000 },
    { path: partUnresolved, size: 2_000_000_000 }
  ]);
  const tid1 = "tmdb:movie:83001";
  const tid2 = "tmdb:movie:83002";
  linkAlias(rawTid("Dune (2021)", true), tid1);
  linkAlias(rawTid("Dune Part Two (2024)", true), tid2);
  linkAlias("cid:m:dune_2021_standalone:default", tid1);

  const room = rooms.getOrCreateChannelRoom("123456803", colHost);
  assert.equal(rooms.joinRoom(room.id, colHost, "pc_col_host").ok, true);
  const colFile1 = { key: `${colId}|${part1}`, name: "Dune" };
  const colFile2 = { key: `${colId}|${part2}`, name: "Dune Part Two" };
  const colUnres = { key: `${colId}|${partUnresolved}`, name: "Same Title" };
  const single1 = { key: "831|Dune.2021.Remux.mkv", name: "Dune", canonical_id: "m:dune_2021_standalone:default" };
  const singleSameTitleNoId = { key: "832|Same.Title.mkv", name: "Same Title" };
  const singleWholeColCid = { key: "833|Other.mkv", name: "Same Title", canonical_id: "m:dune_collection:default" };
  const change = file => rooms.handleRoomAction(room.id, colHost, {
    type: "change_file", client_id: "pc_col_host", file
  });

  // Direction 1: collection part in queue, standalone launched.
  assert.equal(rooms.suggestFile(room.id, colHost, colFile1).ok, true);
  assert.equal(rooms.suggestFile(room.id, colHost, colFile2).ok, true);
  assert.equal(rooms.suggestFile(room.id, colHost, colUnres).ok, true);
  const waBefore = rooms.getRoomPublicData(room).watch_activity;
  assert.equal(waBefore.candidates[0].tid, tid1);
  assert.equal(waBefore.candidates[1].tid, tid2);
  assert.equal(waBefore.candidates[2].tid, undefined);
  assert.equal(change(single1).ok, true);
  assert.deepEqual(room.candidates.map(c => c.key), [colFile2.key, colUnres.key]);
  assert.equal(rooms.suggestFile(room.id, colHost, colFile1).error, "Этот фильм уже выбран.");
  assert.equal(rooms.suggestFile(room.id, colHost, singleSameTitleNoId).ok, true);
  assert.equal(rooms.suggestFile(room.id, colHost, singleWholeColCid).ok, true);

  // Direction 2: standalone in queue, collection part launched.
  assert.equal(change(null).ok, true);
  room.candidates = [];
  assert.equal(rooms.suggestFile(room.id, colHost, single1).ok, true);
  assert.equal(rooms.suggestFile(room.id, colHost, colFile2).ok, true);
  assert.equal(change(colFile1).ok, true);
  assert.deepEqual(room.candidates.map(c => c.key), [colFile2.key]);
  assert.equal(rooms.suggestFile(room.id, colHost, single1).error, "Этот фильм уже выбран.");
  treeCache.delete(colId);
});

test("series episode matching keeps other episodes when switching releases", () => {
  const epHost = { id: "u_ep_host", name: "Ведущий" };
  const room = rooms.getOrCreateChannelRoom("123456804", epHost);
  assert.equal(rooms.joinRoom(room.id, epHost, "pc_ep_host").ok, true);
  const cid = "s:ep_match_show:default";
  const ep1a = { key: "840|Show.S01E01.mkv", name: "Show S01E01", canonical_id: cid };
  const ep1b = { key: "841|Show.S01E01.4K.mkv", name: "Show S01E01", canonical_id: cid };
  const ep2 = { key: "840|Show.S01E02.mkv", name: "Show S01E02", canonical_id: cid };
  assert.equal(rooms.suggestFile(room.id, epHost, ep1a).ok, true);
  assert.equal(rooms.suggestFile(room.id, epHost, ep2).ok, true);
  assert.equal(rooms.handleRoomAction(room.id, epHost, {
    type: "change_file", client_id: "pc_ep_host", file: ep1b
  }).ok, true);
  assert.deepEqual(room.candidates.map(c => c.key), [ep2.key]);
  assert.equal(rooms.suggestFile(room.id, epHost, ep1a).error, "Этот фильм уже выбран.");
});

test("убирание фильма из комнаты сбрасывает воспроизведение, буферизацию и длительность, но сохраняет очередь", () => {
  const clearHost = { id: "u_clear_host", name: "Ведущий" };
  const clearGuest = { id: "u_clear_guest", name: "Гость" };
  const room = rooms.getOrCreateChannelRoom("123456805", clearHost);
  assert.equal(rooms.joinRoom(room.id, clearHost, "pc_clear_host").ok, true);
  assert.equal(rooms.joinRoom(room.id, clearGuest, "pc_clear_guest").ok, true);
  rooms.addWatcher(room, clearHost);
  rooms.addWatcher(room, clearGuest);

  const current = { key: "850|Current.mkv", name: "Текущий", canonical_id: "m:current_2020:default" };
  const queued = { key: "851|Queued.mkv", name: "В очереди", canonical_id: "m:queued_2021:default" };
  const hostSend = body => rooms.handleRoomAction(room.id, clearHost, { ...body, client_id: "pc_clear_host" });
  const guestSend = body => rooms.handleRoomAction(room.id, clearGuest, { ...body, client_id: "pc_clear_guest" });

  assert.equal(hostSend({ type: "change_file", file: current }).ok, true);
  assert.equal(rooms.suggestFile(room.id, clearGuest, queued).ok, true);
  assert.equal(hostSend({ type: "buffering", watching: true }).ok, true);
  assert.equal(hostSend({ type: "variant_change", variant_key: current.key, duration_ms: 5_400_000 }).ok, true);
  assert.equal(guestSend({ type: "buffering", watching: true, buffering: true }).ok, true);
  assert.equal(hostSend({ type: "play", pos: 120 }).ok, true);
  assert.equal(room.state.playing, true);
  assert.equal(room.state.waiting, true);

  const seqBefore = room.state.seq;
  const events = listen(room.id);

  // Гость из Discord Activity (без client_id) не может убрать фильм
  assert.equal(rooms.handleRoomAction(room.id, clearGuest, { type: "change_file", file: null }).ok, false);
  assert.equal(room.file.key, current.key);
  assert.equal(events.length, 0);

  // Ведущий из Discord Activity (без client_id) убирает фильм
  const res = rooms.handleRoomAction(room.id, clearHost, { type: "change_file", file: null });
  assert.equal(res.ok, true);
  assert.equal(room.file, null);
  assert.equal(room.timeline, null);
  assert.equal(res.room.file, null);
  assert.equal(res.room.state.playing, false);
  assert.equal(res.room.state.waiting, false);
  assert.equal(res.room.state.pos, 0);
  assert.equal(res.room.state.current_pos, 0);
  assert.equal(res.room.state.seq, seqBefore + 1);
  assert.equal(res.room.host_duration_ms, null);
  assert.equal(res.room.watch_activity.current, null);
  assert.deepEqual(room.candidates.map(c => c.key), [queued.key]);
  assert.equal(room.members.get("pc_clear_host").variant_key, null);
  assert.equal(room.members.get("pc_clear_host").duration_ms, null);
  assert.equal(room.members.get("pc_clear_guest").buffering, false);
  assert.deepEqual(events.map(e => e.event), ["state_changed"]);

  // Убранный фильм снова можно предложить в очередь
  assert.equal(rooms.suggestFile(room.id, clearGuest, current).ok, true);
  assert.deepEqual(room.candidates.map(c => c.key), [queued.key, current.key]);

  // Поздний отчёт о закрытии плеера после удаления фильма не ломает состояние комнаты
  assert.equal(hostSend({ type: "buffering", watching: false, buffering: false }).ok, true);
  assert.equal(guestSend({ type: "buffering", watching: false, buffering: false }).ok, true);
  assert.equal(room.file, null);
  assert.equal(room.state.playing, false);
  assert.equal(room.state.waiting, false);
});

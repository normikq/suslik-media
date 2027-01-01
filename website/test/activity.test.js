"use strict";

// Discord Activity: комната голосового канала, голосование, ключ Activity, заголовки iframe (docs/DISCORD-ACTIVITY.md)
const os = require("os");
const fs = require("fs");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-activity-test-"));
process.env.DISCORD_CLIENT_ID = "123456";
process.env.DISCORD_CLIENT_SECRET = "test-secret";
process.env.DISCORD_RECAP_LINK_ID = "";
process.env.DISCORD_ROOM_LINK_ID = " ";

const test = require("node:test");
const assert = require("node:assert/strict");

const { findOrCreateUser } = require("../src/services/users");
const rooms = require("../src/services/rooms");
const { issueActivityToken, verifyActivityToken, revokeActivityToken } = require("../src/services/activity");
const vm = require("vm");
const {
  parseCustomId, catalogKeys, catalogTiles, libraryRoomSig,
  usableDownloadName, downloadStateOf, downloadsSummary, buildDownloadRow, fetchCollectionPart, scheduleCollectionPartRetry, isFreshPosterEntry, resolveCollectionFallback
} = require("../public/activity/activity");
const searchcore = require("../public/searchcore");
const model = require("../public/activity/model");

function release(id, baseTitle, name, kind = "movie", flags = {}) {
  return {
    baseTitle,
    searchText: name.toLowerCase(),
    playable: { kind },
    m: { id, name, ready: true, favorite: false, size: 1, ...flags }
  };
}

test("Activity keeps collection film details when a fallback query finds the poster", async () => {
  const part = { queries: ["Dune (1984)", "Дюна (1984)"], magnetId: null };
  const responses = [
    { tid: "tmdb:movie:841", type: "movie", title: "Dune", title_ru: "Дюна", original: "Dune", year: "1984", runtime: 137, poster: null },
    { tid: "tmdb:movie:841", title: "Дюна (1984)", title_ru: "", original: null, poster: "/api/poster/img/w500/dune.jpg" }
  ];
  const requests = [];
  const result = await fetchCollectionPart(part, async request => {
    requests.push(request);
    return responses[requests.length - 1];
  });

  assert.deepEqual(requests, part.queries.map(q => "api/poster?part=1&v=3&q=" + encodeURIComponent(q)));
  assert.deepEqual(result, {
    tid: "tmdb:movie:841", type: "movie", title: "Дюна (1984)", title_ru: "Дюна", original: "Dune",
    year: "1984", runtime: 137, poster: "/api/poster/img/w500/dune.jpg"
  });
});

test("Activity does not merge metadata from different or unidentified fallback films", async () => {
  const part = { queries: ["Harbor Light (2004)", "Свет гавани (2004)"], magnetId: null };
  for (const [firstId, fallbackId] of [["tmdb:movie:11", "tmdb:movie:22"], [undefined, undefined]]) {
    const first = { tid: firstId, title: "Harbor Light", year: "2004", runtime: 137, poster: null };
    const fallback = { tid: fallbackId, title: "Harbor Light", year: "2004", poster: "/api/poster/img/w500/lighthouse.jpg" };
    const responses = [first, fallback];
    assert.deepEqual(await fetchCollectionPart(part, async () => responses.shift()), fallback);
  }
});

test("Activity tries the scoped file when accepted collection queries have no poster", async () => {
  const file = "04. Marvel Cinematic Universe - Тор Thor (2011).mkv";
  const part = { queries: ["Thor (2011)", "Тор (2011)"], magnetId: null, fileQuery: { query: file, magnetId: 42 } };
  const requests = [];
  const found = { title: "Тор", poster: "/api/poster/img/w500/thor.jpg" };
  const result = await fetchCollectionPart(part, async request => {
    requests.push(request);
    return request.endsWith("&magnetId=42") ? found : { title: null, poster: null };
  });
  assert.equal(result, found);
  assert.deepEqual(requests, [
    "api/poster?part=1&v=3&q=Thor%20(2011)",
    "api/poster?part=1&v=3&q=" + encodeURIComponent("Тор (2011)"),
    "api/poster?part=1&v=3&q=" + encodeURIComponent(file) + "&magnetId=42"
  ]);
});

test("Activity: монтажи фильма считаются одной карточкой, одноимённый ремейк и сериал отдельно", () => {
  const releases = [
    release(1, "Dune", "Dune.2021.Theatrical"),
    release(2, "Dune", "Dune.2022.Extended", "movie", {
      aiTitle: { status: "accepted", base: "Dune", year: 2021, edition: "extended" }
    }),
    release(3, "Dune", "Dune.1984"),
    release(4, "Dune S01", "Dune.S01", "series"),
    release(5, "Dune S02", "Dune.S02", "series"),
    release(6, "Dune S02", "Dune.S02.Uncut", "series")
  ];
  assert.deepEqual(catalogTiles(releases, null, () => true, () => 0).map(it => it.m.id), [1, 3, 4, 6]);
  // Группы вариантов для комнаты продолжают различать монтажи.
  assert.deepEqual(model.groupVersions(releases.slice(0, 3)).shown.map(it => it.m.id), [1, 2, 3]);
});

test("Activity: ключи каталога учитывают год и монтаж из метаданных", () => {
  const poster = "/shared.jpg";
  const regular = release(1, "DC Show", "DC.Show.S01", "series", {
    aiTitle: { status: "accepted", base: "DC Show", edition: "default" }
  });
  assert.deepEqual(catalogKeys(regular, poster), ["s|poster|/shared.jpg", "s|dc show"]);

  const remastered = release(2, "DC Show", "DC.Show.S02", "series", {
    aiTitle: { status: "accepted", base: "DC Show", edition: "extended" },
    meta: { edition: "remastered" }
  });
  assert.deepEqual(catalogKeys(remastered, poster), ["s|poster|/shared.jpg|remastered", "s|dc show|remastered"]);
  remastered.m.meta.edition = "default";
  assert.deepEqual(catalogKeys(remastered, poster), catalogKeys(regular, poster));

  const film = release(3, "Dune", "Dune.2022.Extended", "movie", {
    aiTitle: { status: "accepted", base: "Dune", year: 2020, edition: "extended" },
    meta: { year: 2021, edition: "extended" }
  });
  assert.deepEqual(catalogKeys(film, poster), ["m|poster|/shared.jpg", "m|dune|2021"]);
  assert.deepEqual(catalogTiles([film, release(4, "Dune", "Dune.2021")], null, () => true, () => 0)
    .map(it => it.m.id), [3]);
});

test("Activity: метка сборника действует только для раздачи с несколькими видео", () => {
  const films = ["Dune.1984.mkv", "Dune.2021.mkv"].map(path => ({ path, size: 2_000_000_000 }));
  for (const [count, kind] of ["none", "movie", "series"].entries()) {
    const magnet = {
      name: "Dune Collection", files: films.slice(0, count),
      meta: { source: "tmdb", kind: "collection" }
    };
    const playable = model.buildPlayable(magnet);
    assert.equal(playable.kind, kind);
    assert.equal(model.isCollection(playable, magnet), count === 2);
  }
});

test("Activity: поиск, категория и личная медиатека отбирают раздачи до подсчёта карточек", () => {
  const releases = [
    release(1, "千と千尋", "Spirited Away (2001) 1080p"),
    release(2, "千と千尋", "Spirited Away (2001) 2160p", "movie", { mine: true }),
    release(3, "猫の恩返し", "The Cat Returns (2001)"),
    release(4, "Extras", "Extras", "none")
  ];
  const tiles = (accept, posterOf = null) =>
    catalogTiles(releases, posterOf, accept, () => 0).map(it => it.m.id);
  assert.deepEqual(tiles(() => true), [1, 3, 4]);
  assert.deepEqual(tiles(it => it.m.mine), [2]);
  assert.deepEqual(tiles(it => model.matchesLibrarySearch(it, it.baseTitle, "2160p")), [2]);
  assert.deepEqual(tiles(it => it.playable.kind === "none"), [4]);
  // После загрузки постеров ключ TMDB связывает и раздачи с разными названиями.
  releases[1].m.favorite = true;
  assert.deepEqual(tiles(() => true, it => it.playable.kind === "movie" ? "/shared.jpg" : null), [2, 4]);
});

const alice = findOrCreateUser({ id: "1001", username: "alice", global_name: "Алиса", avatar: null }, "allow");
const bob = findOrCreateUser({ id: "1002", username: "bob", global_name: "Боб", avatar: null }, "allow");
const carol = findOrCreateUser({ id: "1003", username: "carol", global_name: "Кэрол", avatar: null }, "allow");

test("Discord custom_id: год, код комнаты и строгая проверка формата", () => {
  assert.deepEqual(parseCustomId("recap:2026"), { type: "recap", year: 2026 });
  assert.deepEqual(parseCustomId("room:ABC123"), { type: "room", roomId: "ABC123" });
  const longestCode = "A_0-".repeat(8);
  assert.deepEqual(parseCustomId("room:" + longestCode), { type: "room", roomId: longestCode });
  for (const value of [
    "", null, undefined, 2026, "recap:", "recap:26", "recap:20260", "recap:2026\n",
    " room:ABC123", "room:A1", "room:ABC/123", "room:ABC123\n", "room:" + longestCode + "A", "other:ABC123"
  ]) {
    assert.equal(parseCustomId(value), null, JSON.stringify(value));
  }
});

test("GET /api/activity/config публикует настроенные link_id и null для пустых", async t => {
  const config = require("../src/config");
  const { createApp } = require("../src/app");
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/activity/config`;
  const getConfig = async () => {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    return response.json();
  };
  const settings = { ok: true, client_id: "123456", enabled: true };
  assert.deepEqual(await getConfig(), { ...settings, recap_link_id: null, room_link_id: null });
  config.DISCORD_RECAP_LINK_ID = "0-123456";
  config.DISCORD_ROOM_LINK_ID = "0-654321";
  t.after(() => { config.DISCORD_RECAP_LINK_ID = config.DISCORD_ROOM_LINK_ID = null; });
  assert.deepEqual(await getConfig(), { ...settings, recap_link_id: "0-123456", room_link_id: "0-654321" });
});

test("Activity: приглашённый открывает пульт и поток комнаты без голосового канала", async t => {
  const config = require("../src/config");
  const axios = require("axios");
  const { createApp } = require("../src/app");
  const saved = { DISCORD_BOT_TOKEN: config.DISCORD_BOT_TOKEN, DISCORD_GUILD_ID: config.DISCORD_GUILD_ID };
  Object.assign(config, { DISCORD_BOT_TOKEN: "mock-bot", DISCORD_GUILD_ID: "123456789" });
  t.after(() => Object.assign(config, saved));
  const guest = findOrCreateUser({ id: "123456789123456789", username: "guest" }, "allow");
  t.mock.method(axios, "get", async url => {
    assert.ok(url.endsWith("/voice-states/" + guest.discord_id));
    throw Object.assign(new Error("Unknown Voice State"), { response: { status: 404 } });
  });
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const room = rooms.getOrCreateChannelRoom("123456789000000001", alice);
  t.after(() => rooms.closeRoom(room.id, alice));
  const activityApi = `http://127.0.0.1:${server.address().port}/api/activity`;
  const url = `${activityApi}/rooms/${room.id}`;
  const { token } = issueActivityToken(guest.id);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const context = `${activityApi}/voice-context?channel_id=123456789000000002`;
  const voice = await fetch(context, { headers });
  assert.equal(voice.status, 200);
  assert.deepEqual(await voice.json(), { in_voice: false });
  assert.equal((await fetch(url + "?invite=1")).status, 401);
  assert.equal((await fetch(url, { headers })).status, 403);
  const invited = await fetch(url + "?invite=1", { headers });
  assert.equal(invited.status, 200);
  const data = await invited.json();
  assert.equal(data.room.id, room.id);
  assert.equal(data.channel_id, room.channel_id);
  assert.ok(room.watchers.has(guest.id));
  const stream = await fetch(url + "/events?invite=1", { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type"), /text\/event-stream/);
  const reader = stream.body.getReader();
  try {
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /"event":"init"/);
  } finally {
    await reader.cancel();
  }
  const speaking = await fetch(url + "/speaking", {
    method: "POST", headers, body: JSON.stringify({ user_id: guest.discord_id, speaking: true })
  });
  assert.equal(speaking.status, 403);
  assert.equal(rooms.closeRoom(room.id, alice).ok, true);
  assert.equal((await fetch(url + "?invite=1", { headers })).status, 404);
  assert.equal((await fetch(url + "/events?invite=1", { headers })).status, 404);
});

test("комната канала: одна на канал, код из шести цифр, ведущий — первый", () => {
  assert.equal(rooms.getOrCreateChannelRoom("abc", alice), null);
  assert.equal(rooms.getOrCreateChannelRoom("", alice), null);
  const room = rooms.getOrCreateChannelRoom("111111111111111111", alice);
  assert.match(room.id, /^\d{6}$/);
  assert.equal(room.host_id, alice.id);
  const again = rooms.getOrCreateChannelRoom("111111111111111111", bob);
  assert.equal(again, room);
  assert.equal(again.host_id, alice.id);
  const other = rooms.getOrCreateChannelRoom("222222222222222222", bob);
  assert.notEqual(other.id, room.id);
  assert.equal(other.host_id, bob.id);
  const pub = rooms.getRoomPublicData(room);
  assert.equal(pub.channel, true);
  assert.deepEqual(pub.candidates, []);
  assert.equal(pub.poll, null);
  // Обычная комната приложений — без полей Activity
  const plain = rooms.createRoom(alice);
  assert.equal(rooms.getRoomPublicData(plain).channel, undefined);
});

test("у пульта: Activity не занимает место в плеере, ПК того же человека входит", () => {
  const room = rooms.getOrCreateChannelRoom("333333333333333333", alice);
  const leave = rooms.addWatcher(room, alice);
  assert.equal(room.watchers.size, 1);
  assert.equal(room.members.size, 0);
  assert.equal(rooms.findUserActiveRoom(alice, "pc_1", room.id), null);
  const joined = rooms.joinRoom(room.id, alice, "pc_1");
  assert.equal(joined.ok, true);
  rooms.leaveRoom(room.id, "pc_1", true);
  leave();
  leave(); // второй раз ничего не ломает
  assert.equal(room.watchers.size, 0);
  assert.ok(room.empty_since > 0);
});

test("шкала Activity использует длительность версии ведущего и сбрасывается при смене фильма", () => {
  const room = rooms.getOrCreateChannelRoom("773333333333333333", alice);
  const act = (user, body) => rooms.handleRoomAction(room.id, user, body);
  rooms.joinRoom(room.id, alice, "pc_clock");
  rooms.joinRoom(room.id, bob, "tv_clock");
  try {
    assert.ok(act(alice, { type: "change_file", file: { key: "42|a.mkv", name: "A", ad_id: 42 } }).ok);
    assert.ok(act(bob, { type: "variant_change", client_id: "tv_clock", variant_key: "42|a.mkv", duration_ms: 90000 }).ok);
    assert.equal(rooms.getRoomPublicData(room).host_duration_ms, null);
    assert.ok(act(alice, { type: "variant_change", client_id: "pc_clock", variant_key: "42|a.mkv", duration_ms: 120000 }).ok);
    assert.equal(rooms.getRoomPublicData(room).host_duration_ms, 120000);
    assert.equal(act(bob, { type: "seek", pos: 30 }).ok, false);
    assert.ok(act(alice, { type: "seek", pos: 30 }).ok);
    assert.ok(act(alice, { type: "change_file", file: { key: "43|b.mkv", name: "B", ad_id: 43 } }).ok);
    assert.equal(rooms.getRoomPublicData(room).host_duration_ms, null);
  } finally {
    rooms.leaveRoom(room.id, "pc_clock", true);
    rooms.leaveRoom(room.id, "tv_clock", true);
  }
});

test("ведущий закрыл Activity: ведущим становится тот, кто остался у пульта", () => {
  const room = rooms.getOrCreateChannelRoom("444444444444444444", alice);
  const leaveA = rooms.addWatcher(room, alice);
  const leaveB = rooms.addWatcher(room, bob);
  leaveA();
  assert.equal(rooms.promoteIfHostGone(room), true);
  assert.equal(room.host_id, bob.id);
  leaveB();
});

test("на опросе: GET комнаты держит человека у пульта, без опроса он уходит", () => {
  const room = rooms.getOrCreateChannelRoom("454545454545454545", alice);
  const leaveA = rooms.addWatcher(room, alice);
  leaveA(); // поток оборвался (прокси Discord)…
  assert.equal(room.watchers.size, 0);
  rooms.touchWatcher(room, alice); // …а страница опрашивает
  assert.equal(room.watchers.has(alice.id), true);
  assert.equal(room.empty_since, 0);
  const leaveB = rooms.addWatcher(room, bob);
  leaveB();
  const w = room.watchers.get(alice.id);
  assert.equal(rooms.getRoomPublicData(room).watchers.length, 1);
  assert.deepEqual(Object.keys(rooms.getRoomPublicData(room).watchers[0]).sort(), ["avatar", "id", "name"]); // без таймера
  // Опрос прекратился: срок вышел — ушёл
  w.seen_until = Date.now() - 1;
  const leaveAgain = rooms.addWatcher(room, alice); // и поток вернулся — тот же наблюдатель
  assert.equal(room.watchers.get(alice.id), w);
  leaveAgain();
  assert.equal(room.watchers.size, 0);
  assert.ok(room.empty_since > 0);
  clearTimeout(w.expire);
});

test("предложения и голосование: победитель включается в комнате, поровну — кого предложили раньше", () => {
  const room = rooms.getOrCreateChannelRoom("555555555555555555", alice);
  const f1 = { key: "10|Film.One.2020.mkv", name: "Фильм 1" };
  const f2 = { key: "11|Show/S01E01.mkv", name: "Сериал S01E01" };
  assert.equal(rooms.suggestFile(room.id, bob, { key: "bad" }).ok, false);
  assert.equal(rooms.startPoll(room.id, alice).ok, false); // меньше двух
  assert.equal(rooms.suggestFile(room.id, bob, f1).ok, true);
  assert.equal(rooms.suggestFile(room.id, bob, f1).ok, true); // повтор не добавляет
  assert.equal(room.candidates.length, 1);
  assert.equal(rooms.suggestFile(room.id, carol, f2).ok, true);
  // Убрать чужое нельзя, своё и ведущему — можно
  assert.equal(rooms.unsuggestFile(room.id, carol, f1.key).ok, false);
  assert.equal(rooms.startPoll(room.id, bob).ok, false); // не ведущий
  assert.equal(rooms.startPoll(room.id, alice, 60000).ok, true);
  assert.equal(rooms.suggestFile(room.id, carol, { key: "12|x.mkv" }).ok, false); // во время голосования список стоит
  assert.equal(rooms.vote(room.id, bob, "nope").ok, false);
  assert.equal(rooms.vote(room.id, bob, f2.key).ok, true);
  assert.equal(rooms.vote(room.id, carol, f1.key).ok, true);
  const pub = rooms.getRoomPublicData(room);
  assert.equal(pub.poll.tally[f1.key], 1);
  assert.equal(pub.poll.votes[bob.id], f2.key);
  const win = rooms.finishPoll(room);
  assert.equal(win.candidate.key, f1.key); // 1:1 — первый предложенный
  assert.deepEqual(room.file, { key: f1.key, name: "Фильм 1", ad_id: 10 });
  assert.equal(room.poll, null);
  assert.equal(room.candidates.length, 0);
});

test("голосование без голосов фильм не меняет; ведущий может отменить", () => {
  const room = rooms.getOrCreateChannelRoom("666666666666666666", alice);
  rooms.suggestFile(room.id, alice, { key: "20|a.mkv", name: "A" });
  rooms.suggestFile(room.id, alice, { key: "21|b.mkv", name: "B" });
  rooms.startPoll(room.id, alice, 60000);
  assert.equal(rooms.finishPoll(room), null);
  assert.equal(room.file, null);
  assert.equal(room.candidates.length, 2);
  rooms.startPoll(room.id, alice, 60000);
  assert.equal(rooms.cancelPoll(room.id, bob).ok, false);
  assert.equal(rooms.cancelPoll(room.id, alice).ok, true);
  assert.equal(room.poll, null);
});

test("«Итог сейчас» — только ведущему; все у пульта проголосовали — итог через 5 с", () => {
  const room = rooms.getOrCreateChannelRoom("121212121212121212", alice);
  const leaveA = rooms.addWatcher(room, alice);
  const leaveB = rooms.addWatcher(room, bob);
  rooms.suggestFile(room.id, alice, { key: "30|a.mkv", name: "A" });
  rooms.suggestFile(room.id, bob, { key: "31|b.mkv", name: "B" });
  rooms.startPoll(room.id, alice, 60000);
  assert.equal(rooms.finishPollNow(room.id, alice).ok, false); // никто не голосовал
  rooms.vote(room.id, bob, "31|b.mkv");
  assert.equal(rooms.getRoomPublicData(room).poll.all_voted, false);
  assert.ok(room.poll.ends_at - Date.now() > 50000);
  rooms.vote(room.id, alice, "31|b.mkv");
  assert.equal(rooms.getRoomPublicData(room).poll.all_voted, true);
  assert.ok(room.poll.ends_at - Date.now() <= 5000);
  assert.equal(rooms.finishPollNow(room.id, bob).ok, false); // не ведущий
  assert.equal(rooms.finishPollNow(room.id, alice).ok, true);
  assert.equal(room.poll, null);
  assert.equal(room.file.key, "31|b.mkv");
  assert.equal(rooms.finishPollNow(room.id, alice).ok, false); // уже закончилось
  leaveA();
  leaveB();
});

test("рулетка: победителя выбирает сервер, у всех одно, потом фильм включается", () => {
  const room = rooms.getOrCreateChannelRoom("131313131313131313", alice);
  assert.equal(rooms.spinRoulette(room.id, alice).ok, false); // меньше двух
  rooms.suggestFile(room.id, alice, { key: "40|a.mkv", name: "A" });
  rooms.suggestFile(room.id, bob, { key: "41|b.mkv", name: "B" });
  assert.equal(rooms.spinRoulette(room.id, bob).ok, false); // не ведущий
  const sent = [];
  const stop = rooms.addListener(room.id, msg => sent.push(JSON.parse(msg)));
  const r = rooms.spinRoulette(room.id, alice, 60000);
  assert.equal(r.ok, true);
  const pub = rooms.getRoomPublicData(room);
  assert.equal(pub.spin.key, r.key);
  assert.ok(pub.spin.ends_at > Date.now());
  assert.equal(pub.spin.ends_at - pub.spin.started_at, 60000); // клиент крутит барабан ровно столько
  // длительность от ведущего: 2–30 с, мусор — по умолчанию
  assert.equal(rooms.spinMs(10), 10000);
  assert.equal(rooms.spinMs("7.5"), 7500);
  assert.equal(rooms.spinMs(1), 2000);
  assert.equal(rooms.spinMs(999), 30000);
  assert.equal(rooms.spinMs(undefined), 4000);
  assert.equal(rooms.spinMs("abc"), 4000);
  // Пока крутится: список и голосование стоят
  assert.equal(rooms.suggestFile(room.id, carol, { key: "42|c.mkv", name: "C" }).ok, false);
  assert.equal(rooms.unsuggestFile(room.id, alice, "40|a.mkv").ok, false);
  assert.equal(rooms.startPoll(room.id, alice).ok, false);
  const win = rooms.finishSpin(room);
  assert.equal(win.key, r.key);
  assert.equal(room.file.key, r.key);
  assert.equal(room.spin, null);
  assert.equal(room.candidates.length, 0);
  const result = sent.find(m => m.event === "poll_result");
  assert.equal(result.data.roulette, true);
  assert.equal(result.data.key, r.key);
  stop();
});

test("рулетку можно отменить: только ведущий, фильм не включается, список остаётся", () => {
  const room = rooms.getOrCreateChannelRoom("141414141414141414", alice);
  rooms.suggestFile(room.id, alice, { key: "50|a.mkv", name: "A" });
  rooms.suggestFile(room.id, bob, { key: "51|b.mkv", name: "B" });
  const sent = [];
  const stop = rooms.addListener(room.id, msg => sent.push(JSON.parse(msg)));
  assert.equal(rooms.spinRoulette(room.id, alice, 60000).ok, true);
  assert.equal(rooms.cancelSpin(room.id, bob).ok, false); // не ведущий
  assert.ok(room.spin);
  assert.equal(rooms.cancelSpin(room.id, alice).ok, true);
  assert.equal(room.spin, null);
  assert.equal(room.file, null);
  assert.equal(room.candidates.length, 2);
  assert.ok(sent.some(m => m.event === "spin_cancelled"));
  assert.equal(rooms.finishSpin(room), null); // таймер уже ни на что не влияет
  assert.equal(rooms.cancelSpin(room.id, alice).ok, true); // второй раз — тоже без ошибки
  stop();
});

test("приглашение в чат: код для ТВ, кнопка только с https, без упоминаний", () => {
  const { inviteMessage } = require("../src/services/discord");
  const m = inviteMessage({ code: "381667", film: "Дюна **2**", by: "Глеб", link: "https://example.org/join/381667" });
  assert.match(m.embeds[0].title, /381-667/);
  assert.match(m.embeds[0].description, /Дюна 2/);
  assert.equal(m.components[0].components[0].url, "https://example.org/join/381667");
  assert.deepEqual(m.allowed_mentions, { parse: [] });
  const plain = inviteMessage({ code: "381667", link: "http://localhost/join/381667" });
  assert.deepEqual(plain.components, []);
  assert.equal(plain.embeds[0].url, undefined);
});

test("RuTracker через ПК: запрос в поток комнаты, ответ только от ПК комнаты, «add» — тому ПК, что нашёл", async () => {
  const pcSearch = require("../src/services/pc-search");
  const room = rooms.getOrCreateChannelRoom("999999999999999999", alice);
  assert.deepEqual(await pcSearch.search(room, alice, "Dune"), { ok: false, reason: "no_pc" });

  rooms.joinRoom(room.id, bob, "pc_bob1");
  rooms.joinRoom(room.id, carol, "android_carol");
  assert.deepEqual(await pcSearch.search(room, alice, "Dune", "kinozal"), { ok: false, reason: "no_pc" });
  const unregisterKinozal = pcSearch.registerKinozal(room.members.get("pc_bob1"));
  const sent = [];
  const stop = rooms.addListener(room.id, msg => sent.push(JSON.parse(msg)));
  const wait = pcSearch.search(room, alice, "Dune");
  const req = sent.find(m => m.event === "rutracker_request");
  assert.equal(req.data.kind, "search");
  assert.equal(req.data.query, "Dune");
  const rid = req.data.request_id;
  // Чужой: не участник, не тот аккаунт, не ПК
  assert.equal(pcSearch.reply(room.id, alice, { request_id: rid, client_id: "pc_bob1", hits: [] }).status, 403);
  assert.equal(pcSearch.reply(room.id, carol, { request_id: rid, client_id: "android_carol", hits: [] }).status, 403);
  assert.equal(pcSearch.reply("000000", bob, { request_id: rid, client_id: "pc_bob1", hits: [] }).status, 404);
  assert.equal(pcSearch.reply(room.id, bob, {
    request_id: rid, client_id: "pc_bob1",
    hits: [
      { title: "Дюна / Dune (2021) BDRip 1080p", size: 1e10, seeders: 50, topic_id: "6123456", badges: ["1080p", 5] },
      { title: "magnet", magnet: "magnet:?xt=urn:btih:" + "a".repeat(40) + "&dn=x" },
      { title: "<плохой>", magnet: "javascript:alert(1)" },
      { topic_id: "1" }
    ]
  }).ok, true);
  const got = await wait;
  assert.equal(got.ok, true);
  assert.equal(got.hits.length, 2);
  assert.equal(got.hits[0].topic_id, "6123456");
  assert.deepEqual(got.hits[0].badges, ["1080p"]);
  assert.equal(got.pc.key, rooms.clientKey("pc_bob1"));
  assert.equal(pcSearch.reply(room.id, bob, { request_id: rid, client_id: "pc_bob1", hits: [] }).status, 404); // уже ответили

  // Ошибка единственного ПК — сразу ответ, без таймаута
  const failing = pcSearch.search(room, alice, "Nope");
  const rid2 = sent.filter(m => m.event === "rutracker_request").pop().data.request_id;
  pcSearch.reply(room.id, bob, { request_id: rid2, client_id: "pc_bob1", error: "RuTracker не настроен на этом ПК." });
  assert.deepEqual(await failing, { ok: false, reason: "failed", error: "RuTracker не настроен на этом ПК." });

  // add: только нужному ПК
  assert.equal((await pcSearch.add(room, alice, { target: "чужой", topicId: "1", title: "x" })).reason, "no_pc");
  const adding = pcSearch.add(room, alice, { target: got.pc.key, topicId: "6123456", title: "Дюна" });
  const ar = sent.filter(m => m.event === "rutracker_request").pop().data;
  assert.equal(ar.kind, "add");
  assert.equal(ar.topic_id, "6123456");
  assert.equal(ar.target, got.pc.key);
  pcSearch.reply(room.id, bob, { request_id: ar.request_id, client_id: "pc_bob1", id: 4242, ready: true });
  assert.deepEqual(await adding, { ok: true, id: 4242, ready: true });

  // Kinozal: отдельное SSE-событие kinozal_request, общий /rutracker/reply, параллельные запросы с RuTracker
  const rtParallel = pcSearch.search(room, alice, "Matrix", "rutracker");
  const kzParallel = pcSearch.search(room, alice, "Matrix", "kinozal");
  const rtParallelReq = sent.filter(m => m.event === "rutracker_request").pop().data;
  const kzParallelReq = sent.filter(m => m.event === "kinozal_request").pop().data;
  assert.equal(kzParallelReq.kind, "search");
  assert.equal(kzParallelReq.query, "Matrix");
  assert.notEqual(rtParallelReq.request_id, kzParallelReq.request_id);
  pcSearch.reply(room.id, bob, { request_id: rtParallelReq.request_id, client_id: "pc_bob1", hits: [] });
  pcSearch.reply(room.id, bob, {
    request_id: kzParallelReq.request_id, client_id: "pc_bob1",
    hits: [{ title: "Матрица / The Matrix (1999) BDRip 1080p", size: 8e9, seeders: 25, topic_id: "2051234" }]
  });
  assert.equal((await rtParallel).ok, true);
  const kzGot = await kzParallel;
  assert.equal(kzGot.ok, true);
  assert.equal(kzGot.hits.length, 1);
  assert.equal(kzGot.hits[0].topic_id, "2051234");
  assert.equal(kzGot.hits[0].magnet, null);

  const kzAdd = pcSearch.add(room, alice, { target: kzGot.pc.key, topicId: "2051234", title: "Матрица" }, "kinozal");
  const kzAddReq = sent.filter(m => m.event === "kinozal_request").pop().data;
  assert.equal(kzAddReq.kind, "add");
  assert.equal(kzAddReq.topic_id, "2051234");
  assert.equal(kzAddReq.target, kzGot.pc.key);
  assert.equal(kzAddReq.confirm_upload, true);
  assert.equal(pcSearch.reply(room.id, bob, { request_id: kzAddReq.request_id, client_id: "pc_bob1", phase: "upload" }).ok, true);
  pcSearch.reply(room.id, bob, { request_id: kzAddReq.request_id, client_id: "pc_bob1", id: 7373, ready: false });
  assert.deepEqual(await kzAdd, { ok: true, id: 7373, ready: false });

  stop();
  unregisterKinozal();
  rooms.leaveRoom(room.id, "pc_bob1", true);
  rooms.leaveRoom(room.id, "android_carol", true);
});

test("зависшие запросы Kinozal не занимают места RuTracker, поиск переживает общую очередь ПК", async t => {
  const pcSearch = require("../src/services/pc-search");
  const room = rooms.getOrCreateChannelRoom("999999999999999998", alice);
  const clientId = "pc_bob_deferred";
  rooms.joinRoom(room.id, bob, clientId);
  const unregister = pcSearch.registerKinozal(room.members.get(clientId));
  t.after(() => { unregister(); pcSearch._reset(); rooms.leaveRoom(room.id, clientId, true); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (let i = 0; i < 4; i++) {
    assert.ok((await pcSearch.search(room, alice, "Dune", "kinozal", true)).pending);
  }
  assert.equal((await pcSearch.search(room, alice, "Dune", "kinozal", true)).reason, "busy");
  const { pending } = await pcSearch.search(room, alice, "Dune", "rutracker", true);
  assert.ok(pending);
  t.mock.timers.tick(40000);
  assert.equal(pcSearch.status(room, alice, pending).value.pending, pending);
  assert.equal(pcSearch.status(room, carol, pending), null);
  assert.equal(pcSearch.reply(room.id, bob, { request_id: pending, client_id: clientId, hits: [] }).ok, true);
  assert.equal(pcSearch.status(room, alice, pending).value.ok, true);
});

test("Kinozal: долгая подготовка, подтверждение перед загрузкой и итог после прежнего таймаута", async t => {
  const pcSearch = require("../src/services/pc-search");
  const room = rooms.getOrCreateChannelRoom("999999999999999997", alice);
  const clientId = "pc_bob_upload";
  rooms.joinRoom(room.id, bob, clientId);
  const unregister = pcSearch.registerKinozal(room.members.get(clientId));
  t.after(() => { unregister(); pcSearch._reset(); rooms.leaveRoom(room.id, clientId, true); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const add = () => pcSearch.add(room, alice, { target: rooms.clientKey(clientId), topicId: "123", title: "Dune" }, "kinozal", true);
  const { pending } = await add();
  const reply = (id, fields) => pcSearch.reply(room.id, bob, { request_id: id, client_id: clientId, ...fields });
  t.mock.timers.tick(170000);
  assert.equal(pcSearch.status(room, alice, pending).value.pending, pending);
  assert.equal(reply(pending, { id: 42, ready: true }).status, 409);
  assert.equal(reply(pending, { phase: "upload" }).ok, true);
  t.mock.timers.tick(30000);
  assert.equal(reply(pending, { id: 42, ready: true }).ok, true);
  assert.deepEqual(pcSearch.status(room, alice, pending).value, { ok: true, id: 42, ready: true });

  const { pending: expired } = await add();
  t.mock.timers.tick(180000);
  assert.equal(reply(expired, { phase: "upload" }).status, 404);
  assert.equal(pcSearch.status(room, alice, expired).value.reason, "timeout");

  const { pending: unconfirmed } = await add();
  assert.equal(reply(unconfirmed, { phase: "upload" }).ok, true);
  assert.equal(reply(unconfirmed, { phase: "upload_unknown" }).ok, true);
  assert.equal(pcSearch.status(room, alice, unconfirmed).value.reason, "unknown");
});

test("Activity: Kinozal через SSE ПК с поддержкой, результат доступен инициатору запроса", async t => {
  const { createApp } = require("../src/app");
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const room = rooms.getOrCreateChannelRoom("999999999999999996", alice);
  t.after(() => rooms.closeRoom(room.id, alice));
  rooms.touchWatcher(room, alice);
  rooms.touchWatcher(room, carol);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const pcUrl = `${base}/rooms/${room.id}`;
  const activityUrl = `${base}/activity/rooms/${room.id}`;
  const headersFor = user => ({
    Authorization: `Bearer ${issueActivityToken(user.id).token}`,
    "Content-Type": "application/json"
  });
  const aliceHeaders = headersFor(alice);
  const bobHeaders = headersFor(bob);
  const start = () => fetch(activityUrl + "/kinozal/search", {
    method: "POST", headers: aliceHeaders, body: JSON.stringify({ query: "Dune", deferred: true })
  }).then(r => r.json());
  async function connect(clientId, headers) {
    const stream = await fetch(pcUrl + "/events?client_id=" + clientId, {
      headers: { ...headers, "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(5000)
    });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    t.after(() => reader.cancel());
    const decoder = new TextDecoder();
    let buffer = "";
    return async function event(name) {
      while (true) {
        while (buffer.includes("\n\n")) {
          const end = buffer.indexOf("\n\n");
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (!line.startsWith("data: ")) continue;
          const message = JSON.parse(line.slice(6));
          if (message.event === name) return message;
        }
        const { value, done } = await reader.read();
        assert.equal(done, false);
        buffer += decoder.decode(value, { stream: true });
      }
    };
  }
  const oldEvent = await connect("pc_legacy", headersFor(carol));
  await oldEvent("init");
  assert.equal((await start()).reason, "no_pc");
  const event = await connect("pc_kinozal", { ...bobHeaders, "X-Suslik-PC-Kinozal": "1" });
  await event("init");
  const { pending } = await start();
  assert.ok(pending);
  assert.equal((await event("kinozal_request")).data.request_id, pending);
  const statusUrl = activityUrl + "/pc-search/" + pending;
  assert.equal((await fetch(statusUrl, { headers: headersFor(carol) })).status, 404);
  assert.deepEqual(await fetch(statusUrl, { headers: aliceHeaders }).then(r => r.json()), { ok: true, pending });
  assert.equal((await fetch(pcUrl + "/rutracker/reply", {
    method: "POST", headers: bobHeaders,
    body: JSON.stringify({ client_id: "pc_kinozal", request_id: pending, hits: [] })
  })).status, 200);
  const done = await fetch(statusUrl, { headers: aliceHeaders }).then(r => r.json());
  assert.equal(done.ok, true);
  assert.deepEqual(done.hits, []);
});

test("ключ Activity: живёт, отзывается, неизвестный не пускает", () => {
  const { token } = issueActivityToken(alice.id);
  assert.match(token, /^sa_[0-9a-f]{48}$/);
  assert.equal(verifyActivityToken(token).id, alice.id);
  assert.equal(verifyActivityToken("sa_" + "0".repeat(48)), null);
  assert.equal(verifyActivityToken("device-token"), null);
  revokeActivityToken(token);
  assert.equal(verifyActivityToken(token), null);
});

test("Activity: OAuth возвращает настройки Recap и настроенные каналы публикации", async t => {
  const axios = require("axios");
  const config = require("../src/config");
  const { setRecapOptOut } = require("../src/services/users");
  const saved = { DISCORD_ALLOWED_USERS: config.DISCORD_ALLOWED_USERS, DISCORD_BOT_TOKEN: config.DISCORD_BOT_TOKEN,
    DISCORD_GUILD_ID: config.DISCORD_GUILD_ID, DISCORD_RECAP_WEBHOOK_URL: config.DISCORD_RECAP_WEBHOOK_URL,
    RECAP_FORCE_OPEN: config.RECAP_FORCE_OPEN };
  Object.assign(config, { DISCORD_ALLOWED_USERS: ["1001"], DISCORD_BOT_TOKEN: "", DISCORD_GUILD_ID: "",
    DISCORD_RECAP_WEBHOOK_URL: "https://example.invalid/webhook", RECAP_FORCE_OPEN: false });
  t.after(() => Object.assign(config, saved));
  t.mock.method(Date, "now", () => Date.UTC(2030, 11, 15, 21));
  t.mock.method(axios, "post", async url => {
    if (url.endsWith("/token/revoke")) return {};
    assert.ok(url.endsWith("/oauth2/token"));
    return { data: { access_token: "mock", scope: "identify" } };
  });
  t.mock.method(axios, "get", async url => {
    assert.ok(url.endsWith("/users/@me"));
    return { data: { id: "1001", username: "alice" } };
  });
  await setRecapOptOut(alice.id, true);
  t.after(() => setRecapOptOut(alice.id, false));
  const { createApp } = require("../src/app");
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/discord/activity`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Suslik-Tz": "Europe/Moscow" },
    body: JSON.stringify({ code: "mock-discord-code" })
  });
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.equal(session.user.id, alice.id);
  assert.equal(session.user.recap_opt_out, true);
  assert.equal(session.recap_enabled, Boolean(config.STATS_ENABLED));
  assert.equal(session.recap_window_open, true);
  assert.equal(session.discord_token, "mock");
  assert.deepEqual(session.discord_scopes, []);
  assert.equal(session.recap_share_enabled, true);
  assert.deepEqual(session.recap_share_targets, { voice: false, channel: true });
});

test("сервер: страница Activity встраивается только в Discord, API — по ключу, /join — код для приложения", async () => {
  const { createApp } = require("../src/app");
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/?frame_id=f1&instance_id=i1&channel_id=777&platform=desktop`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("x-frame-options"), null);
    assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'self' https:\/\/discord\.com https:\/\/\*\.discord\.com https:\/\/\*\.discordsays\.com/);
    assert.match(page.headers.get("content-security-policy"), /script-src 'self'(;|$)/);
    const pageText = await page.text();
    // ?v= — хеш файла, а не постоянная «1»: иначе Discord годами держит старый скрипт (immutable)
    assert.match(pageText, /activity\/activity\.js\?v=[0-9a-f]{10}"/);
    assert.doesNotMatch(pageText, /\?v=1"/);

    // Вход: мусор вместо кода в Discord не уходит
    const junk = await fetch(`${base}/api/auth/discord/activity`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "<x>" }) });
    assert.equal(junk.status, 400);

    const site = await fetch(`${base}/`);
    assert.equal(site.headers.get("x-frame-options"), "DENY");
    assert.match(site.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);

    const cfg = await (await fetch(`${base}/api/activity/config`)).json();
    assert.equal(cfg.client_id, "123456");

    const noKey = await fetch(`${base}/api/activity/room`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(noKey.status, 401);

    const { token } = issueActivityToken(bob.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const made = await fetch(`${base}/api/activity/room`, { method: "POST", headers: auth, body: JSON.stringify({ channel_id: "888888888888888888" }) });
    assert.equal(made.status, 200);
    const { room, library_rev } = await made.json();
    assert.equal(library_rev, require("../src/services/library").getLibraryRevision());
    assert.match(room.id, /^\d{6}$/);
    assert.equal(room.host_id, bob.id);

    // Ведущий ставит фильм обычной командой комнаты (как приложения); cookie нет — проверка «с этого сайта» не мешает
    const put = await fetch(`${base}/api/rooms/${room.id}/action`, {
      method: "POST", headers: { ...auth, Origin: "https://123456.discordsays.com", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ type: "change_file", file: { key: "5|Film.mkv", name: "Фильм", ad_id: 5 } })
    });
    assert.equal(put.status, 200);
    assert.equal((await put.json()).room.file.key, "5|Film.mkv");

    // «Позвать в чат»: только тот, кто у пульта; без бота — ссылка для копирования
    const notHere = await fetch(`${base}/api/activity/rooms/${room.id}/invite`, { method: "POST", headers: auth, body: "{}" });
    assert.equal(notHere.status, 403);
    const leave = rooms.addWatcher(rooms.getRoom(room.id), bob);
    const inv = await (await fetch(`${base}/api/activity/rooms/${room.id}/invite`, { method: "POST", headers: auth, body: "{}" })).json();
    assert.equal(inv.fallback, true);
    assert.equal(inv.reason, "no_bot");
    assert.match(inv.link, new RegExp(`/join/${room.id}$`));
    leave();
    // Опрос комнаты из Activity — тоже «у пульта»: позвать можно и без потока
    const polled = await fetch(`${base}/api/activity/rooms/${room.id}`, { headers: auth });
    assert.equal(polled.status, 200);
    assert.ok(rooms.getRoom(room.id).watchers.has(bob.id));
    const inv2 = await (await fetch(`${base}/api/activity/rooms/${room.id}/invite`, { method: "POST", headers: auth, body: "{}" })).json();
    assert.equal(inv2.reason, "no_bot");
    const pw = rooms.getRoom(room.id).watchers.get(bob.id);
    clearTimeout(pw.expire);
    rooms.getRoom(room.id).watchers.delete(bob.id);
    // не у пульта — действия комнаты запрещены даже ведущему (аудит 23.11: код комнаты — не пропуск)
    for (const p of ["roulette/cancel", "poll/finish", "suggest", "vote", "rutracker/search", "rutracker/add", "kinozal/search", "kinozal/add"]) {
      const r = await fetch(`${base}/api/activity/rooms/${room.id}/${p}`, { method: "POST", headers: auth, body: JSON.stringify({ query: "Dune", pc: "x", topic_id: "1" }) });
      assert.equal(r.status, 403, p);
    }
    // с сайта (не из Activity) — тоже нет
    const siteSide = await fetch(`${base}/api/activity/rooms/${room.id}/suggest`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(siteSide.status, 401);
    const back = await fetch(`${base}/api/activity/rooms/${room.id}`, { headers: auth }); // снова у пульта (опрос)
    assert.equal(back.status, 200);
    const cancelSpin = await fetch(`${base}/api/activity/rooms/${room.id}/roulette/cancel`, { method: "POST", headers: auth, body: "{}" });
    assert.equal(cancelSpin.status, 200);
    const fin = await fetch(`${base}/api/activity/rooms/${room.id}/poll/finish`, { method: "POST", headers: auth, body: "{}" });
    assert.equal(fin.status, 400); // голосования нет
    const spin = await fetch(`${base}/api/activity/rooms/${room.id}/roulette`, { method: "POST", headers: auth, body: "{}" });
    assert.equal(spin.status, 400); // меньше двух фильмов

    // RuTracker и Kinozal через ПК: без ПК в комнате — сразу понятный ответ, а не ожидание
    const rt = await fetch(`${base}/api/activity/rooms/${room.id}/rutracker/search`, { method: "POST", headers: auth, body: JSON.stringify({ query: "Dune" }) });
    assert.equal(rt.status, 200);
    const rtj = await rt.json();
    assert.equal(rtj.ok, false);
    assert.equal(rtj.reason, "no_pc");
    assert.match(rtj.error, /RuTracker/);
    const kz = await fetch(`${base}/api/activity/rooms/${room.id}/kinozal/search`, { method: "POST", headers: auth, body: JSON.stringify({ query: "Dune" }) });
    assert.equal(kz.status, 200);
    const kzj = await kz.json();
    assert.equal(kzj.ok, false);
    assert.equal(kzj.reason, "no_pc");
    assert.match(kzj.error, /Kinozal/);
    const kza = await fetch(`${base}/api/activity/rooms/${room.id}/kinozal/add`, { method: "POST", headers: auth, body: JSON.stringify({ pc: "deadbeef", topic_id: "2051234", title: "Dune" }) });
    assert.equal(kza.status, 200);
    const kzaj = await kza.json();
    assert.equal(kzaj.ok, false);
    assert.equal(kzaj.reason, "no_pc");
    assert.match(kzaj.error, /Kinozal/);
    const big = await fetch(`${base}/api/rooms/${room.id}/rutracker/reply`, { method: "POST", headers: auth,
      body: JSON.stringify({ request_id: "rq_x", client_id: "pc_1", hits: Array(100).fill({ title: "x".repeat(300), topic_id: "1" }) }) });
    assert.equal(big.status, 404); // тело больше 20 КБ принято, запрос просто устарел

    const join = await fetch(`${base}/join/842-190"><script>`);
    assert.equal(join.status, 200);
    const html = await join.text();
    assert.match(html, /suslik:\/\/room\/842190script/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /activity\/join\.js\?v=[0-9a-f]{10}"/);
    assert.match(join.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  } finally {
    server.close();
  }
});

// ---- Приглушение фильма, когда говорят в Discord ----
const voiceDuck = require("../src/services/voice-duck");
const dan = findOrCreateUser({ id: "200000000000000001", username: "dan", global_name: "Дэн", avatar: null }, "allow");
const eve = findOrCreateUser({ id: "200000000000000002", username: "eve", global_name: "Ева", avatar: null }, "allow");

test("приглушение: настройка по умолчанию 10 %, шаг 10, только аккаунт Discord", () => {
  assert.deepEqual(voiceDuck.getVoiceDuck(dan.id), { enabled: true, level: 10, min_ms: 400 });
  assert.deepEqual(voiceDuck.getVoiceDuck("shared"), { enabled: true, level: 10, min_ms: 400 });
  assert.equal(voiceDuck.setVoiceDuck(dan.id, { enabled: true, level: 10, min_ms: 450 }), null);
  assert.equal(voiceDuck.setVoiceDuck(dan.id, { enabled: true, level: 10, min_ms: 2100 }), null);
  assert.equal(voiceDuck.setVoiceDuck(dan.id, { enabled: true, level: 15 }), null);
  assert.equal(voiceDuck.setVoiceDuck(dan.id, { enabled: true, level: 110 }), null);
  assert.equal(voiceDuck.setVoiceDuck(dan.id, { enabled: "yes", level: 10 }), null);
  assert.equal(voiceDuck.setVoiceDuck("shared", { enabled: false, level: 10 }), null);
  assert.deepEqual(voiceDuck.setVoiceDuck(dan.id, { enabled: false, level: 100, min_ms: 800 }), { enabled: false, level: 100, min_ms: 800 });
  // без min_ms (старая страница) задержка не сбрасывается
  assert.deepEqual(voiceDuck.setVoiceDuck(dan.id, { enabled: false, level: 100 }), { enabled: false, level: 100, min_ms: 800 });
  assert.deepEqual(voiceDuck.getVoiceDuck(dan.id), { enabled: false, level: 100, min_ms: 800 });
  voiceDuck.setVoiceDuck(dan.id, { enabled: true, level: 10, min_ms: 400 });
});

test("приглушение: говорящие сводятся в один список, конец фразы — с задержкой, сообщает только пульт", async t => {
  const room = rooms.getOrCreateChannelRoom("555555555555555555", dan);
  const events = [];
  const stopListen = rooms.addListener(room.id, msg => {
    const m = JSON.parse(msg);
    if (m.event === "voice_changed" || m.event === "settings_changed") events.push(m);
  });
  // не у пульта — нельзя
  assert.equal(rooms.reportSpeaking(room.id, dan, eve.id, true).status, 403);
  const leaveD = rooms.addWatcher(room, dan);
  const leaveE = rooms.addWatcher(room, eve);
  assert.equal(rooms.reportSpeaking(room.id, dan, "1001", true).status, 400);
  assert.deepEqual(rooms.getRoomPublicData(room).voice, { active: false, speakers: [], talking: [] });

  const t0 = Date.now();
  assert.equal(rooms.reportSpeaking(room.id, dan, eve.id, true, t0).changed, true);
  // тот же говорящий от второго пульта — без нового события
  assert.equal(rooms.reportSpeaking(room.id, eve, eve.id, true, t0).changed, false);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { active: true, speakers: [eve.id], talking: [eve.id] });
  assert.deepEqual(rooms.getRoomPublicData(room).voice, { active: true, speakers: [eve.id], talking: [eve.id] });
  // «замолчал» неизвестный — ничего
  assert.equal(rooms.reportSpeaking(room.id, dan, dan.id, false).changed, false);

  // конец фразы: ещё 1,5 с в списке (паузы между словами не дёргают громкость), потом voice_changed пустой
  assert.equal(rooms.reportSpeaking(room.id, dan, eve.id, false).changed, false);
  assert.deepEqual(rooms.getRoomPublicData(room).voice.talking, [eve.id]);
  assert.equal(rooms.reportSpeaking(room.id, eve, eve.id, false).changed, true);
  assert.equal(room.speakers.has(eve.id), true);
  // замолчала: ещё в speakers, но уже не в talking — плеер, чей порог не набран, не глушит
  assert.deepEqual(events.at(-1).data, { active: true, speakers: [eve.id], talking: [] });
  await new Promise(r => setTimeout(r, 1700));
  assert.equal(room.speakers.has(eve.id), false);
  assert.deepEqual(events.at(-1).data, { active: false, speakers: [], talking: [] });

  // повтор «говорит» без перемены — без события; заговорила снова в паузе — событие (talking снова с ней)
  rooms.reportSpeaking(room.id, dan, eve.id, true);
  const n = events.length;
  rooms.reportSpeaking(room.id, dan, eve.id, true);
  assert.equal(events.length, n);
  rooms.reportSpeaking(room.id, dan, eve.id, false);
  rooms.reportSpeaking(room.id, dan, eve.id, true);
  assert.deepEqual(events.at(-1).data.talking, [eve.id]);
  rooms.reportSpeaking(room.id, dan, eve.id, false);

  // настройка — только комнатам, где человек есть; for_user — чей
  rooms.notifyUserSettings(dan.id, { voice_duck: { enabled: true, level: 50 } });
  const s = events.find(e => e.event === "settings_changed");
  assert.deepEqual(s.data, { for_user: dan.id, voice_duck: { enabled: true, level: 50 } });
  const before = events.length;
  rooms.notifyUserSettings(carol.id, { voice_duck: { enabled: true, level: 50 } });
  assert.equal(events.length, before);

  await new Promise(r => setTimeout(r, 1700));
  stopListen();
  leaveD();
  leaveE();
  t.diagnostic(`событий: ${events.length}`);
});

test("приглушение: маршруты — только из Activity, говорящий — участник канала", async () => {
  const { createApp } = require("../src/app");
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { token } = issueActivityToken(eve.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const got = await (await fetch(`${base}/api/activity/voice-duck`, { headers: auth })).json();
    assert.deepEqual(got.voice_duck, { enabled: true, level: 10, min_ms: 400 });
    const bad = await fetch(`${base}/api/activity/voice-duck`, { method: "POST", headers: auth, body: JSON.stringify({ enabled: true, level: 25 }) });
    assert.equal(bad.status, 400);
    const ok = await (await fetch(`${base}/api/activity/voice-duck`, { method: "POST", headers: auth, body: JSON.stringify({ enabled: true, level: 30, min_ms: 600 }) })).json();
    assert.deepEqual(ok.voice_duck, { enabled: true, level: 30, min_ms: 600 });
    assert.deepEqual(voiceDuck.getVoiceDuck(eve.id), { enabled: true, level: 30, min_ms: 600 });

    const room = rooms.getOrCreateChannelRoom("666666666666666666", eve);
    const notHere = await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, { method: "POST", headers: auth, body: JSON.stringify({ user_id: "200000000000000001", speaking: true }) });
    assert.equal(notHere.status, 403);
    const leave = rooms.addWatcher(room, eve);
    const junk = await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, { method: "POST", headers: auth, body: JSON.stringify({ user_id: "u_1", speaking: true }) });
    assert.equal(junk.status, 400);
    const sp = await (await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, { method: "POST", headers: auth, body: JSON.stringify({ user_id: "200000000000000001", speaking: true }) })).json();
    assert.equal(sp.changed, true);
    assert.deepEqual(rooms.getRoomPublicData(room).voice.speakers, [dan.id]);
    rooms.reportSpeaking(room.id, eve, dan.id, false);

    // ключ устройства (приложение) не шлёт события речи и не меняет настройку
    const devHeaders = { "Content-Type": "application/json" };
    const noAct = await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, { method: "POST", headers: devHeaders, body: JSON.stringify({ user_id: "200000000000000001", speaking: true }) });
    assert.equal(noAct.status, 401);
    await new Promise(r => setTimeout(r, 1700));
    leave();
  } finally {
    server.close();
  }
});

test("приглушение: «замолчал» сразу после «говорит» не оставляет запись, бот может снять говорящего", () => {
  const room = rooms.getOrCreateChannelRoom("777777777777777777", dan);
  const events = [];
  const stop = rooms.addListener(room.id, msg => { const m = JSON.parse(msg); if (m.event === "voice_changed") events.push(m.data); });
  const leave = rooms.addWatcher(room, dan);
  // фраза короче ответа бота: оба события засчитаны по порядку, запись уходит через 1,5 с, а не висит
  rooms.reportSpeaking(room.id, dan, eve.id, true);
  rooms.reportSpeaking(room.id, dan, eve.id, false);
  assert.ok(room.speakers.get(eve.id).until - Date.now() <= 1500);
  // бот: говорящего нет в канале — снимается сразу
  assert.equal(rooms.dropSpeaker(room.id, eve.id), true);
  assert.equal(room.speakers.size, 0);
  assert.deepEqual(events.at(-1), { active: false, speakers: [], talking: [] });
  assert.equal(rooms.dropSpeaker(room.id, eve.id), false);
  // без повторов «говорит» запись живёт до 90 с (переживает троттлинг setInterval ~60 с в скрытом окне Activity)
  rooms.reportSpeaking(room.id, dan, eve.id, true);
  const ttl = room.speakers.get(eve.id).until - Date.now();
  assert.ok(ttl > 60000 && ttl <= 90000);
  rooms.dropSpeaker(room.id, eve.id);
  stop();
  leave();
});

test("приглушение на опросе: GET комнаты (touchWatcher) возвращает право слать /speaking после истечения watcher", async () => {
  const { createApp } = require("../src/app");
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { token } = issueActivityToken(dan.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const room = rooms.getOrCreateChannelRoom("778877887788778877", dan);
    // Без открытого потока и без опроса /speaking отклоняется с 403
    const denied = await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, {
      method: "POST", headers: auth, body: JSON.stringify({ user_id: eve.discord_id, speaking: true })
    });
    assert.equal(denied.status, 403);
    // Опрос комнаты (GET) вызывает touchWatcher → /speaking снова принимается
    const polled = await fetch(`${base}/api/activity/rooms/${room.id}`, { headers: auth });
    assert.equal(polled.status, 200);
    const w = room.watchers.get(dan.id);
    assert.ok(w && w.seen_until - Date.now() > 60000);
    const ok = await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, {
      method: "POST", headers: auth, body: JSON.stringify({ user_id: eve.discord_id, speaking: true })
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).changed, true);
    assert.deepEqual(rooms.getRoomPublicData(room).voice.speakers, [eve.id]);
    // Два окна с одной учётной записью сообщают об одном говорящем.
    const { token: secondToken } = issueActivityToken(dan.id);
    const secondAuth = { ...auth, Authorization: `Bearer ${secondToken}` };
    const repeated = await fetch(`${base}/api/activity/rooms/${room.id}/speaking`, {
      method: "POST", headers: secondAuth, body: JSON.stringify({ user_id: eve.discord_id, speaking: true })
    });
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json()).changed, false);
    const logout = headers => fetch(`${base}/api/auth/discord/activity/logout`, {
      method: "POST", headers, body: JSON.stringify({})
    });
    assert.equal((await logout(auth)).status, 200);
    assert.deepEqual(rooms.getRoomPublicData(room).voice.talking, [eve.id]);
    assert.equal(verifyActivityToken(token), null);

    // One window logged out before its queued stop arrived, so its request lacked a stop list.
    const stop = headers => fetch(base + "/api/activity/rooms/" + room.id + "/speaking", {
      method: "POST", headers, body: JSON.stringify({ user_id: eve.discord_id, speaking: false })
    });
    assert.equal((await stop(auth)).status, 401);
    const stopped = await stop(secondAuth);
    assert.equal(stopped.status, 200);
    assert.equal((await stopped.json()).changed, true);
    assert.deepEqual(rooms.getRoomPublicData(room).voice.talking, []);

    const resumed = await fetch(base + "/api/activity/rooms/" + room.id + "/speaking", {
      method: "POST", headers: secondAuth, body: JSON.stringify({ user_id: eve.discord_id, speaking: true })
    });
    assert.equal(resumed.status, 200);
    assert.deepEqual(rooms.getRoomPublicData(room).voice.talking, [eve.id]);
    assert.equal((await logout(secondAuth)).status, 200);
    assert.deepEqual(rooms.getRoomPublicData(room).voice.talking, []);
    assert.equal(verifyActivityToken(secondToken), null);
    rooms.dropSpeaker(room.id, eve.id);
    clearTimeout(w.expire);
    room.watchers.delete(dan.id);
  } finally {
    server.close();
  }
});

test("ведущего можно передать тому, кто в комнате; передать может только ведущий", () => {
  const room = rooms.getOrCreateChannelRoom("161616161616161616", alice);
  const leaveA = rooms.addWatcher(room, alice);
  const leaveB = rooms.addWatcher(room, bob);
  const leaveC = rooms.addWatcher(room, carol);
  assert.equal(rooms.transferHost(room.id, bob, bob.id).ok, false, "гость не передаёт");
  assert.equal(rooms.transferHost(room.id, alice, "999").ok, false, "нет в комнате");
  assert.equal(rooms.transferHost(room.id, alice, bob.id).ok, true);
  assert.equal(room.host_id, bob.id);
  assert.equal(room.host_name, bob.name);
  assert.equal(rooms.transferHost(room.id, alice, carol.id).ok, false, "бывший ведущий уже не ведущий");
  assert.equal(rooms.transferHost(room.id, bob, bob.id).ok, true, "себе — без ошибки");
  // Передача ведущему с плеером: его устройство становится ведущим устройством
  const joined = rooms.joinRoom(room.id, carol, "pc_carol");
  assert.equal(joined.ok, true);
  assert.equal(rooms.transferHost(room.id, bob, carol.id).ok, true);
  assert.equal(room.host_client_id, "pc_carol");
  assert.equal(rooms.isRoomHost(room, carol, "pc_carol"), true);
  rooms.leaveRoom(room.id, "pc_carol", true);
  leaveA(); leaveB(); leaveC();
});

test("ведущий вышел из пустой комнаты: тот, кто вошёл позже минуты, становится ведущим", () => {
  const room = rooms.getOrCreateChannelRoom("171717171717171717", alice);
  const leaveA = rooms.addWatcher(room, alice);
  leaveA(); // комната пуста, ведущего нет
  assert.equal(room.host_id, alice.id, "ведущий записан, но его нет");
  assert.ok(room.host_absent_since > 0);
  // Вошёл сразу — ведущий ещё не «устарел»
  const leaveB = rooms.addWatcher(room, bob);
  assert.equal(room.host_id, alice.id);
  leaveB();
  // Прошло больше минуты без ведущего — новый человек становится ведущим
  room.host_absent_since = Date.now() - 61 * 1000;
  const leaveC = rooms.addWatcher(room, carol);
  assert.equal(room.host_id, carol.id);
  assert.equal(room.host_absent_since, 0);
  leaveC();
});

test("закрыть комнату может только ведущий: код перестаёт работать, в канале заводится новая", () => {
  const room = rooms.getOrCreateChannelRoom("181818181818181818", alice);
  const leaveA = rooms.addWatcher(room, alice);
  const leaveB = rooms.addWatcher(room, bob);
  assert.equal(rooms.closeRoom(room.id, bob).ok, false);
  assert.ok(rooms.getRoom(room.id));
  assert.equal(rooms.closeRoom(room.id, alice).ok, true);
  assert.equal(rooms.getRoom(room.id), null);
  const fresh = rooms.getOrCreateChannelRoom("181818181818181818", bob);
  assert.notEqual(fresh.id, room.id);
  assert.equal(fresh.host_id, bob.id);
  assert.equal(rooms.closeRoom(room.id, alice).ok, false, "уже закрыта");
  leaveA(); leaveB();
  rooms.closeRoom(fresh.id, bob);
});

test("пустая комната канала удаляется через 5 минут, обычная — тоже через 5", () => {
  const channel = rooms.getOrCreateChannelRoom("191919191919191919", alice);
  const leave = rooms.addWatcher(channel, alice);
  leave();
  const plain = rooms.createRoom(alice);
  assert.match(plain.id, /^\d{6}$/, "код обычной комнаты — шесть цифр");
  rooms.sweepRooms(Date.now() + 4 * 60 * 1000);
  assert.ok(rooms.getRoom(plain.id), "обычная комната ещё ждёт 5 минут");
  rooms.sweepRooms(Date.now() + 6 * 60 * 1000);
  assert.equal(rooms.getRoom(channel.id), null, "канал: через 6 минут уже нет");
  assert.equal(rooms.getRoom(plain.id), null, "обычная: тоже");
});

test("брошенная обычная комната: вошедший по коду через минуту становится ведущим", () => {
  const room = rooms.createRoom(alice, null, "all", "pc_alice");
  // Создатель ещё не открыл поток: комната его
  assert.equal(rooms.joinRoom(room.id, bob, "pc_bob").ok, true);
  assert.equal(room.host_id, alice.id, "комнату создателя до первого входа не усыновляют");
  rooms.leaveRoom(room.id, "pc_bob", true);
  room.empty_since = Date.now() - 2 * 60 * 1000;
  room.host_absent_since = Date.now() - 2 * 60 * 1000;
  assert.equal(rooms.joinRoom(room.id, carol, "pc_carol").ok, true);
  assert.equal(room.host_id, carol.id, "ведущего давно нет — им становится вошедший");
  assert.equal(rooms.isRoomHost(room, carol, "pc_carol"), true);
  rooms.leaveRoom(room.id, "pc_carol", true);
});

test("ручная передача ведущего в обычной комнате", () => {
  const room = rooms.createRoom(alice, null, "all", "pc_alice");
  rooms.joinRoom(room.id, alice, "pc_alice");
  rooms.joinRoom(room.id, bob, "pc_bob");
  assert.equal(rooms.transferHost(room.id, bob, bob.id, "pc_bob").ok, false, "гость не передаёт");
  assert.equal(rooms.transferHost(room.id, alice, bob.id, "pc_alice").ok, true);
  assert.equal(room.host_id, bob.id);
  assert.equal(room.host_client_id, "pc_bob");
  rooms.leaveRoom(room.id, "pc_alice", true);
  rooms.leaveRoom(room.id, "pc_bob", true);
});

test("вход с другого устройства: старое устройство вытеснено, его команды не принимаются", () => {
  const room = rooms.createRoom(alice, null, "all", "pc_old");
  assert.equal(rooms.joinRoom(room.id, alice, "pc_old").ok, true);
  assert.equal(rooms.isDeviceDisplaced(alice, "pc_old"), false);
  rooms.moveAccount(alice, "an_new", room.id);
  assert.equal(rooms.isDeviceDisplaced(alice, "pc_old"), true, "старое устройство вытеснено");
  assert.equal(rooms.isDeviceDisplaced(alice, "an_new"), false, "новое — нет");
  assert.equal(rooms.isDeviceDisplaced(alice, null), false, "старые приложения без client_id не трогаем");
  assert.equal(rooms.joinRoom(room.id, alice, "pc_old").ok, false, "и войти оно уже не может");
  assert.equal(rooms.joinRoom(room.id, alice, "an_new").ok, true);
  rooms.leaveRoom(room.id, "an_new", true);
});

test("Activity stops sending watch activity as soon as a viewer is denied", async t => {
  const { createApp } = require("../src/app");
  const history = require("../src/services/history");
  const host = findOrCreateUser({ id: 39471, username: "Host" });
  const guest = findOrCreateUser({ id: 39472, username: "Guest" });
  const room = rooms.getOrCreateChannelRoom("123456789000039471", host);
  rooms.joinRoom(room.id, host, "pc_watch");
  rooms.handleRoomAction(room.id, host, {
    type: "change_file", file: { key: "39471|Horizon.mkv", name: "Horizon" }
  }, "pc_watch");
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));

  const { token } = issueActivityToken(guest.id);
  const headers = { Authorization: `Bearer ${token}` };
  const address = `http://127.0.0.1:${server.address().port}`;
  const route = `/api/activity/rooms/${room.id}`;
  const response = await fetch(address + route + "/events?invite=1", { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /"event":"init"/);
    guest.role = "denied";
    history.markWatched(host.id, "magnet:39471", { completed: true });
    assert.equal((await reader.read()).done, true);
    assert.equal((await fetch(address + route + "?invite=1", { headers })).status, 401);
  } finally {
    await reader.cancel();
    rooms.closeRoom(room.id, host);
  }
});

test("Activity perf: catalogTiles совпадает с model.groupVersions.shown, включая спец-имена прототипа", () => {
  const releases = [
    release(1, "constructor", "constructor.2020.1080p"),
    release(2, "constructor", "constructor.2020.2160p", "movie", { favorite: true }),
    release(3, "toString", "toString.S01"),
    release(4, "toString", "toString.S02"),
    release(5, "__proto__", "__proto__.2021"),
    release(6, " ", "EmptyTitle.2021"),
    release(7, "Broken", "Broken", "none"),
    release(8, "NotReady", "NotReady.2022", "movie", { ready: false }),
    release(9, "Matrix", "Matrix.1999.1080p"),
    release(10, "Матрица", "Матрица.1999.2160p")
  ];
  const posterOf = it => (it.m.id === 9 || it.m.id === 10) ? "/api/poster/img/matrix.jpg" : null;
  const cmp = (a, b) => a.m.id - b.m.id;
  const expected = model.groupVersions(
    releases.slice().sort((a, b) => Number(b.m.favorite) - Number(a.m.favorite) || cmp(a, b)),
    posterOf,
    catalogKeys
  ).shown.map(it => it.m.id);
  const actual = catalogTiles(releases, posterOf, () => true, cmp).map(it => it.m.id);
  assert.deepEqual(actual, expected);
});

test("Activity perf: libraryRoomSig игнорирует фоновые обновления комнаты, но реагирует на ведущего, опрос и кандидатов", () => {
  const base = {
    id: "123456",
    host_id: "u_1",
    poll: null,
    spin: null,
    candidates: [{ key: "1|a.mkv" }],
    state: { playing: true, pos: 10, waiting: false },
    members: [{ id: "u_1", name: "A", buffering: false }],
    watchers: [{ id: "u_1", name: "A" }],
    watch_activity: { current: null, candidates: [] },
    host_duration_ms: 3600000,
    file: { key: "1|a.mkv", name: "A" }
  };
  const sig = libraryRoomSig(base);
  assert.equal(libraryRoomSig({
    ...base,
    state: { playing: false, pos: 99, waiting: true },
    members: [{ id: "u_1", name: "A", buffering: true }],
    watchers: [{ id: "u_1", name: "A" }, { id: "u_2", name: "B" }],
    watch_activity: { current: { key: "1|a.mkv", viewers: [] }, candidates: [] },
    host_duration_ms: 7200000
  }), sig, "фоновые изменения плеера и участников не должны перестраивать медиатеку");

  assert.notEqual(libraryRoomSig({ ...base, host_id: "u_2" }), sig, "смена ведущего должна обновлять плитки");
  assert.notEqual(libraryRoomSig({ ...base, poll: { ends_at: 1 } }), sig, "старт голосования должен обновлять вкладку");
  assert.notEqual(libraryRoomSig({ ...base, spin: { key: "1|a.mkv" } }), sig, "старт рулетки должен обновлять вкладку");
  assert.notEqual(libraryRoomSig({ ...base, candidates: [{ key: "1|a.mkv" }, { key: "2|b.mkv" }] }), sig, "новый кандидат должен обновлять бейдж");
  assert.notEqual(libraryRoomSig({ ...base, id: "654321" }), sig, "смена кода комнаты должна обновлять шапку");
});

test("Activity perf: порционный рендер, ленивые постеры, кеш SVG и пропуск лишних перерисовок на вкладках медиатеки", async t => {
  class FakeClassList {
    constructor(el) { this.el = el; }
    _set() { return new Set((this.el.className || "").split(/\s+/).filter(Boolean)); }
    add(...cls) { const s = this._set(); cls.forEach(c => s.add(c)); this.el.className = [...s].join(" "); }
    remove(...cls) { const s = this._set(); cls.forEach(c => s.delete(c)); this.el.className = [...s].join(" "); }
    contains(c) { return this._set().has(c); }
  }

  let svgInnerHtmlWrites = 0;
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = Object.create(null);
      this.dataset = Object.create(null);
      this.listeners = Object.create(null);
      this.style = {};
      this.className = "";
      this.id = "";
      this.value = "";
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.hidden = false;
      this.classList = new FakeClassList(this);
      this._text = "";
      this._innerHTML = "";
    }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === doc.body) return true; cur = cur.parentNode; }
      return false;
    }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v == null ? "" : v); }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      if (this.className === "ico") svgInnerHtmlWrites++;
      this._innerHTML = String(v == null ? "" : v);
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attrs[k] = val;
      if (k === "id") this.id = val;
      if (k === "class") this.className = val;
      if (k === "value") this.value = val;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = val;
      }
    }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    click() {
      for (const fn of (this.listeners.click || [])) fn({ target: this, currentTarget: this, preventDefault() {} });
    }
    appendChild(node) {
      if (!node) return node;
      if (node.tagName === "#FRAGMENT") {
        for (const c of node.children.slice()) this.appendChild(c);
        return node;
      }
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.push(node);
      return node;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
    replaceWith(node) {
      if (!this.parentNode) return;
      const p = this.parentNode, i = p.children.indexOf(this);
      this.parentNode = null;
      if (node.parentNode) node.remove();
      node.parentNode = p;
      p.children[i] = node;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) if (n) this.appendChild(n);
    }
    cloneNode() {
      const copy = new FakeElement(this.tagName);
      copy.className = this.className;
      copy.id = this.id;
      copy._text = this._text;
      copy._innerHTML = this._innerHTML; // прямое копирование, без вызова сеттера innerHTML
      Object.assign(copy.attrs, this.attrs);
      Object.assign(copy.dataset, this.dataset);
      return copy;
    }
    focus() { doc.activeElement = this; }
    setSelectionRange() {}
    matches() { return false; }
    _walk(pred, out = []) {
      for (const c of this.children) {
        if (pred(c)) out.push(c);
        c._walk(pred, out);
      }
      return out;
    }
    querySelectorAll(sel) {
      if (sel === ".tile") return this._walk(c => c.classList.contains("tile"));
      if (sel === ".tiles") return this._walk(c => c.classList.contains("tiles"));
      if (sel === ".tiles-sentinel") return this._walk(c => c.classList.contains("tiles-sentinel"));
      if (sel === ".poster") return this._walk(c => c.classList.contains("poster"));
      if (sel === ".tabs .tab.on") return this._walk(c => c.classList.contains("tab") && c.classList.contains("on"));
      if (sel === ".sheet") return this._walk(c => c.classList.contains("sheet"));
      if (sel === ".scrim") return this._walk(c => c.classList.contains("scrim"));
      if (sel.startsWith('[data-section="')) {
        const name = sel.slice(15, -2);
        return this._walk(c => c.dataset.section === name);
      }
      return [];
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const appEl = new FakeElement("div");
  appEl.id = "app";
  const toastEl = new FakeElement("div");
  toastEl.id = "toast";
  const bootLineEl = new FakeElement("div");
  bootLineEl.id = "boot-line";
  const bodyEl = new FakeElement("body");
  bodyEl.appendChild(appEl);
  bodyEl.appendChild(toastEl);
  appEl.appendChild(bootLineEl);

  const doc = {
    body: bodyEl,
    activeElement: null,
    createElement: tag => new FakeElement(tag),
    createTextNode: text => { const el = new FakeElement("#TEXT"); el._text = String(text); return el; },
    createDocumentFragment: () => new FakeElement("#FRAGMENT"),
    getElementById: id => bodyEl._walk(c => c.id === id)[0] || null,
    querySelector: sel => bodyEl.querySelector(sel),
    addEventListener() {}
  };

  const observers = [];
  class FakeIntersectionObserver {
    constructor(cb, opts) {
      this.cb = cb;
      this.opts = opts;
      this.targets = new Set();
      this.disconnected = false;
      observers.push(this);
    }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() { this.targets.clear(); this.disconnected = true; }
    trigger(el) { this.cb([{ target: el, isIntersecting: true }]); }
  }

  const timers = new Set();
  const intervals = new Set();
  t.after(() => {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  });

  const magnets = Array.from({ length: 85 }, (_, i) => ({
    id: i + 1,
    name: `Movie ${i + 1} (${2000 + (i % 25)}) 1080p`,
    status: "Ready",
    statusCode: 4,
    size: 2_000_000_000,
    downloaded: 2_000_000_000,
    mine: i < 40,
    favorite: false,
    files: [{ name: `Movie.${i + 1}.mkv`, path: `Movie.${i + 1}.mkv`, size: 2_000_000_000 }]
  }));

  let posterApiCalls = 0;
  let roomData = {
    id: "123456",
    host_id: "u_1",
    host_name: "Host",
    host_duration_ms: 3600000,
    file: null,
    state: { playing: false, pos: 0, waiting: false, anchor_server_ms: Date.now() },
    members: [],
    watchers: [{ id: "u_1", name: "Host", avatar: null }],
    candidates: [],
    poll: null,
    spin: null
  };

  let pushSse = null;
  const fakeFetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith("activity/ru.json")) return { ok: true, status: 200, json: async () => ({}) };
    if (u.startsWith("api/activity/config")) return { ok: true, status: 200, json: async () => ({ client_id: "123", enabled: true }) };
    if (u.startsWith("api/auth/discord/activity")) {
      return { ok: true, status: 200, json: async () => ({ token: "tok", user: { id: "u_1", name: "Host" } }) };
    }
    if (u.startsWith("api/activity/room") && !u.includes("/events")) {
      return { ok: true, status: 200, json: async () => ({ room: roomData, server_time: Date.now(), me: { id: "u_1", name: "Host" } }) };
    }
    if (u.includes("/events")) {
      return {
        ok: true,
        status: 200,
        body: {
          getReader() {
            return {
              read() {
                return new Promise(resolve => {
                  pushSse = obj => resolve({ done: false, value: new TextEncoder().encode(`data:${JSON.stringify(obj)}\n\n`) });
                });
              }
            };
          }
        }
      };
    }
    if (u.startsWith("api/activity/voice-duck")) return { ok: true, status: 200, json: async () => ({ voice_duck: null }) };
    if (u.startsWith("api/library")) return { ok: true, status: 200, json: async () => ({ magnets }) };
    if (u.startsWith("api/poster/img/")) return { ok: true, status: 200, blob: async () => ({ size: 10 }) };
    if (u.startsWith("api/poster?")) {
      const n = ++posterApiCalls;
      return { ok: true, status: 200, json: async () => ({ poster: `/api/poster/img/${n}.jpg`, rating: 7.5 }) };
    }
    if (u.startsWith("api/shelf")) {
      const body = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ ok: true, ids: body.ids }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    Error,
    Promise,
    Intl,
    TextDecoder,
    AbortController,
    encodeURIComponent,
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL() {} },
    localStorage: { getItem: () => null, setItem() {} },
    IntersectionObserver: FakeIntersectionObserver,
    fetch: fakeFetch,
    document: doc,
    requestAnimationFrame: fn => { const id = setTimeout(fn, 0); timers.add(id); return id; },
    setTimeout: (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout: id => { timers.delete(id); clearTimeout(id); },
    setInterval: (fn, ms) => { const id = setInterval(fn, Math.max(ms || 1000, 10000)); intervals.add(id); return id; },
    clearInterval: id => { intervals.delete(id); clearInterval(id); },
    scrollTo() {}
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.SM = { model, searchcore: {} };
  sandbox.SMDiscord = {
    inDiscord: true,
    info: { channelId: "111", customId: "" },
    start: async () => {},
    authorize: async () => ({ code: "c" }),
    authenticate: async () => {},
    setActivity: async () => {},
    subscribe: async () => {},
    onClose() {}
  };
  sandbox.SMRecap = {
    create: () => ({
      refreshLabels() {},
      addEntry: el => el,
      settingsButton: () => new FakeElement("button"),
      setSession() {}
    }),
    headers: () => ({})
  };

  const src = fs.readFileSync(path.join(__dirname, "..", "public", "activity", "activity.js"), "utf8");
  vm.runInNewContext(src, sandbox, { filename: "activity.js" });

  // Ждём завершения асинхронного boot() + loadLibrary()
  for (let i = 0; i < 20 && !appEl.querySelector('[data-section="library"]'); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const libTab = appEl.querySelector('[data-section="library"]');
  assert.ok(libTab, "вкладка «Поиск» должна отрендериться после запуска");

  // 1. Переключение на «Поиск»: рендерится первая порция (30 из 85), а не все 85 сразу
  const posterObserver = observers[0];
  libTab.click();
  const assertCurrentPosters = () => {
    assert.deepEqual(posterObserver.targets, new Set(appEl.querySelectorAll(".poster")));
  };
  assert.equal(appEl.querySelectorAll(".tile").length, 30, "при переключении на Поиск рендерится только первая порция (30 плиток)");
  const sentinel = appEl.querySelector(".tiles-sentinel");
  assert.ok(sentinel, "должен быть маркер догрузки .tiles-sentinel");
  assertCurrentPosters();

  // 2. Кеш SVG-иконок: на 30 плиток с 2-3 иконками каждая innerHTML не растёт линейно
  const svgWritesAfter30 = svgInnerHtmlWrites;
  const gridObserver = observers[observers.length - 1];
  gridObserver.trigger(sentinel);
  assert.equal(appEl.querySelectorAll(".tile").length, 60, "после прокрутки до маркера догружаются следующие 30 плиток");
  assert.equal(svgInnerHtmlWrites, svgWritesAfter30, "повторный рендер плиток клонирует SVG-шаблоны без innerHTML");

  gridObserver.trigger(sentinel);
  assert.equal(appEl.querySelectorAll(".tile").length, 85, "последняя порция догружает оставшиеся плитки");
  assert.equal(appEl.querySelector(".tiles-sentinel"), null, "маркер удаляется после полной загрузки списка");
  assert.equal(gridObserver.disconnected, true, "наблюдатель отключается после полной загрузки");

  // 3. Переключение на «Моя медиатека»: снова порция 30 из 40
  const libraryPosters = [...posterObserver.targets];
  appEl.querySelector('[data-section="mine"]').click();
  const mineGridBefore = appEl.querySelector(".tiles");
  assert.equal(appEl.querySelectorAll(".tile").length, 30, "в Моей медиатеке сначала рендерится 30 из 40 плиток");
  assertCurrentPosters();
  assert.ok(libraryPosters.every(el => !el.isConnected && !el._posterJob));
  const mineObserver = observers[observers.length - 1];

  // 4. Фоновое событие комнаты (state_changed / watch_activity) НЕ перестраивает сетку медиатеки
  assert.ok(pushSse, "SSE поток должен быть открыт");
  roomData = { ...roomData, state: { ...roomData.state, playing: true, pos: 42 } };
  pushSse({ event: "state_changed", data: roomData });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(appEl.querySelector(".tiles"), mineGridBefore, "state_changed не должен перестраивать DOM-сетку на вкладке медиатеки");

  pushSse({ event: "watch_activity", data: { current: null, candidates: [] } });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(appEl.querySelector(".tiles"), mineGridBefore, "watch_activity не должен перестраивать DOM-сетку на вкладке медиатеки");

  // 5. Важное событие (смена ведущего) ОБЯЗАНО перерисовать вкладку
  roomData = { ...roomData, host_id: "u_2" };
  pushSse({ event: "state_changed", data: roomData });
  await new Promise(r => setTimeout(r, 15));
  assert.notEqual(appEl.querySelector(".tiles"), mineGridBefore, "смена ведущего должна перерисовывать плитки");
  assert.equal(mineObserver.disconnected, true, "предыдущий IntersectionObserver сетки отключается при перерисовке");

  // 6. Догрузка оставшихся 10 плиток в Моей медиатеке
  const mineObserver2 = observers[observers.length - 1];
  mineObserver2.trigger(appEl.querySelector(".tiles-sentinel"));
  assert.equal(appEl.querySelectorAll(".tile").length, 40, "все 40 плиток Моей медиатеки догружаются по скроллу");

  appEl.querySelector('[data-section="library"]').click();
  const input = doc.getElementById("q");
  const oldPosters = [...posterObserver.targets];
  const oldSentinel = appEl.querySelector(".tiles-sentinel");
  const oldObserver = observers.at(-1);
  input.value = "Movie 85";
  input.listeners.input[0]({ target: input });
  await new Promise(r => setTimeout(r, 220));
  assert.equal(doc.getElementById("q"), input, "поиск заменяет только результаты");
  assert.equal(appEl.querySelectorAll(".tile").length, 1);
  assert.equal(oldObserver.disconnected, true);
  oldObserver.trigger(oldSentinel);
  assertCurrentPosters();
  assert.ok(oldPosters.every(el => !el.isConnected && !el._posterJob));
});

test("Activity: «Мои загрузки» — разбор состояний, имён, сводки и прав действий", () => {
  assert.equal(usableDownloadName("Magnet 42"), "");
  assert.equal(usableDownloadName("без названия"), "");
  assert.equal(usableDownloadName("a".repeat(40)), "");
  assert.equal(usableDownloadName("  Dune.2021.1080p.WEB-DL.mkv  "), "Dune.2021.1080p.WEB-DL.mkv");

  assert.equal(downloadStateOf({ statusCode: 0 }), "queued");
  assert.equal(downloadStateOf({ statusCode: 1, seeders: 0, downloadSpeed: 0 }), "searching");
  assert.equal(downloadStateOf({ statusCode: 1, seeders: null, downloadSpeed: null }), "active");
  assert.equal(downloadStateOf({ statusCode: 1, seeders: 5, downloadSpeed: 1024 }), "active");
  assert.equal(downloadStateOf({ statusCode: 2 }), "finishing");
  assert.equal(downloadStateOf({ statusCode: 3 }), "finishing");
  assert.equal(downloadStateOf({ statusCode: 15 }), "noSeeds");
  assert.equal(downloadStateOf({ statusCode: 7 }), "failed");

  const activeRow = buildDownloadRow({
    id: 101,
    name: "Dune.2021.1080p.WEB-DL.mkv",
    statusCode: 1,
    size: 4 * 1024 * 1024 * 1024,
    downloaded: 1024 * 1024 * 1024,
    downloadSpeed: 10 * 1024 * 1024,
    seeders: 12,
    canManage: true
  }, { parseRelease: searchcore.parse });
  assert.equal(activeRow.state, "active");
  assert.equal(activeRow.percent, 25);
  assert.equal(activeRow.subtitle, "2021 · 1080p · WEB-DL");
  assert.equal(activeRow.failed, false);
  assert.equal(activeRow.canRetry, false);
  assert.equal(activeRow.canCancel, true);
  assert.match(activeRow.detail, /\/с · ≈ \d+ мин$/);

  const noSeedsRow = buildDownloadRow({
    id: 102,
    name: "Magnet 102",
    submittedName: "Matrix.1999.BDRip.mkv",
    statusCode: 15,
    size: 2 * 1024 * 1024 * 1024,
    downloaded: 512 * 1024 * 1024,
    canManage: true
  }, { parseRelease: searchcore.parse });
  assert.equal(noSeedsRow.state, "noSeeds");
  assert.equal(noSeedsRow.name, "Matrix.1999.BDRip.mkv");
  assert.equal(noSeedsRow.failed, true);
  assert.equal(noSeedsRow.canRetry, true);
  assert.equal(noSeedsRow.hasPartial, true);
  assert.match(noSeedsRow.detail, /Передача остановилась/);

  const nonRetryable = buildDownloadRow({ id: 103, name: "Broken.mkv", statusCode: 8, canManage: true });
  assert.equal(nonRetryable.canRetry, false);
  const notOwner = buildDownloadRow({ id: 104, name: "Other.mkv", statusCode: 15, canManage: false });
  assert.equal(notOwner.canRetry, false);
  assert.equal(notOwner.canCancel, true);
  const legacyRow = buildDownloadRow({ id: 105, name: "Old.mkv", statusCode: 15, canManage: true }, { legacy: true });
  assert.equal(legacyRow.canRetry, false);
  assert.equal(legacyRow.canCancel, false);

  assert.equal(downloadsSummary([activeRow, noSeedsRow, nonRetryable]), "1 в загрузке · 1 без сидов · 1 с ошибкой");
});

test("Activity: вкладка «Мои загрузки» отображает очередь, повторяет, отменяет и ищет другую раздачу", async t => {
  const timers = new Set();
  const intervals = new Set();
  let appRenders = 0;
  t.after(() => {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  });

  function makeEl(tag) {
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      children: [],
      attributes: new Map(),
      listeners: new Map(),
      style: { setProperty() {} },
      className: "",
      dataset: {},
      textContent: "",
      value: "",
      hidden: false,
      disabled: false,
      open: false,
      isConnected: true,
      classList: {
        add(...cls) {
          const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          el.className = [...set].join(" ");
        },
        remove(...cls) {
          const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          el.className = [...set].join(" ");
        },
        contains(c) { return (el.className || "").split(/\s+/).includes(c); }
      },
      setAttribute(k, v) {
        el.attributes.set(k, String(v));
        if (k === "id") el.id = String(v);
        if (k === "disabled") el.disabled = true;
        if (k.startsWith("data-")) el.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
      },
      getAttribute(k) { return el.attributes.has(k) ? el.attributes.get(k) : null; },
      removeAttribute(k) { el.attributes.delete(k); },
      addEventListener(ev, fn) {
        if (!el.listeners.has(ev)) el.listeners.set(ev, []);
        el.listeners.get(ev).push(fn);
      },
      appendChild(child) {
        if (!child) return child;
        if (typeof child === "object") child.parentNode = el;
        el.children.push(child);
        return child;
      },
      replaceChildren(...nodes) {
        if (el.id === "app") appRenders++;
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      },
      showModal() { el.open = true; },
      close() {
        el.open = false;
        for (const fn of el.listeners.get("close") || []) fn({ target: el, currentTarget: el });
      },
      click() {
        if (el.disabled) return;
        for (const fn of el.listeners.get("click") || []) fn({ target: el, currentTarget: el, preventDefault() {} });
      },
      cloneNode() {
        const c = makeEl(el.tagName);
        c.className = el.className;
        return c;
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = node => {
          for (const ch of node.children || []) {
            if (!ch || typeof ch !== "object") continue;
            let match = false;
            if (sel.startsWith(".")) match = ch.classList.contains(sel.slice(1));
            else if (sel.startsWith("[data-section=")) match = ch.getAttribute("data-section") === sel.slice(14, -1).replace(/^"|"$/g, "");
            else match = ch.tagName.toLowerCase() === sel.toLowerCase();
            if (match) out.push(ch);
            walk(ch);
          }
        };
        walk(el);
        return out;
      },
      fullText() {
        let out = el.textContent || "";
        for (const ch of el.children) {
          if (typeof ch === "string") out += ch;
          else if (ch && typeof ch.fullText === "function") out += " " + ch.fullText();
        }
        return out.trim();
      }
    };
    return el;
  }

  const appEl = makeEl("div");
  appEl.id = "app";
  const toastEl = makeEl("div");
  toastEl.id = "toast";
  const bodyEl = makeEl("body");
  bodyEl.appendChild(appEl);
  bodyEl.appendChild(toastEl);

  const doc = {
    body: bodyEl,
    hidden: false,
    activeElement: null,
    createElement: tag => makeEl(tag),
    createTextNode: text => String(text),
    createDocumentFragment: () => makeEl("#frag"),
    getElementById: id => (id === "app" ? appEl : id === "toast" ? toastEl : null),
    querySelector: sel => bodyEl.querySelector(sel),
    querySelectorAll: sel => bodyEl.querySelectorAll(sel),
    addEventListener() {}
  };

  let downloadsData = [
    {
      id: 201,
      name: "Interstellar.2014.1080p.WEB-DL.mkv",
      statusCode: 1,
      status: "Downloading",
      size: 4 * 1024 * 1024 * 1024,
      downloaded: 2 * 1024 * 1024 * 1024,
      downloadSpeed: 8 * 1024 * 1024,
      seeders: 10,
      canManage: true
    },
    {
      id: 202,
      name: "Matrix.1999.1080p.BDRip.mkv",
      statusCode: 15,
      status: "No peers",
      size: 2 * 1024 * 1024 * 1024,
      downloaded: 0,
      downloadSpeed: 0,
      seeders: 0,
      canManage: true
    }
  ];
  const calls = [];
  let releaseDownloads;
  const initialDownloads = new Promise(resolve => { releaseDownloads = resolve; });
  let firstPoll = true;
  let activePoll;
  let refreshLibrary;
  let legacy = false;
  let holdNextPoll = false;
  let releaseStalePoll;
  const collection = {
    id: 303, name: "Dune Collection", statusCode: 4, files: [
      {
        name: "Dune.1984.mkv", path: "Dune.1984.mkv", size: 2_000_000_000,
        meta: { title: "Дюна", source: "ai", posterQueries: ["Dune (1984)", "Дюна (1984)"] }
      },
      { name: "Dune.2021.mkv", path: "Dune.2021.mkv", size: 2_000_000_000 }
    ]
  };
  let magnets = [collection];
  const roomData = {
    id: "654321",
    channel: true,
    host_id: "u_1",
    host_name: "Host",
    file: { key: "303|Dune.1984.mkv", name: "Dune" },
    state: { playing: false, pos: 0, waiting: false, anchor_server_ms: Date.now() },
    members: [],
    watchers: [{ id: "u_1", name: "Host", avatar: null }],
    candidates: [],
    poll: null,
    spin: null
  };

  const fakeFetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ method: opts.method || "GET", url: u });
    if (u.startsWith("activity/ru.json")) return { ok: true, status: 200, json: async () => ({}) };
    if (u.startsWith("api/activity/config")) return { ok: true, status: 200, json: async () => ({ client_id: "123", enabled: true }) };
    if (u.startsWith("api/auth/discord/activity")) return { ok: true, status: 200, json: async () => ({ token: "tok", user: { id: "u_1", name: "Host" } }) };
    if (u.startsWith("api/activity/room") && !u.includes("/events")) {
      return { ok: true, status: 200, json: async () => ({ room: roomData, server_time: Date.now(), me: { id: "u_1", name: "Host" } }) };
    }
    if (u.includes("/events")) {
      return { ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise(() => {}) }) } };
    }
    if (u.startsWith("api/activity/voice-duck")) return { ok: true, status: 200, json: async () => ({ voice_duck: null }) };
    if (u === "api/library") return { ok: true, status: 200, json: async () => ({ magnets }) };
    if (u === "api/downloads") {
      if (legacy) return { ok: false, status: 404, json: async () => ({}) };
      if (firstPoll) {
        firstPoll = false;
        await initialDownloads;
      }
      const snapshot = downloadsData.slice();
      if (holdNextPoll) {
        holdNextPoll = false;
        await new Promise(resolve => { releaseStalePoll = resolve; });
      }
      return { ok: true, status: 200, json: async () => ({ downloads: snapshot }) };
    }
    if (u === "api/downloads/202/retry") return { ok: true, status: 200, json: async () => ({ ok: true, id: 202 }) };
    if (u === "api/downloads/202/cancel") {
      downloadsData = downloadsData.filter(d => d.id !== 202);
      return { ok: true, status: 200, json: async () => ({ ok: true, id: 202 }) };
    }
    if (u.startsWith("api/search?")) return { ok: true, status: 200, json: async () => ({
      results: [{ id: "replacement", title: "Matrix.1999.1080p.BDRip.mkv", provider: "Tracker", seeders: 20 }]
    }) };
    if (u === "api/search/add") {
      downloadsData = downloadsData.map(d => d.id === 202 ? { ...d, statusCode: 1, seeders: 20 } : d);
      return { ok: true, status: 200, json: async () => ({ id: 202, ready: false }) };
    }
    if (u.includes("/rutracker/search") || u.includes("/kinozal/search")) return { ok: true, status: 200, json: async () => ({ ok: false, error: "no pc" }) };
    if (u.startsWith("api/poster?")) {
      const q = new URL(u, "http://localhost").searchParams.get("q");
      const data = q === "Дюна (1984)" ? { poster: "/api/poster/img/w500/dune.jpg", year: "1984" } : { poster: null };
      return { ok: true, status: 200, json: async () => data };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const sandbox = {
    console, Date, Math, JSON, Number, String, Array, Object, Map, Set, RegExp, Error, Promise, Intl, TextDecoder, AbortController, encodeURIComponent,
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL() {} },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: fakeFetch,
    document: doc,
    requestAnimationFrame: fn => { const id = setTimeout(fn, 0); timers.add(id); return id; },
    setTimeout: (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout: id => { timers.delete(id); clearTimeout(id); },
    setInterval: (fn, ms) => {
      if (ms === 5000 && fn.name === "refresh") activePoll = fn;
      if (ms === 5 * 60 * 1000) refreshLibrary = fn;
      const id = setInterval(fn, Math.max(ms || 1000, 60000));
      intervals.add(id);
      return id;
    },
    clearInterval: id => { intervals.delete(id); clearInterval(id); },
    scrollTo() {}
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.SM = { model, searchcore };
  sandbox.SMDiscord = {
    inDiscord: true,
    info: { channelId: "111", customId: "" },
    start: async () => {},
    authorize: async () => ({ code: "c" }),
    authenticate: async () => {},
    setActivity: async () => {},
    subscribe: async () => {},
    onClose() {}
  };
  sandbox.SMRecap = {
    create: () => ({
      refreshLabels() {},
      addEntry: el => el,
      settingsButton: () => makeEl("button"),
      setSession() {}
    }),
    headers: () => ({})
  };

  const src = fs.readFileSync(path.join(__dirname, "..", "public", "activity", "activity.js"), "utf8");
  vm.runInNewContext(src, sandbox, { filename: "activity.js" });

  for (let i = 0; i < 30 && !calls.some(c => c.url === "api/downloads"); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const dlTab = appEl.querySelector('[data-section="downloads"]');
  assert.ok(dlTab, "вкладка «Мои загрузки» должна быть в навигации");
  const partLookups = calls.map(c => new URL(c.url, "http://localhost"))
    .filter(url => url.pathname === "/api/poster" && url.searchParams.get("part") === "1");
  assert.deepEqual(partLookups.map(url => [url.searchParams.get("q"), url.searchParams.get("magnetId")]), [
    ["Dune (1984)", null], ["Дюна (1984)", null]
  ]);

  dlTab.click();
  assert.equal(typeof activePoll, "function");
  activePoll();
  activePoll();
  assert.equal(calls.filter(c => c.url === "api/downloads").length, 1);
  releaseDownloads();
  await new Promise(r => setImmediate(r));
  assert.equal(calls.filter(c => c.url === "api/downloads").length, 1, "медленный ответ применяется без повторного запроса");
  assert.equal(appEl.querySelector('[data-section="downloads"]')?.querySelector(".badge")?.textContent, "2");
  assert.equal(appEl.querySelector(".dl-summary")?.textContent, "1 в загрузке · 1 без сидов");
  const cards = appEl.querySelectorAll(".dl-card");
  assert.equal(cards.length, 2, "должны отображаться обе карточки загрузок");
  assert.equal(cards[0].classList.contains("problem"), true, "карточка с большим id (202, без сидов) идёт первой и помечена как проблемная");

  const retryBtn = cards[0].querySelectorAll("button").find(b => b.fullText().includes("Повторить поиск"));
  assert.ok(retryBtn, "у раздачи без сидов должна быть кнопка «Повторить поиск»");
  retryBtn.click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(calls.some(c => c.method === "POST" && c.url === "api/downloads/202/retry"), "кнопка «Повторить поиск» отправляет POST /api/downloads/202/retry");

  const altBtn = appEl.querySelectorAll(".dl-card")[0].querySelectorAll("button").find(b => b.fullText().includes("Найти другую раздачу"));
  assert.ok(altBtn, "у проблемной раздачи должна быть кнопка «Найти другую раздачу»");
  altBtn.click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(calls.some(c => c.url.startsWith("api/search?q=")), "«Найти другую раздачу» запускает поиск на трекерах");

  holdNextPoll = true;
  activePoll();
  assert.equal(typeof releaseStalePoll, "function");
  const addButton = appEl.querySelector(".hit").querySelectorAll("button")
    .find(b => b.fullText().includes("Предложить"));
  assert.ok(addButton);
  addButton.click();
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c.method === "POST" && c.url === "api/search/add"));
  appEl.querySelector('[data-section="downloads"]').click();
  assert.equal(appEl.querySelectorAll(".dl-card")[0].classList.contains("problem"), false);
  const oldPollCount = calls.filter(c => c.url === "api/downloads").length;
  holdNextPoll = true;
  releaseStalePoll();
  await new Promise(r => setImmediate(r));
  assert.equal(calls.filter(c => c.url === "api/downloads").length, oldPollCount + 1);
  assert.equal(appEl.querySelectorAll(".dl-card")[0].classList.contains("problem"), false);
  releaseStalePoll();
  await new Promise(r => setImmediate(r));
  const cancelBtn = appEl.querySelectorAll(".dl-card")[0].querySelectorAll("button").find(b => b.fullText() === "Отменить");
  assert.ok(cancelBtn);
  cancelBtn.click();
  const dialog = bodyEl.querySelector(".dl-confirm-dialog");
  assert.ok(dialog && dialog.open, "кнопка «Отменить» открывает диалог подтверждения");
  const confirmBtn = dialog.querySelectorAll("button").find(b => b.fullText() === "Отменить загрузку");
  assert.ok(confirmBtn);
  const libraryGets = () => calls.filter(c => c.method === "GET" && c.url === "api/library").length;
  const beforeCancel = libraryGets();
  confirmBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(calls.some(c => c.method === "POST" && c.url === "api/downloads/202/cancel"), "подтверждение отправляет POST /api/downloads/202/cancel");
  assert.equal(appEl.querySelectorAll(".dl-card").length, 1, "отменённая загрузка исчезает из списка");
  assert.equal(appEl.querySelector('[data-section="downloads"]')?.querySelector(".badge")?.textContent, "1", "счётчик на вкладке уменьшается до 1");
  assert.equal(libraryGets(), beforeCancel, "отмена загрузки не запрашивает медиатеку");

  const beforeCompletion = libraryGets();
  magnets = [...magnets, {
    id: 201, name: "Interstellar.2014.mkv", statusCode: 4,
    files: [{ path: "Interstellar.2014.mkv", size: 4_000_000_000 }]
  }];
  refreshLibrary();
  await new Promise(r => setImmediate(r));
  assert.equal(appEl.querySelectorAll(".dl-card").length, 0, "готовая раздача исчезает из очереди");
  assert.equal(libraryGets(), beforeCompletion + 1, "обновление медиатеки уже нашло готовую раздачу");

  legacy = true;
  magnets = [...magnets, { id: 204, name: "Legacy.mkv", statusCode: 1, mine: true, files: [] }];
  activePoll();
  await new Promise(r => setImmediate(r));
  assert.equal(appEl.querySelectorAll(".dl-card").length, 1);
  appEl.querySelector('[data-section="now"]').click();
  const beforeLegacyTab = appRenders;
  appEl.querySelector('[data-section="downloads"]').click();
  assert.equal(appRenders, beforeLegacyTab + 1, "legacy-очередь отображается за одну перестройку #app");
  assert.equal(appEl.querySelectorAll(".dl-card").length, 1);
});

async function setupActivityLibrary(t) {
  const timers = new Set();
  const intervals = new Set();
  let appRenders = 0;
  t.after(() => {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  });

  function makeEl(tag) {
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      children: [],
      parentNode: null,
      attributes: new Map(),
      listeners: new Map(),
      style: { setProperty() {} },
      className: "",
      id: "",
      dataset: {},
      textContent: "",
      value: "",
      hidden: false,
      disabled: false,
      isConnected: true,
      classList: {
        add(...cls) {
          const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          el.className = [...set].join(" ");
        },
        remove(...cls) {
          const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          el.className = [...set].join(" ");
        },
        contains(c) { return (el.className || "").split(/\s+/).includes(c); }
      },
      setAttribute(k, v) {
        el.attributes.set(k, String(v));
        if (k === "id") el.id = String(v);
        if (k === "class") el.className = String(v);
        if (k === "value") el.value = String(v);
        if (k.startsWith("data-")) el.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
      },
      getAttribute(k) { return el.attributes.has(k) ? el.attributes.get(k) : null; },
      removeAttribute(k) { el.attributes.delete(k); },
      addEventListener(ev, fn) {
        if (!el.listeners.has(ev)) el.listeners.set(ev, []);
        el.listeners.get(ev).push(fn);
      },
      appendChild(child) {
        if (!child) return child;
        if (typeof child === "object") {
          if (child.parentNode) child.remove();
          child.parentNode = el;
        }
        el.children.push(child);
        return child;
      },
      replaceWith(node) {
        if (!el.parentNode) return;
        const p = el.parentNode, i = p.children.indexOf(el);
        el.parentNode = null;
        if (node.parentNode) node.remove();
        node.parentNode = p;
        p.children[i] = node;
      },
      replaceChildren(...nodes) {
        if (el.id === "app") appRenders++;
        for (const c of el.children) if (typeof c === "object") c.parentNode = null;
        el.children = [];
        for (const n of nodes) if (n) el.appendChild(n);
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      },
      focus() { doc.activeElement = el; },
      setSelectionRange() {},
      matches() { return false; },
      click() {
        if (el.disabled) return;
        for (const fn of el.listeners.get("click") || []) fn({ target: el, currentTarget: el, preventDefault() {} });
      },
      cloneNode() {
        const c = makeEl(el.tagName);
        c.className = el.className;
        return c;
      },
      _walk(pred, out = []) {
        for (const ch of el.children) {
          if (!ch || typeof ch !== "object") continue;
          if (pred(ch)) out.push(ch);
          ch._walk(pred, out);
        }
        return out;
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        if (sel.startsWith(".")) return el._walk(c => c.classList.contains(sel.slice(1)));
        if (sel.startsWith("[data-section=")) {
          const val = sel.slice(14, -1).replace(/^"|"$/g, "");
          return el._walk(c => c.getAttribute("data-section") === val);
        }
        return el._walk(c => c.tagName.toLowerCase() === sel.toLowerCase());
      },
      fullText() {
        let out = el.textContent || "";
        for (const ch of el.children) {
          if (typeof ch === "string") out += ch;
          else if (ch && typeof ch.fullText === "function") out += " " + ch.fullText();
        }
        return out.trim();
      }
    };
    return el;
  }

  const appEl = makeEl("div");
  appEl.id = "app";
  const toastEl = makeEl("div");
  toastEl.id = "toast";
  const bodyEl = makeEl("body");
  bodyEl.appendChild(appEl);
  bodyEl.appendChild(toastEl);

  const doc = {
    body: bodyEl,
    hidden: false,
    activeElement: null,
    createElement: tag => makeEl(tag),
    createTextNode: text => String(text),
    createDocumentFragment: () => makeEl("#frag"),
    getElementById: id => bodyEl._walk(c => c.id === id)[0] || null,
    querySelector: sel => bodyEl.querySelector(sel),
    querySelectorAll: sel => bodyEl.querySelectorAll(sel),
    addEventListener() {}
  };

  let magnets = [
    { id: 1, name: "Alpha.2020.1080p.mkv", statusCode: 4, files: [{ path: "Alpha.2020.mkv", size: 2_000_000_000 }] }
  ];
  let roomData = {
    id: "777888",
    host_id: "u_1",
    host_name: "Host",
    host_duration_ms: 3600000,
    file: null,
    state: { playing: false, pos: 0, waiting: false, anchor_server_ms: Date.now() },
    members: [],
    watchers: [{ id: "u_1", name: "Host", avatar: null }],
    candidates: [],
    poll: null,
    spin: null
  };
  let libraryCalls = 0;
  let activeLibrary = 0;
  let maxConcurrentLibrary = 0;
  let holdLibrary = null;
  let libraryError = false;
  let serverRev = 5;
  let pushSse = null;
  let endSse = null;

  const fakeFetch = async url => {
    const u = String(url);
    if (u.startsWith("activity/ru.json")) return { ok: true, status: 200, json: async () => ({}) };
    if (u.startsWith("api/activity/config")) return { ok: true, status: 200, json: async () => ({ client_id: "123", enabled: true }) };
    if (u.startsWith("api/auth/discord/activity")) return { ok: true, status: 200, json: async () => ({ token: "tok", user: { id: "u_1", name: "Host" } }) };
    if (u.startsWith("api/activity/room") && !u.includes("/events")) {
      return { ok: true, status: 200, json: async () => ({ room: roomData, server_time: Date.now(), library_rev: serverRev, me: { id: "u_1", name: "Host" } }) };
    }
    if (u.includes("/events")) {
      return {
        ok: true,
        status: 200,
        body: {
          getReader() {
            return {
              read() {
                return new Promise(resolve => {
                  endSse = () => resolve({ done: true });
                  pushSse = (...events) => resolve({
                    done: false,
                    value: new TextEncoder().encode(events.map(obj => `data:${JSON.stringify(obj)}\n\n`).join(""))
                  });
                });
              }
            };
          }
        }
      };
    }
    if (u.startsWith("api/activity/voice-duck")) return { ok: true, status: 200, json: async () => ({ voice_duck: null }) };
    if (u === "api/library") {
      libraryCalls++;
      activeLibrary++;
      maxConcurrentLibrary = Math.max(maxConcurrentLibrary, activeLibrary);
      if (holdLibrary) await holdLibrary();
      activeLibrary--;
      if (libraryError) return { ok: false, status: 502, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ magnets }) };
    }
    if (u.startsWith("api/downloads")) return { ok: true, status: 200, json: async () => ({ downloads: [] }) };
    if (u.startsWith("api/poster?")) return { ok: true, status: 200, json: async () => ({ poster: null }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const sandbox = {
    console, Date, Math, JSON, Number, String, Array, Object, Map, Set, RegExp, Error, Promise, Intl, TextDecoder, AbortController, encodeURIComponent,
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL() {} },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: fakeFetch,
    document: doc,
    requestAnimationFrame: fn => { const id = setTimeout(fn, 0); timers.add(id); return id; },
    setTimeout: (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout: id => { timers.delete(id); clearTimeout(id); },
    setInterval: (fn, ms) => {
      const id = setInterval(fn, Math.max(ms || 1000, 60000));
      intervals.add(id);
      return id;
    },
    clearInterval: id => { intervals.delete(id); clearInterval(id); },
    scrollTo() {}
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.SM = { model, searchcore };
  sandbox.SMDiscord = {
    inDiscord: true,
    info: { channelId: "111", customId: "" },
    start: async () => {},
    authorize: async () => ({ code: "c" }),
    authenticate: async () => {},
    setActivity: async () => {},
    subscribe: async () => {},
    onClose() {}
  };
  sandbox.SMRecap = {
    create: () => ({
      refreshLabels() {},
      addEntry: el => el,
      settingsButton: () => makeEl("button"),
      setSession() {}
    }),
    headers: () => ({})
  };

  const src = fs.readFileSync(path.join(__dirname, "..", "public", "activity", "activity.js"), "utf8");
  vm.runInNewContext(src, sandbox, { filename: "activity.js" });

  for (let i = 0; i < 30 && !pushSse; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(pushSse, "SSE поток должен открыться");
  assert.equal(libraryCalls, 1, "первая загрузка медиатеки при запуске");

  return {
    appEl, doc, roomData,
    pushSse: (...events) => pushSse(...events),
    endSse: () => endSse(),
    get appRenders() { return appRenders; },
    get libraryCalls() { return libraryCalls; },
    get maxConcurrentLibrary() { return maxConcurrentLibrary; },
    get magnets() { return magnets; },
    set magnets(next) { magnets = next; },
    set holdLibrary(hold) { holdLibrary = hold; },
    set serverRev(rev) { serverRev = rev; },
    set libraryError(failed) { libraryError = failed; }
  };
}

test("Activity: автообновление медиатеки через library_rev (склейка, переподключение, polling, фокус поиска, S.sheet)", async t => {
  const activity = await setupActivityLibrary(t);
  const { appEl, doc, roomData, pushSse } = activity;

  // 1. Первый init с ревизией ответа открытия комнаты не повторяет GET /api/library
  pushSse({ event: "init", room: roomData, server_time: Date.now(), library_rev: 5 });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(activity.libraryCalls, 1, "первый init не должен вызывать повторный GET /api/library");

  // 2. Повторный init с той же library_rev не вызывает лишний GET /api/library
  pushSse({ event: "init", room: roomData, server_time: Date.now(), library_rev: 5 });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(activity.libraryCalls, 1, "повторный init с той же ревизией не дёргает /api/library");

  // 3. Переподключение (init) с новой library_rev догоняет пропущенные изменения
  activity.magnets = [
    ...activity.magnets,
    { id: 2, name: "Beta.2021.1080p.mkv", statusCode: 4, files: [{ path: "Beta.2021.mkv", size: 2_000_000_000 }] }
  ];
  pushSse({ event: "init", room: roomData, server_time: Date.now(), library_rev: 7 });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(activity.libraryCalls, 2, "init с новой ревизией должен обновить медиатеку");

  // 4. Серия быстрых library_changed склеивается: без параллельных запросов, ровно 1 повтор после завершения текущего
  let releaseFirst;
  activity.holdLibrary = () => new Promise(resolve => { releaseFirst = () => { activity.holdLibrary = null; resolve(); }; });
  pushSse({ event: "library_changed", rev: 8 });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(activity.libraryCalls, 3);
  pushSse({ event: "library_changed", rev: 9 }, { event: "library_changed", rev: 10 });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(activity.libraryCalls, 3, "параллельные GET /api/library не должны запускаться");
  assert.equal(activity.maxConcurrentLibrary, 1);
  activity.magnets = [
    ...activity.magnets,
    { id: 3, name: "Gamma.2022.1080p.mkv", statusCode: 4, files: [{ path: "Gamma.2022.mkv", size: 2_000_000_000 }] }
  ];
  releaseFirst();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(activity.libraryCalls, 4, "после завершения текущего должен выполниться ровно один повторный запрос");
  assert.equal(activity.maxConcurrentLibrary, 1);

  // 5. На вкладке Поиск обновление не сбрасывает DOM-элемент #q и фокус
  appEl.querySelector('[data-section="library"]').click();
  const qInput = doc.getElementById("q");
  assert.ok(qInput);
  qInput.focus();
  assert.equal(appEl.querySelectorAll(".tile").length, 3);
  activity.magnets = [
    ...activity.magnets,
    { id: 4, name: "Delta.2023.1080p.mkv", statusCode: 4, files: [{ path: "Delta.2023.mkv", size: 2_000_000_000 }] }
  ];
  pushSse({ event: "library_changed", rev: 11 });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(doc.getElementById("q"), qInput, "инпут поиска не должен пересоздаваться");
  assert.equal(doc.activeElement, qInput, "фокус на поиске должен сохраняться");
  assert.equal(appEl.querySelectorAll(".tile").length, 4, "сетка обновилась новым фильмом");

  // 6. На вкладке «Мои загрузки» refreshLibraryQueued не вызывает лишний render()
  appEl.querySelector('[data-section="downloads"]').click();
  await new Promise(r => setTimeout(r, 20)); // дать завершиться первичному api/downloads
  const rendersBeforeDlRefresh = activity.appRenders;
  pushSse({ event: "library_changed", rev: 12 });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(activity.libraryCalls, 6);
  assert.equal(activity.appRenders, rendersBeforeDlRefresh, "на вкладке Загрузки лишний render() не вызывается");

  // 7. Открытая карточка фильма (S.sheet) обновляется при изменении и закрывается при удалении / очистке библиотеки
  appEl.querySelector('[data-section="library"]').click();
  const firstTileOpen = appEl.querySelector(".tile-open");
  assert.ok(firstTileOpen);
  firstTileOpen.click();
  await new Promise(r => setTimeout(r, 25));
  assert.ok(appEl.querySelector(".sheet"), "карточка фильма должна открыться");
  activity.magnets = [
    { ...activity.magnets[0], aiTitle: { status: "accepted", base: "Alpha Updated", year: 2020 } },
    ...activity.magnets.slice(1)
  ];
  pushSse({ event: "library_changed", rev: 13 });
  await new Promise(r => setTimeout(r, 25));
  assert.ok(appEl.querySelector(".sheet"), "обновлённая раздача оставляет S.sheet открытой");
  assert.match(appEl.querySelector(".sheet").fullText(), /Alpha Updated/, "S.sheet подхватывает обновлённый объект из S.byId");

  activity.magnets = [];
  pushSse({ event: "library_changed", rev: 14 });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(appEl.querySelector(".sheet"), null, "удалённая раздача должна закрыть S.sheet");
  assert.equal(appEl.querySelectorAll(".tile").length, 0, "пустой список отображается без ошибок");

  // 8. Polling fallback: рост library_rev в GET /api/activity/rooms/:id запускает обновление медиатеки
  activity.serverRev = 20;
  activity.magnets = [
    { id: 10, name: "Restored.2024.1080p.mkv", statusCode: 4, files: [{ path: "Restored.2024.mkv", size: 2_000_000_000 }] }
  ];
  const callsBeforePoll = activity.libraryCalls;
  pushSse({ event: "member_joined", data: {} });
  await new Promise(r => setTimeout(r, 360));
  assert.equal(activity.libraryCalls, callsBeforePoll + 1, "новая library_rev из GET /api/activity/rooms/:id должна обновить медиатеку");
  assert.equal(appEl.querySelectorAll(".tile").length, 1, "восстановленный фильм появился в каталоге");
});

test("Activity: первый SSE init обновляет снимок, если медиатека изменилась после загрузки", async t => {
  const activity = await setupActivityLibrary(t);
  activity.appEl.querySelector('[data-section="library"]').click();
  assert.equal(activity.appEl.querySelectorAll(".tile").length, 1);

  activity.serverRev = 6;
  activity.magnets = [
    ...activity.magnets,
    { id: 2, name: "Beta.2021.1080p.mkv", statusCode: 4, files: [{ path: "Beta.2021.mkv", size: 2_000_000_000 }] }
  ];
  activity.pushSse({ event: "init", room: activity.roomData, library_rev: 6 });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(activity.libraryCalls, 2);
  assert.equal(activity.appEl.querySelectorAll(".tile").length, 2);
});

test("Activity: опрос комнаты повторяет загрузку той же ревизии после HTTP 502", async t => {
  const activity = await setupActivityLibrary(t);
  activity.appEl.querySelector('[data-section="library"]').click();
  activity.pushSse({ event: "init", room: activity.roomData, library_rev: 5 });
  await new Promise(resolve => setImmediate(resolve));

  activity.serverRev = 6;
  activity.libraryError = true;
  activity.magnets = [];
  activity.pushSse({ event: "library_changed", rev: 6 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activity.libraryCalls, 2);
  assert.equal(activity.appEl.querySelectorAll(".tile").length, 1);

  activity.libraryError = false;
  activity.endSse();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(activity.libraryCalls, 3);
  assert.equal(activity.appEl.querySelectorAll(".tile").length, 0);
});


test("provisional collection part schedules a render without a sibling response", () => {
  const part = { provisional: true, loading: false, retryAt: 0 };
  const renders = [];
  const timers = [];
  const schedule = (fn, delay) => timers.push({ fn, delay });
  const render = () => renders.push(part.retryAt);
  scheduleCollectionPartRetry(part, render, schedule, () => 100, 5000);
  assert.equal(part.retryAt, 5100);
  assert.equal(timers[0].delay, 5000);
  timers[0].fn();
  assert.deepEqual(renders, [5100]);

  scheduleCollectionPartRetry(part, render, schedule, () => 6000, 5000);
  part.retryAt = 0; // A confirmed sibling triggered an immediate retry first.
  timers[1].fn();
  assert.deepEqual(renders, [5100]);

  scheduleCollectionPartRetry(part, render, schedule, () => 12000, 5000);
  part.provisional = false;
  timers[2].fn();
  assert.deepEqual(renders, [5100]);
});

test("Activity reload rejects poster entries from older matcher versions", () => {
  const entry = { at: 1000, p: "/api/poster/img/w500/old.jpg", m: {} };
  assert.equal(isFreshPosterEntry(entry, 5000), false);
  assert.equal(isFreshPosterEntry({ ...entry, v: 2 }, 5000), false);
  assert.equal(isFreshPosterEntry({ ...entry, v: 3 }, 5000), false);
  assert.equal(isFreshPosterEntry({ ...entry, v: 4 }, 5000), true);
  assert.equal(isFreshPosterEntry({ ...entry, v: 4 }, entry.at + 30 * 864e5), false);
});

test("Activity model: определение сезонов (Edgerunners, дробные техтеги, Unicode пробелы, tmdb:tv ID)", () => {
  const MB = 1024 * 1024;
  const bare = (p, mb, n = 10) => Array.from({ length: n }, (_, i) => ({
    index: i, name: `${p} - ${String(i + 1).padStart(2, "0")}.mkv`,
    path: `${p}/${p} - ${String(i + 1).padStart(2, "0")}.mkv`, isFolder: false, size: mb * MB
  }));
  const single = (id, name, mb, files, extra = {}) => model.prepareItems([
    model.magnet({ id, name, status: "Ready", statusCode: 4, size: mb * MB, files, ...extra })
  ])[0];
  const seasonInGroup = (group, targetId) => {
    const g = model.groupVersions(group, () => "/p");
    assert.ok(g.shown.length > 0);
    const rootId = g.shown[0].m.id;
    const versions = g.versions[rootId];
    assert.ok(Array.isArray(versions));
    const found = versions.find(v => v.m.id === targetId);
    assert.ok(found, `версия ${targetId} должна быть найдена в группе`);
    return found.playable.seasons.map(s => s.season);
  };

  // parseLibrary должен сохранять tid
  const parsed = model.parseLibrary({ magnets: [{ id: 1, name: "Show", statusCode: 4, tid: "tmdb:tv:11", files: [] }] });
  assert.equal(parsed[0].tid, "tmdb:tv:11");

  // 7 релизов Cyberpunk: Edgerunners без AI и с общим постером
  const s1f = Array.from({ length: 10 }, (_, i) => ({ index: i, name: `E${i + 1}.mkv`, path: `Season 1/E${i + 1}.mkv`, isFolder: false, size: 1050 * MB }));
  const cp = [
    single(1, "Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]", 26200, bare("Cyberpunk Edgerunners 2", 2620)),
    single(2, "Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]", 24800, bare("Cyberpunk Edgerunners 2", 2480)),
    single(3, "Cyberpunk Edgerunners 2 [WEB-DL 1080p]", 12300, bare("Cyberpunk Edgerunners 2", 1230)),
    single(4, "Cyberpunk Edgerunners 4K HEVC AI", 23000, bare("Cyberpunk Edgerunners", 2300)),
    single(5, "Cyberpunk - Edgerunners [2022] [WEB-DL] [Dolby Vision] [1080p] [RUS + JAP] [Multi-14]", 26000, bare("Cyberpunk - Edgerunners", 2600)),
    single(6, "[Deadmau- RAWS] Cyberpunk.Edgerunners.S01.x264.2022.BDRip.1080p.Deadmauvlad", 10500, s1f),
    single(7, "Cyberpunk.Edgerunners", 8200, bare("Cyberpunk.Edgerunners", 820))
  ];
  const gcp = model.groupVersions(cp, () => "/cp.jpg");
  assert.equal(gcp.shown.length, 1);
  assert.deepEqual(gcp.shown[0].playable.seasons.map(s => s.season), [2]);
  assert.equal(gcp.shown[0].playable.seasons[0].items[0].episode, 1);
  assert.equal(gcp.shown[0].playable.seasons[0].items[9].episode, 10);
  const cpv = gcp.versions[gcp.shown[0].m.id];
  assert.equal(cpv.length, 7);
  assert.equal(cpv.filter(v => v.playable.seasons[0].season === 1).length, 4);
  assert.equal(cpv.filter(v => v.playable.seasons[0].season === 2).length, 3);

  // nameSeason таблица
  assert.equal(model.nameSeason("Show (2\u00a0сезон) [2024]"), 2);
  assert.equal(model.nameSeason("Show (4 сезон: 1-10 серии из 10)"), 4);
  assert.equal(model.nameSeason("Show (2 сезон: 5 серия)"), 2);
  assert.equal(model.nameSeason("Show (1-й сезон: 1-10)"), 1);
  assert.equal(model.nameSeason("Show (2 сезон\u00a0: 1-10)"), 2);
  assert.equal(model.nameSeason("Show (1-2 сезоны: 1-10)"), null);
  assert.equal(model.nameSeason("Show (Сезон: 1-2)"), null);
  assert.equal(model.nameSeason("Show (Сезон\u00a0: 1-2)"), null);
  assert.equal(model.nameSeason("Show / Сезон: 2-3 / Серии: 1-52"), null);

  // Дробные техтеги, пробелы, подзаголовки и защита самостоятельных сериалов
  const ep = bare("ep", 800, 5);
  const baseShow = single(10, "Show [1080p]", 4000, ep);
  const edgBase = single(11, "Cyberpunk.Edgerunners", 4000, ep);
  assert.deepEqual(single(12, "Show 12.5Mbps", 4000, ep, { meta: { title: "Show", source: "tmdb" } }).playable.seasons.map(s => s.season), [1]);
  const cases = [
    ["Show 12,5Mbps", 1], ["Show 2 5.1", 2], ["Show 2 7.1", 2], ["Show 2 AV1 10Mbps", 2],
    ["Show 2 12.5Mbps", 2], ["Show.2.H.265.7.1.1080p", 2], ["Cyberpunk.Edgerunners.2.1080p", 2],
    ["Show 2 4K", 2], ["Show 2 HEVC", 2], ["Show 2 HDR10+", 2], ["Show 2 DV", 2],
    ["Show 2 REMUX", 2], ["Show 2 10bit", 2], ["Show 2 8-bit", 2], ["Show 2 x264", 2],
    ["Show 2 2024", 2], ["Show 2 (2024)", 2], ["Show 2 [1080p WEB-DL]", 2],
    ["Show\u00a02", 2], ["Show\u20032", 2],
    ["Show 2 - Something", 1], ["Show 2: Subtitle", 1], ["Show 2 (Subtitle)", 1],
    ["Show Part 2", 1], ["Show Cour 2", 1], ["Show Vol. 2", 1], ["Show Часть 2", 1]
  ];
  cases.forEach(([name, exp], i) => {
    const ref = name.startsWith("Cyberpunk.Edgerunners") ? edgBase : baseShow;
    assert.deepEqual(seasonInGroup([ref, single(100 + i, name, 4000, ep)], 100 + i), [exp], name);
  });
  assert.deepEqual(seasonInGroup([single(150, "Final Season", 4000, ep), single(151, "Final Season Part 2", 4000, ep)], 151), [1]);
  assert.deepEqual(seasonInGroup([single(160, "Babylon 5", 4000, ep), single(161, "Babylon 5.2", 4000, ep)], 161), [1]);
  assert.deepEqual(seasonInGroup([
    single(201, "Show (2019)", 4000, ep, { tid: "tmdb:tv:11", meta: { title: "Show", original: "Show", source: "tmdb" } }),
    single(202, "Show 2 (2024)", 4000, ep, { tid: "tmdb:tv:22", meta: { title: "Show 2", original: "Show 2", source: "tmdb" } })
  ], 202), [1]);
  assert.deepEqual(seasonInGroup([
    baseShow, single(203, "Show 2 (2024)", 4000, ep, { meta: { title: "Show 2", original: "Show 2", source: "tmdb" } })
  ], 203), [1]);
  assert.deepEqual(seasonInGroup([
    edgBase, single(204, "Cyberpunk Edgerunners 2 [2160p]", 4000, ep, { meta: { title: "Киберпанк: Бегущие по краю 2", original: "Cyberpunk: Edgerunners", source: "tmdb" } })
  ], 204), [2]);
  assert.deepEqual(seasonInGroup([
    single(206, "Babylon", 4000, ep), single(205, "Babylon 5 [1080p]", 4000, ep, { meta: { title: "Вавилон 5", original: "Babylon 5", source: "tmdb" } })
  ], 205), [1]);
  assert.deepEqual(seasonInGroup([single(220, "Show S01 [1080p]", 4000, ep), single(221, "Show 2 [1080p]", 4000, ep)], 221), [2]);
  assert.deepEqual(seasonInGroup([single(222, "Show [Deadmau- RAWS]", 4000, ep), single(223, "Show 2 [1080p]", 4000, ep)], 223), [1]);
  assert.deepEqual(seasonInGroup([single(224, "Show 3", 4000, ep), single(225, "Show 2", 4000, ep)], 225), [1]);

  // Unicode-подзаголовки в скобках и допустимые техтеги/разделители
  const bracketCases = [
    ["Show 2 (続編)", 1],
    ["Show 2 [中文]", 1],
    ["Show 2 (é)", 1],
    ["Show 2 (e\u0301)", 1],
    ["Show 2 (٢)", 1],
    ["Show 2 (第２部)", 1],
    ["Show 2 {続編}", 1],
    ["Show 2 (Subtitle)", 1],
    ["Show 2 (Подзаголовок)", 1],
    ["Show 2 (2024)", 2],
    ["Show 2 [1080p WEB-DL]", 2],
    ["Show 2 [AV1_12.5Mbps]", 2],
    ["Show 2 [1080p WEB-DL / RUS + JAP]", 2],
    ["[Deadmau- RAWS] Show 2 [1080p]", 2],
    ["Show 2 [1080p / 続編]", 1],
    ["Show 2 [1080p WEB-DL, RUS & JAP]", 2],
    ["Show 2 [1080p WEB-DL; RUS + JAP]", 2],
    ["Show 2 [WEB-DL @ AMZN]", 2],
    ["Show 2 [1080p & 続編]", 1],
    ["Show 2 [WEB-DL; é]", 1],
    ["Show 2 [WEB-DL @ 中文]", 1],
    ["Show 2 [RUS & JAP; WEB-DL @ AMZN / ٢]", 1]
  ];
  bracketCases.forEach(([name, exp], i) => {
    const id = 300 + i;
    const target = single(id, name, 4000, ep);
    const g = model.groupVersions([baseShow, target], () => "/p");
    assert.equal(g.shown.length, 1, `одна группа для ${name}`);
    const versions = g.versions[g.shown[0].m.id];
    assert.ok(Array.isArray(versions), name);
    assert.ok(versions.find(v => v.m.id === baseShow.m.id), `база должна быть найдена для ${name}`);
    const found = versions.find(v => v.m.id === id);
    assert.ok(found && found.playable.kind === "series" && found.playable.seasons.length > 0, name);
    assert.deepEqual(found.playable.seasons.map(s => s.season), [exp], name);
  });
});

test("Activity: сборники группируются по отдельному ключу c| без постера и не склеиваются с сериалами", () => {
  const mkCol = (id, name, baseTitle, edition) => ({
    baseTitle,
    searchText: name.toLowerCase(),
    playable: {
      kind: "series",
      seasons: [{ season: 1, items: [
        { season: 1, episode: 1, title: "Film A", file: { name: "Film A (2008).mkv", path: "Film A (2008).mkv", size: 2e9 } },
        { season: 1, episode: 2, title: "Film B", file: { name: "Film B (2010).mkv", path: "Film B (2010).mkv", size: 2e9 } }
      ] }]
    },
    m: { id, name, ready: true, favorite: false, size: 4e9, aiTitle: edition ? { status: "accepted", base: baseTitle, kind: "collection", edition } : null }
  });
  const colA = mkCol(1, "Alpha Collection 1080p", "Alpha Collection");
  const colA4k = mkCol(2, "Alpha Collection 2160p", "Alpha Collection");
  const colB = mkCol(3, "Beta Collection 1080p", "Beta Collection");
  const colAExt = mkCol(4, "Alpha Collection Extended", "Alpha Collection", "extended");
  const seriesA = release(5, "Alpha Collection", "Alpha Collection S01", "series");

  // Same shared poster MUST NOT merge colA and colB
  assert.deepEqual(catalogKeys(colA, "/shared.jpg"), ["c|alpha collection"]);
  assert.deepEqual(catalogKeys(colB, "/shared.jpg"), ["c|beta collection"]);
  assert.deepEqual(catalogKeys(seriesA, "/shared.jpg"), ["s|poster|/shared.jpg", "s|alpha collection"]);

  const grouped = model.groupVersions([colA, colA4k, colB, colAExt, seriesA], () => "/shared.jpg");
  assert.deepEqual(grouped.shown.map(it => it.m.id), [1, 3, 4, 5]);
  assert.deepEqual(grouped.versions[1].map(it => it.m.id), [2, 1]);
  assert.deepEqual(catalogTiles([colA, colA4k, colB, colAExt, seriesA], () => "/shared.jpg", () => true, () => 0).map(it => it.m.id), [1, 3, 4, 5]);
});

test("Activity: resolveCollectionFallback и TTL matcher v4", async () => {
  const col = {
    baseTitle: "MCU",
    playable: {
      kind: "series",
      seasons: [{ season: 1, items: [
        { season: 1, episode: 1, title: "Bonus", file: { name: "00. Bonus - Making Of.mkv", path: "00. Bonus - Making Of.mkv", size: 1e9 } },
        { season: 1, episode: 2, title: "Iron Man", file: { name: "01. Iron Man (2008).mkv", path: "01. Iron Man (2008).mkv", size: 4e9 } },
        { season: 1, episode: 3, title: "Iron Man 4K", file: { name: "Iron.Man.2008.2160p.mkv", path: "Iron.Man.2008.2160p.mkv", size: 4e9 } },
        { season: 1, episode: 4, title: "Hulk", file: { name: "02. The Incredible Hulk (2008).mkv", path: "02. The Incredible Hulk (2008).mkv", size: 4e9 } },
        { season: 1, episode: 5, title: "Iron Man 2", file: { name: "03. Iron Man 2 (2010).mkv", path: "03. Iron Man 2 (2010).mkv", size: 4e9 } },
        { season: 1, episode: 6, title: "Thor", file: { name: "04. Thor (2011).mkv", path: "04. Thor (2011).mkv", size: 4e9 } }
      ] }]
    },
    m: { id: 90, name: "MCU Collection", ready: true, files: [] }
  };
  const calls = [];
  const p = await resolveCollectionFallback(col, {
    cachedPart: () => null,
    loadPart: async f => {
      calls.push(f.path);
      return f.path.includes("Iron Man 2") ? { poster: "/api/poster/img/w500/im2.jpg" } : { poster: null };
    }
  });
  assert.equal(p, "/api/poster/img/w500/im2.jpg");
  assert.deepEqual(calls, ["01. Iron Man (2008).mkv", "02. The Incredible Hulk (2008).mkv", "03. Iron Man 2 (2010).mkv"]);

  const now = Date.now();
  const day = 864e5;
  assert.equal(isFreshPosterEntry({ m: {}, v: 3, p: null, c: 1, at: now }, now), false);
  assert.equal(isFreshPosterEntry({ m: {}, v: 4, p: null, c: 1, at: now - 0.5 * day }, now), true);
  assert.equal(isFreshPosterEntry({ m: {}, v: 4, p: null, c: 1, at: now - 1.1 * day }, now), false);
  assert.equal(isFreshPosterEntry({ m: {}, v: 4, p: "/api/poster/img/w500/a.jpg", c: 1, at: now - 6 * day }, now), true);
  assert.equal(isFreshPosterEntry({ m: {}, v: 4, p: "/api/poster/img/w500/a.jpg", c: 1, at: now - 8 * day }, now), false);
});

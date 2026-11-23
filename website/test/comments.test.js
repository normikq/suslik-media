"use strict";

// Комментарии на странице фильма (services/comments.js)
const os = require("os");
const fs = require("fs");
const path = require("path");
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "suslik-comments-test-"));
process.env.HLS_ENABLED = "false";

const test = require("node:test");
const assert = require("node:assert/strict");
const comments = require("../src/services/comments");

const ann = { id: "u_1", name: "Аня", role: "user", avatar: "https://cdn.discordapp.com/avatars/1/a.png" };
const bob = { id: "u_2", name: "Боб", role: "user", avatar: "https://evil.example/x.png" };
const admin = { id: "u_9", name: "Админ", role: "admin" };
const shared = { id: "shared", name: "Общий доступ", role: "user" };

test("комментарии: пишет вошедший лично, общий пароль — только читает; новые сверху", () => {
  comments._reset();
  let t = 1_000_000;
  comments.add("101", { text: "  Отличный фильм  " }, ann, t);
  comments.add("101", { text: "Финал \u0007 непонятный", spoiler: true }, bob, (t += 20_000));
  assert.throws(() => comments.add("101", { text: "я" }, shared, t + 60_000), e => e.status === 403);
  const view = comments.list("101", ann);
  assert.equal(view.can_post, true);
  assert.deepEqual(view.comments.map(c => [c.name, c.text, c.spoiler, c.mine]), [["Боб", "Финал  непонятный", true, false], ["Аня", "Отличный фильм", false, true]]);
  assert.equal(view.comments[1].avatar, "https://cdn.discordapp.com/avatars/1/a.png");
  assert.equal(view.comments[0].avatar, null, "чужие адреса картинок не принимаются");
  assert.equal(comments.list("101", shared).can_post, false);
  assert.equal(comments.list("202", ann).comments.length, 0, "у другого фильма своих нет");
});

test("комментарии: пустой, длинный, слишком часто — отказ", () => {
  comments._reset();
  assert.throws(() => comments.add("101", { text: "   " }, ann, 1), e => e.status === 400);
  assert.throws(() => comments.add("101", { text: "x".repeat(1001) }, ann, 1), e => e.status === 400);
  assert.throws(() => comments.add("abc", { text: "x" }, ann, 1), e => e.status === 400);
  comments.add("101", { text: "раз" }, ann, 10_000);
  assert.throws(() => comments.add("101", { text: "два" }, ann, 15_000), e => e.status === 429);
  comments.add("101", { text: "два" }, ann, 25_000);
});

test("комментарии: удалить может автор или админ, чужой — нет", () => {
  comments._reset();
  const c = comments.add("101", { text: "мой" }, ann, 1);
  const d = comments.add("101", { text: "ещё" }, ann, 100_000);
  assert.throws(() => comments.remove("101", c.id, bob), e => e.status === 403);
  assert.equal(comments.list("101", bob).comments[0].can_delete, false);
  assert.equal(comments.list("101", admin).comments[0].can_delete, true);
  comments.remove("101", c.id, ann);
  comments.remove("101", d.id, admin);
  assert.equal(comments.list("101", ann).comments.length, 0);
  assert.throws(() => comments.remove("101", c.id, ann), e => e.status === 404);
});

test("ответы: ветка под комментарием, ответ на ответ — туда же с «кому», удаление не рвёт ветку", () => {
  comments._reset();
  const top = comments.add("101", { text: "Кто смотрел режиссёрскую?" }, ann, 1_000);
  const r1 = comments.add("101", { text: "Я, она длиннее", parent: top.id }, bob, 20_000);
  const r2 = comments.add("101", { text: "На сколько?", parent: r1.id }, ann, 40_000);
  assert.throws(() => comments.add("101", { text: "x", parent: "nope" }, bob, 60_000), e => e.status === 404);
  let v = comments.list("101", ann);
  assert.equal(v.total, 3);
  assert.equal(v.comments.length, 1, "ответы — не отдельные комментарии");
  assert.deepEqual(v.comments[0].replies.map(r => [r.name, r.text, r.to]), [["Боб", "Я, она длиннее", null], ["Аня", "На сколько?", "Боб"]]);
  // автор удалил комментарий с ответами — на его месте «удалён», ответы на месте
  comments.remove("101", top.id, ann);
  v = comments.list("101", ann);
  assert.equal(v.comments[0].deleted, true);
  assert.equal(v.comments[0].text, "");
  assert.equal(v.comments[0].replies.length, 2);
  assert.equal(v.total, 2);
  // ответить в ветку удалённого можно; убрали все ответы — уходит и «удалён»
  comments.remove("101", r2.id, ann);
  comments.remove("101", r1.id, admin);
  assert.deepEqual(comments.list("101", ann).comments, []);
});

test("комментарии через API: вход обязателен, POST и DELETE работают, чужое не удалить", async () => {
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-do-not-use";
  const users = require("../src/services/users");
  const { createApp } = require("../src/app");
  comments._reset();
  const token = (id, role) => {
    const u = users.findOrCreateUser({ id, username: "u" + id }, role);
    const p = users.createDevicePairing("Comment Tester");
    users.authorizeDevicePairing(p.user_code, u.id);
    return users.pollDevicePairing(p.code).device_token;
  };
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, tok, json) => {
    const res = await fetch(base + url, { method, headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), ...(json ? { "Content-Type": "application/json" } : {}) }, body: json ? JSON.stringify(json) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    const a = token("910001", "allow"), b = token("910002", "allow");
    assert.equal((await call("GET", "/api/comments/101")).status, 401);
    const posted = await call("POST", "/api/comments/101", a, { text: "Смотрели всей семьёй", spoiler: false });
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    const got = await call("GET", "/api/comments/101", b);
    assert.equal(got.body.comments.length, 1);
    assert.equal(got.body.comments[0].text, "Смотрели всей семьёй");
    const reply = await call("POST", "/api/comments/101", b, { text: "И мы", parent: posted.body.id });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal((await call("GET", "/api/comments/101", a)).body.comments[0].replies[0].text, "И мы");
    assert.equal((await call("DELETE", `/api/comments/101/${reply.body.id}`, b)).status, 200);
    assert.equal((await call("DELETE", `/api/comments/101/${posted.body.id}`, b)).status, 403);
    assert.equal((await call("DELETE", `/api/comments/101/${posted.body.id}`, a)).status, 200);
    assert.equal((await call("GET", "/api/comments/101", a)).body.comments.length, 0);
  } finally {
    server.close();
  }
});

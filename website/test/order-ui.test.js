"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ui = require("../public/order.js");
const adm = require("../public/orders-admin.js");

const now = new Date(2026, 10, 22, 20, 0).getTime();
const unix = (...a) => Math.floor(new Date(...a).getTime() / 1000);

test("ui.etaText: форматирование оставшегося времени", () => {
  assert.equal(ui.etaText(0), "меньше 5 мин");
  assert.equal(ui.etaText(140), "меньше 5 мин");
  assert.equal(ui.etaText(2400), "40 мин");
  assert.equal(ui.etaText(2280), "40 мин");
  assert.equal(ui.etaText(4200), "1 ч 10 мин");
  assert.equal(ui.etaText(3600), "1 ч");
  assert.equal(ui.etaText(null), "");
  assert.equal(ui.etaText(-5), "");
});

test("ui.readyAtText и ui.aroundText: округление и форматирование времени готовности", () => {
  assert.equal(ui.readyAtText(unix(2026, 10, 22, 21, 38), now), "готово около 21:40");
  assert.equal(ui.readyAtText(unix(2026, 10, 22, 21, 42), now), "готово около 21:40");
  assert.equal(ui.aroundText(unix(2026, 10, 23, 9, 13), now), "завтра около 09:15");
  assert.equal(ui.aroundText(unix(2026, 10, 25, 9, 16), now), "25.11 около 09:15");
  assert.equal(ui.readyAtText(null, now), "");
});

test("ui.episodesText и ui.episodesLabel: диапазоны и подписи серий", () => {
  assert.equal(ui.episodesText([10, 5, 6, 7, 8, 9]), "5–10");
  assert.equal(ui.episodesText([1, 2, 3, 5]), "1–3, 5");
  assert.equal(ui.episodesText([7]), "7");
  assert.equal(ui.episodesText([]), "");
  assert.equal(ui.episodesText(null), "");
  assert.equal(ui.episodesLabel([5, 6, 7, 8, 9, 10]), "серии 5–10");
  assert.equal(ui.episodesLabel([3]), "серия 3");
  assert.equal(ui.episodesLabel([1, 2, 3, 4], true), "серии 1–4 готовы");
  assert.equal(ui.episodesLabel([2], true), "серия 2 готова");
});

test("ui.lookupView: отображение состояний поиска и ограничений заказа", () => {
  assert.equal(ui.lookupView({ status: "searching", order_id: "o1" }).view, "thinking");
  assert.equal(
    ui.lookupView({ status: "ready", available: [{ ad_id: 1, path: "a.mkv", status: "ready" }] }).view,
    "ready"
  );

  const partial = ui.lookupView({ status: "partial", proposal: { label: "x" } });
  assert.equal(partial.view, "partial");
  assert.equal(partial.canOrder, true);
  assert.equal(ui.lookupView({ status: "partial" }).view, "ready");

  const proposedOk = ui.lookupView({
    status: "proposed",
    proposal: { label: "WEB-DL 1080p" },
    limits: { can_order: true }
  });
  assert.equal(proposedOk.view, "proposed");
  assert.equal(proposedOk.canOrder, true);
  assert.equal(proposedOk.reason, null);

  const dayLimit = ui.lookupView({
    status: "proposed",
    proposal: {},
    limits: { can_order: false, day_used: 3, day_max: 3 }
  });
  assert.equal(dayLimit.canOrder, false);
  assert.equal(dayLimit.reason, "Сегодня заказов больше нельзя: 3 из 3. Завтра с 00:00.");

  const customLimit = ui.lookupView({
    status: "proposed",
    proposal: {},
    limits: { can_order: false, reason: "Своя причина" }
  });
  assert.equal(customLimit.reason, "Своя причина");

  const queueFull = ui.lookupView({
    status: "proposed",
    proposal: {},
    queue: { full: true }
  });
  assert.equal(queueFull.reason, "Очередь заполнена, попробуйте позже.");
  assert.equal(queueFull.canOrder, false);

  assert.equal(ui.lookupView({ status: "proposed" }).view, "not_found");
  assert.equal(
    ui.lookupView({ status: "ambiguous", choices: [{ type: "movie", id: 1, title: "Аида" }] }).view,
    "choices"
  );
  assert.equal(ui.lookupView({ status: "ambiguous", choices: [] }).view, "not_found");
  assert.equal(ui.lookupView({ status: "not_found" }).view, "not_found");
  assert.equal(ui.lookupView({ status: "waiting_release" }).view, "waiting");
  assert.equal(ui.lookupView({ status: "search_failed" }).view, "search_failed");
  assert.equal(ui.lookupView({ status: "awaiting_approval" }).view, "ordered");
  assert.equal(ui.lookupView(null).view, "error");
  assert.equal(ui.lookupView({ status: "weird" }).view, "error");

  const orderShape = ui.lookupView({
    id: "o1",
    status: "proposed",
    candidates: [{ label: "a" }, { label: "b" }],
    chosen: 0
  });
  assert.equal(orderShape.view, "proposed");
  assert.equal(orderShape.canOrder, true);
});

test("ui.blockReason, ui.limitLeftText и ui.queueNote: тексты лимитов и очереди", () => {
  assert.equal(
    ui.blockReason({ can_order: true }, { full: true, eta_at: unix(2026, 10, 22, 23, 8) }, now),
    "Очередь заполнена, попробуйте позже — освободится около 23:10."
  );
  assert.equal(
    ui.blockReason({ can_order: false, active: 1, active_max: 1, day_used: 0, day_max: 3 }),
    "В работе уже 1 из 1 — дождитесь, пока будет готов прошлый заказ."
  );
  assert.equal(ui.blockReason(null, null), null);

  assert.equal(ui.limitLeftText({ can_order: true, day_used: 2, day_max: 3 }), "Сегодня можно ещё 1 заказ");
  assert.equal(ui.limitLeftText({ day_used: 1, day_max: 3 }), "Сегодня можно ещё 2 заказа");
  assert.equal(ui.limitLeftText({ day_used: 0, day_max: 10 }), "");

  assert.equal(
    ui.queueNote({ length: 4, eta_at: unix(2026, 10, 22, 23, 8) }, now),
    "Очередь: 4 фильма, ваш заказ был бы готов около 23:10."
  );
  assert.equal(ui.queueNote({ length: 0 }), "");
});

test("ui.normalizeLookup: нормализация ответа поиска и заказа", () => {
  const n1 = ui.normalizeLookup({
    id: "o1",
    status: "proposed",
    candidates: [{ k: 0 }, { k: 1 }, { k: 2 }],
    chosen: 1
  });
  assert.equal(n1.order_id, "o1");
  assert.deepEqual(n1.proposal, { k: 1, _idx: 1 });
  assert.deepEqual(n1.alternatives, [{ k: 0, _idx: 0 }, { k: 2, _idx: 2 }]);
  assert.deepEqual(n1.available, []);

  const n2 = ui.normalizeLookup({
    status: "proposed",
    proposal: { k: "p" },
    alternatives: [{ k: "a" }, { k: "b" }]
  });
  assert.equal(n2.proposal._idx, 0);
  assert.deepEqual(n2.alternatives.map(c => c._idx), [1, 2]);

  const n3 = ui.normalizeLookup({
    status: "ready",
    ready: [{ ad_id: 5, path: "x.mkv", episode: null }]
  });
  assert.equal(n3.available[0].status, "ready");
});

test("ui.providersLine: строка статусов провайдеров", () => {
  assert.equal(
    ui.providersLine([{ name: "RuTracker", ok: true, count: 6 }, { name: "Kinozal" }, { name: "Rutor", ok: false }]),
    "RuTracker ✓ 6 · Kinozal … · Rutor ✕"
  );
  assert.equal(ui.providersLine(undefined), "");
});

test("ui.statusText и ui.statusTone: тексты и тона статусов заказа", () => {
  assert.equal(ui.statusText({ status: "downloading", progress: 0.42 }), "Качается раздача 42 %");
  assert.equal(ui.statusText({ status: "encoding", progress: 0.414 }), "Кодируется 41 %");
  assert.equal(ui.statusText({ status: "awaiting_approval" }), "Ждёт одобрения владельца");
  assert.equal(ui.statusText({ status: "failed", error: { reason: "нет сидов" } }), "Не получилось: нет сидов");
  assert.equal(
    ui.statusText({ status: "encoding", status_text: "Кодируется 2 из 6 серий", progress: 0.3 }),
    "Кодируется 2 из 6 серий"
  );

  assert.equal(ui.statusTone("ready"), "ok");
  assert.equal(ui.statusTone("failed"), "bad");
  assert.equal(ui.statusTone("rejected"), "bad");
  assert.equal(ui.statusTone("awaiting_approval"), "wait");
  assert.equal(ui.statusTone("encoding"), "run");
  assert.equal(ui.statusTone("cancelled"), "");
});

test("ui.orderTitle и ui.orderSub: заголовок и подзаголовок заказа", () => {
  assert.equal(
    ui.orderTitle({ film: { title: "Бегущие по краю 2" }, want: { episodes: [5, 6, 7, 8, 9, 10] } }),
    "Бегущие по краю 2 · серии 5–10"
  );
  assert.equal(ui.orderTitle({ query: "брат", film: null }), "брат");

  assert.equal(
    ui.orderSub({ status: "encoding", progress: 0.41, eta_at: unix(2026, 10, 22, 21, 38) }, now),
    "Кодируется 41 % · готово около 21:40"
  );
  assert.equal(
    ui.orderSub(
      {
        status: "encoding",
        want: { episodes: [5, 6, 7, 8, 9, 10] },
        ready: [{ ad_id: 1, path: "5.mkv", episode: 5 }, { ad_id: 1, path: "6.mkv", episode: 6 }],
        eta_at: unix(2026, 10, 22, 22, 10)
      },
      now
    ),
    "Готовы 2 из 6 серий · остальные около 22:10"
  );
});

test("ui.orderActions: доступные действия по заказу", () => {
  const a1 = ui.orderActions({ status: "failed", mine: true, candidates: [{}, {}], chosen: 0 });
  assert.equal(a1.tryOther, 1);
  assert.equal(a1.cancel, false);

  const a2 = ui.orderActions({ status: "failed", mine: true, candidates: [{}], chosen: 0 });
  assert.equal(a2.tryOther, null);

  const a3 = ui.orderActions({ status: "encoding", mine: false, watcher: true });
  assert.equal(a3.dontNotify, true);
  assert.equal(a3.cancel, false);

  const a4 = ui.orderActions({ status: "waiting_release", mine: true });
  assert.equal(a4.cancel, true);
  assert.equal(a4.cancelLabel, "Не сообщать");

  const a5 = ui.orderActions({ status: "awaiting_user", mine: true });
  assert.equal(a5.answer, true);

  const a6 = ui.orderActions({
    status: "ready",
    mine: true,
    ready: [{ ad_id: 7, path: "b.mkv", episode: 2 }, { ad_id: 7, path: "a.mkv", episode: 1 }]
  });
  assert.equal(a6.watch.path, "a.mkv");
});

test("ui.watchHref и ui.posterPath: ссылки просмотра и пути постеров", () => {
  assert.equal(ui.watchHref({ ad_id: 12, path: "Film/a b.mkv" }), "watch/12?f=Film%2Fa%20b.mkv");
  assert.equal(ui.watchHref({ ad_id: 12 }), null);

  assert.equal(ui.posterPath("/abc.jpg"), "/api/poster/img/w342/abc.jpg");
  assert.equal(ui.posterPath("/api/poster/img/w500/x.jpg"), "/api/poster/img/w500/x.jpg");
  assert.equal(ui.posterPath("https://image.tmdb.org/t/p/w500/x.jpg"), null);
  assert.equal(ui.posterPath(null), null);
});

test("ui.filmMeta, ui.candidateChips и ui.altNote: метаданные и чипы вариантов", () => {
  assert.equal(
    ui.filmMeta({ type: "tv", year: 2026, season: 1, season_episodes: 10 }),
    "Сериал · 2026 · сезон 1, 10 серий"
  );
  assert.equal(
    ui.filmMeta({ type: "movie", year: 2010, director: "Алехандро Гонсалес Иньярриту", runtime_min: 148 }),
    "2010 · Алехандро Гонсалес Иньярриту · 2 ч 28 мин"
  );

  const chips = ui.candidateChips({ label: "BDRip 1080p · дубляж · 8 ГБ", cached: true });
  assert.deepEqual(chips.map(c => c.text), ["BDRip 1080p", "дубляж", "8 ГБ", "в кэше"]);
  assert.equal(chips[chips.length - 1].tone, "ok");

  assert.equal(ui.altNote({ eta_s: 1800, reasons: ["нет дубляжа"] }), "≈ 30 мин · нет дубляжа");
});

test("ui.questionOf: вопрос пользователю при уточнении", () => {
  assert.deepEqual(
    ui.questionOf({
      status: "awaiting_user",
      question: { text: "Нет «Гоблин»", choices: [{ id: "dub", label: "С дубляжом" }] }
    }),
    { text: "Нет «Гоблин»", choices: [{ id: "dub", label: "С дубляжом" }] }
  );
  assert.equal(ui.questionOf({ status: "awaiting_user" }).choices[0].id, "any");
});

test("ui.newlyReady: определение только что ставших готовыми заказов", () => {
  assert.deepEqual(ui.newlyReady(new Map(), [{ id: "a", status: "ready" }]), []);
  assert.deepEqual(
    ui
      .newlyReady(
        new Map([["a", "encoding"], ["b", "ready"]]),
        [{ id: "a", status: "ready" }, { id: "b", status: "ready" }, { id: "c", status: "ready" }]
      )
      .map(o => o.id),
    ["a"]
  );
});

test("локализация: ключи ui.STR и adm.STR совпадают с ru.json и все вызовы T() объявлены", () => {
  const ru = JSON.parse(fs.readFileSync(path.join(__dirname, "../public/locales/ru.json"), "utf8"));

  for (const k of Object.keys(ui.STR)) {
    assert.equal(ru.order[k], ui.STR[k], `ru.order.${k}`);
  }
  for (const k of Object.keys(adm.STR)) {
    assert.equal(ru.order_admin[k], adm.STR[k], `ru.order_admin.${k}`);
  }

  const orderSrc = fs.readFileSync(path.join(__dirname, "../public/order.js"), "utf8");
  const adminSrc = fs.readFileSync(path.join(__dirname, "../public/orders-admin.js"), "utf8");
  const re = /(?<![.\w])T\("([a-z0-9_]+)"\s*[,)]/g; // ключ целиком, не префикс вида T("st_" + s)

  for (const m of orderSrc.matchAll(re)) {
    assert.ok(Object.hasOwn(ui.STR, m[1]), `missing ui.STR key: ${m[1]}`);
  }
  for (const m of adminSrc.matchAll(re)) {
    assert.ok(Object.hasOwn(adm.STR, m[1]), `missing adm.STR key: ${m[1]}`);
  }
});

test("adm: форматирование метрик ИИ, лимитов, кандидатов и вкладок", () => {
  assert.equal(adm.msText(1800), "1,8 с");
  assert.equal(adm.msText(420), "420 мс");
  assert.equal(adm.msText(null), "—");

  assert.deepEqual(
    adm
      .aiTiles({
        providers: { gemini: { calls: 200, errors: { timeout: 2, limit: 1 }, p50: 1800, p95: 4200 } },
        cache: { hits: 61, misses: 39 },
        day: { used: 214, max: 1000 }
      })
      .map(t => t.value),
    ["200", "3", "1,8 с", "4,2 с", "61%", "214/1000"]
  );
  assert.deepEqual(adm.aiTiles(null), []);

  assert.equal(
    adm.limitsText({ day_used: 1, day_max: 3, active: 0, active_max: 1 }),
    "Лимиты: заказов за сутки: 1 из 3 · в работе: 0 из 1"
  );
  assert.equal(adm.limitsText(null), "");

  const split = adm.splitCandidates({ candidates: [{ label: "a" }, { label: "b" }, { label: "c" }], chosen: 1 });
  assert.equal(split.chosen.label, "b");
  assert.equal(split.chosen._idx, 1);
  assert.deepEqual(split.alternatives.map(c => c._idx), [0, 2]);

  assert.equal(
    adm.candidateLine({ label: "WEB-DL 1080p · 9 ГБ", tracker: "RuTracker", seeders: 48 }),
    "WEB-DL 1080p · 9 ГБ · RuTracker · 48 сид."
  );

  assert.equal(adm.tabLabel("awaiting", 2), "Ждут одобрения · 2");
  assert.equal(adm.tabLabel("failed"), "Ошибки");
});

test("страницы и скрипты: подключение модулей, разметка и отсутствие небезопасного HTML", () => {
  const indexHtml = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  for (const needle of [
    '<script src="order.js',
    '<link rel="stylesheet" href="order.css',
    'id="orderTab"',
    'id="ordersTab"',
    'id="showOrderTab"',
    'id="showOrdersTab"',
    'id="ordersBadge"',
    'id="orderInput"'
  ]) {
    assert.ok(indexHtml.includes(needle), `index.html missing: ${needle}`);
  }

  const adminHtml = fs.readFileSync(path.join(__dirname, "../public/orders-admin.html"), "utf8");
  assert.match(adminHtml, /<script src="orders-admin.js"/);
  assert.doesNotMatch(adminHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(adminHtml, /\son[a-z]+\s*=/i);

  const orderSrc = fs.readFileSync(path.join(__dirname, "../public/order.js"), "utf8");
  const adminSrc = fs.readFileSync(path.join(__dirname, "../public/orders-admin.js"), "utf8");
  assert.doesNotMatch(orderSrc, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.doesNotMatch(adminSrc, /innerHTML|insertAdjacentHTML|outerHTML/);
});

test("ui.lookupView: уже оформленный заказ того же фильма — экран existing, а не новое предложение", () => {
  const base = { status: "proposed", existing: true, order_id: "o1", proposal: { label: "A" }, alternatives: [{ label: "B" }] };
  const st = ui.lookupView({ ...base, order: { id: "o1", status: "downloading", chosen: 1, can_switch: true } });
  assert.equal(st.view, "existing");
  assert.equal(st.canOrder, false);
  // заказ ещё не оформлен (proposed) или уже завершён — обычные экраны
  assert.equal(ui.lookupView({ ...base, order: null }).view, "proposed");
  assert.equal(ui.lookupView({ ...base, existing: false, order: { status: "encoding" } }).view, "proposed");
});

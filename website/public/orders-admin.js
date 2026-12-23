/* Админка «Заказы» (docs/AI-ORDER.md §8): фильтр «ждут одобрения / в работе / ошибки», запрос, фильм, выбранная раздача
   с признаками и причиной, запасные («Выбрать»), «Одобрить» / «Отклонить с причиной», сверху счётчики ИИ и лимиты.
   Данные — GET api/orders/admin?status=…, действия — POST api/orders/:id/{approve,reject,choose}.
   Внешний скрипт без инлайна (CSP сайта), текст из API — только через textContent. Чистые функции — для тестов в Node.
   Общие функции (статусы, чипы кандидатов) — из order.js (window.SuslikOrder / require). */
(function () {
  "use strict";

  const O = typeof module === "object" && module && module.exports ? require("./order.js") : window.SuslikOrder;

  const STR = {
    title: "Заказы",
    refresh: "Обновить",
    to_site: "На сайт",
    ai_limits: "ИИ и лимиты",
    tab_awaiting: "Ждут одобрения",
    tab_active: "В работе",
    tab_failed: "Ошибки",
    tab_count: "{label} · {n}",
    empty: "Здесь пусто.",
    calls: "запросов ИИ",
    errors: "ошибки",
    p50: "задержка p50",
    p95: "задержка p95",
    cache: "из кэша",
    day: "за сутки",
    providers: "Поставщики: {list}",
    provider_row: "{name} — {calls} вызовов, ошибок {errors}",
    no_ai: "ИИ: данных нет.",
    limits: "Лимиты: {list}",
    query: "Запрос: «{q}»",
    user: "пользователь: {name}",
    approve: "Одобрить",
    reject: "Отклонить",
    reject_prompt: "Причина отказа (её увидит пользователь):",
    choose: "Выбрать",
    chosen_reason: "Почему: {why}",
    approved_ok: "Заказ одобрен.",
    rejected_ok: "Заказ отклонён.",
    chosen_ok: "Раздача выбрана.",
    auth_login: "Чтобы открыть эту страницу, войдите через Discord как администратор.",
    auth_denied: "Нет доступа: страница только для администратора медиатеки.",
    load_failed: "Не удалось обновить: {reason}",
    updated_at: "Обновлено в {time}",
    seeders: "{n} сид.",
    lim_day: "заказов за сутки: {used} из {max}",
    lim_active: "в работе: {active} из {max}",
    lim_queue: "очередь: {n} из {max}"
  };

  function T(key, params) {
    const def = STR[key] !== undefined ? STR[key] : key;
    if (typeof window !== "undefined" && typeof window.tr === "function") return window.tr("order_admin." + key, params, def);
    return String(def).replace(/\{(\w+)\}/g, (m, k) => (params && Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : m));
  }

  // ---- Чистые функции ----

  /** Миллисекунды → «1,8 с» / «420 мс». */
  function msText(ms) {
    const v = Number(ms);
    if (ms === null || ms === undefined || !Number.isFinite(v) || v < 0) return "—";
    if (v < 1000) return Math.round(v) + " мс";
    return (v / 1000).toFixed(1).replace(/\.0$/, "").replace(".", ",") + " с";
  }

  /** Плитки статистики ИИ из ai.stats(): вызовы, ошибки, p50, кэш, сутки. */
  function aiTiles(stats) {
    const s = stats && typeof stats === "object" ? stats : null;
    if (!s) return [];
    const prov = s.providers && typeof s.providers === "object" ? Object.values(s.providers) : [];
    let calls = 0, errors = 0, p50 = null, p95 = null;
    for (const p of prov) {
      if (!p) continue;
      calls += Number(p.calls) || 0;
      errors += errorCount(p.errors);
      if (Number.isFinite(Number(p.p50)) && p.p50 !== null) p50 = p50 === null ? Number(p.p50) : Math.max(p50, Number(p.p50));
      if (Number.isFinite(Number(p.p95)) && p.p95 !== null) p95 = p95 === null ? Number(p.p95) : Math.max(p95, Number(p.p95));
    }
    const tiles = [
      { value: String(calls), label: T("calls") },
      { value: String(errors), label: T("errors") },
      { value: msText(p50), label: T("p50") },
      { value: msText(p95), label: T("p95") }
    ];
    const c = s.cache;
    if (c && (Number(c.hits) || Number(c.misses))) {
      const total = (Number(c.hits) || 0) + (Number(c.misses) || 0);
      tiles.push({ value: Math.round(((Number(c.hits) || 0) / total) * 100) + "%", label: T("cache") });
    }
    if (s.day && Number.isFinite(Number(s.day.used))) {
      tiles.push({ value: s.day.max ? `${Number(s.day.used)}/${Number(s.day.max)}` : String(Number(s.day.used)), label: T("day") });
    }
    return tiles;
  }

  function errorCount(errors) {
    if (!errors) return 0;
    if (typeof errors === "number") return errors;
    if (typeof errors === "object") return Object.values(errors).reduce((a, n) => a + (Number(n) || 0), 0);
    return 0;
  }

  /** «Поставщики: gemini — 214 вызовов, ошибок 3». */
  function providersText(stats) {
    const prov = stats && stats.providers && typeof stats.providers === "object" ? stats.providers : null;
    if (!prov || !Object.keys(prov).length) return T("no_ai");
    const rows = Object.entries(prov).map(([name, p]) => T("provider_row", { name, calls: Number(p && p.calls) || 0, errors: errorCount(p && p.errors) }));
    return T("providers", { list: rows.join("; ") });
  }

  /** Лимиты: известные поля — словами, остальные числа — «ключ: значение». */
  function limitsText(limits) {
    const l = limits && typeof limits === "object" ? limits : null;
    if (!l) return "";
    const parts = [];
    const used = new Set();
    if (l.day_max !== undefined) {
      parts.push(T("lim_day", { used: l.day_used ?? 0, max: l.day_max ?? "∞" }));
      used.add("day_used").add("day_max");
    }
    if (l.active_max !== undefined) {
      parts.push(T("lim_active", { active: l.active ?? 0, max: l.active_max ?? "∞" }));
      used.add("active").add("active_max");
    }
    if (l.queue_max !== undefined) {
      parts.push(T("lim_queue", { n: l.queue_length ?? l.queue ?? 0, max: l.queue_max }));
      used.add("queue_max").add("queue_length").add("queue");
    }
    for (const [k, v] of Object.entries(l)) {
      if (used.has(k) || k === "can_order" || k === "reason") continue;
      if (typeof v === "number" || typeof v === "string") parts.push(k + ": " + v);
    }
    return parts.length ? T("limits", { list: parts.join(" · ") }) : "";
  }

  /** Признаки кандидата одной строкой: «BDRip 1080p · дубляж · 14 ГБ · RuTracker · 48 сид.». */
  function candidateLine(c) {
    if (!c) return "";
    const parts = [c.label || c.title || ""];
    if (c.tracker) parts.push(String(c.tracker));
    if (Number.isFinite(Number(c.seeders)) && c.seeders !== null) parts.push(T("seeders", { n: Number(c.seeders) }));
    return parts.filter(Boolean).join(" · ");
  }

  /** Выбранный кандидат и запасные с их номерами в candidates. */
  function splitCandidates(o) {
    const all = Array.isArray(o && o.candidates) ? o.candidates : [];
    const chosen = Number.isInteger(o && o.chosen) && o.chosen >= 0 && o.chosen < all.length ? o.chosen : 0;
    return {
      chosen: all.length ? Object.assign({ _idx: chosen }, all[chosen]) : null,
      alternatives: all.map((c, i) => Object.assign({ _idx: i }, c)).filter(c => c._idx !== chosen).slice(0, 3)
    };
  }

  function tabLabel(status, n) {
    const label = T("tab_" + status);
    return Number.isFinite(Number(n)) && n !== null ? T("tab_count", { label, n: Number(n) }) : label;
  }

  const pure = { STR, T, msText, aiTiles, errorCount, providersText, limitsText, candidateLine, splitCandidates, tabLabel };
  if (typeof module === "object" && module && module.exports) {
    module.exports = pure;
    return;
  }
  if (typeof document === "undefined" || !O) return;

  // ---- Страница ----

  const $ = id => document.getElementById(id);
  const REFRESH_MS = 20000;
  let filter = "awaiting";
  let timer = null;
  let loading = false;
  let lastOk = 0;
  let toastTimer = null;
  const counts = {};

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null && text !== "") e.textContent = String(text);
    return e;
  }

  function toast(text, isError) {
    const t = $("toast");
    t.textContent = text;
    t.className = isError ? "error" : "";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), 5000);
  }

  async function request(method, path, body) {
    let res;
    try {
      res = await fetch(path, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined
      });
    } catch {
      return { status: 0, body: null };
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    return { status: res.status, body: data };
  }

  function errText(r) {
    return (r.body && r.body.error) || (r.status ? "HTTP " + r.status : O.T("error_net"));
  }

  function showAuth(status) {
    $("app").classList.add("hidden");
    $("loading").classList.add("hidden");
    $("authPanel").classList.remove("hidden");
    if (status === 401) {
      $("authText").textContent = T("auth_login");
      $("loginLink").href = "api/auth/discord/start?return=" + encodeURIComponent(location.pathname);
      $("authLink").classList.remove("hidden");
    } else {
      $("authText").textContent = T("auth_denied");
      $("authLink").classList.add("hidden");
    }
  }

  function renderTabs() {
    for (const b of document.querySelectorAll("#tabs button")) {
      const st = b.dataset.status;
      b.setAttribute("aria-pressed", String(st === filter));
      b.textContent = tabLabel(st, counts[st]);
    }
  }

  async function load() {
    if (loading) return;
    loading = true;
    $("refresh").disabled = true;
    const r = await request("GET", "api/orders/admin?status=" + encodeURIComponent(filter));
    loading = false;
    $("refresh").disabled = false;
    if (r.status === 401 || r.status === 403) {
      stop();
      return showAuth(r.status);
    }
    if (r.status !== 200 || !r.body) {
      $("loading").classList.add("hidden");
      const box = $("loadError");
      box.textContent = T("load_failed", { reason: errText(r) });
      box.classList.remove("hidden");
      return;
    }
    lastOk = Date.now();
    $("loadError").classList.add("hidden");
    $("authPanel").classList.add("hidden");
    $("loading").classList.add("hidden");
    $("app").classList.remove("hidden");
    render(r.body);
    $("updated").textContent = T("updated_at", { time: new Date(lastOk).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) });
  }

  function render(data) {
    const orders = Array.isArray(data.orders) ? data.orders : [];
    // Счётчики вкладок: сервер может прислать counts {awaiting, active, failed}; иначе — только у открытой
    if (data.counts && typeof data.counts === "object") Object.assign(counts, data.counts);
    else counts[filter] = orders.length;
    renderTabs();

    const tiles = $("aiStats");
    tiles.replaceChildren(
      ...aiTiles(data.ai).map(t => {
        const d = el("div", "stat");
        d.append(el("b", null, t.value), el("span", null, t.label));
        return d;
      })
    );
    $("aiProviders").textContent = data.ai ? providersText(data.ai) : T("no_ai");
    $("limitsText").textContent = limitsText(data.limits);

    const list = $("orders");
    if (!orders.length) return list.replaceChildren(el("p", "muted", T("empty")));
    list.replaceChildren(...orders.map(orderItem));
  }

  async function act(button, path, body, okText) {
    button.disabled = true;
    const r = await request("POST", path, body);
    button.disabled = false;
    if (r.status === 200) {
      toast(okText);
      load();
    } else if (r.status === 401) showAuth(401);
    else toast(errText(r), true);
  }

  function orderItem(o) {
    const item = el("article", "item");
    const film = o.film || {};
    const title = (film.title || film.original || o.query || "") + (film.year ? ` (${film.year})` : "");
    const eps = o.want && Array.isArray(o.want.episodes) ? O.episodesLabel(o.want.episodes) : "";
    item.append(el("div", "item-title", eps ? title + " · " + eps : title));
    const meta = [];
    if (o.query) meta.push(T("query", { q: o.query }));
    if (o.user && (o.user.name || o.user.id)) meta.push(T("user", { name: o.user.name || o.user.id }));
    if (meta.length) item.append(el("div", "item-meta", meta.join(" · ")));
    item.append(el("div", "item-meta", O.statusText(o)));

    const { chosen, alternatives } = splitCandidates(o);
    const id = encodeURIComponent(o.id);
    if (chosen) {
      const chips = el("div");
      for (const c of O.candidateChips(chosen)) chips.append(el("span", "tag" + (c.tone === "ok" ? " ok" : ""), c.text));
      if (chosen.tracker) chips.append(el("span", "tag", chosen.tracker));
      if (Number.isFinite(Number(chosen.seeders)) && chosen.seeders !== null) chips.append(el("span", "tag", T("seeders", { n: Number(chosen.seeders) })));
      item.append(chips);
      if (Array.isArray(chosen.reasons) && chosen.reasons.length) item.append(el("div", "reason", T("chosen_reason", { why: chosen.reasons.map(String).join(", ") })));
    }
    if (o.error && o.error.reason) item.append(el("div", "reason error", (o.error.stage ? o.error.stage + ": " : "") + o.error.reason));

    const actions = el("div", "item-actions");
    if (o.status === "awaiting_approval") {
      const ok = el("button", "primary", T("approve"));
      ok.type = "button";
      ok.addEventListener("click", () => act(ok, "api/orders/" + id + "/approve", {}, T("approved_ok")));
      const no = el("button", "danger", T("reject"));
      no.type = "button";
      no.addEventListener("click", () => {
        const reason = window.prompt(T("reject_prompt"), "");
        if (reason === null) return;
        act(no, "api/orders/" + id + "/reject", { reason: reason.trim() }, T("rejected_ok"));
      });
      actions.append(ok, no);
    }
    if (actions.childNodes.length) item.append(actions);

    if (alternatives.length) {
      const ul = el("ul", "alts");
      for (const c of alternatives) {
        const li = el("li");
        const why = Array.isArray(c.reasons) && c.reasons.length ? " — " + c.reasons.map(String).join(", ") : "";
        li.append(el("span", null, candidateLine(c) + why));
        const b = el("button", null, T("choose"));
        b.type = "button";
        b.addEventListener("click", () => act(b, "api/orders/" + id + "/choose", { candidate: c._idx }, T("chosen_ok")));
        li.append(b);
        ul.append(li);
      }
      item.append(ul);
    }
    return item;
  }

  function start() {
    stop();
    const tick = async () => {
      await load();
      if (timer) timer = setTimeout(tick, REFRESH_MS);
    };
    timer = setTimeout(tick, REFRESH_MS);
  }
  function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  for (const b of document.querySelectorAll("#tabs button")) {
    b.addEventListener("click", () => {
      filter = b.dataset.status;
      renderTabs();
      load();
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stop();
    else if ($("authPanel").classList.contains("hidden")) {
      load();
      start();
    }
  });
  $("refresh").addEventListener("click", () => load());
  renderTabs();
  load();
  if (!document.hidden) start();
})();

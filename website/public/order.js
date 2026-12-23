/* «Заказать» и «Мои заказы» на сайте (docs/AI-ORDER.md §1, §2.9, §8).
   API: POST api/order/lookup, GET api/order/:id (опрос раз в 1,5 с, пока status=searching), POST api/order/:id/{submit,answer,cancel,notify},
   GET api/orders (раз в 30 с при открытой странице), POST api/orders/:id/seen.
   Внешний скрипт (CSP: script-src 'self' + хеши встроенных), весь текст из API — через textContent.
   Чистые функции без DOM экспортируются для тестов в Node (website/test/order-ui.test.js). */
(function () {
  "use strict";

  // ---- Строки (те же — в locales/ru.json, раздел "order") ----
  const STR = {
    nav_order: "Заказать",
    nav_orders: "Мои заказы",
    title: "Заказать",
    tagline: "Напишите, что хотите посмотреть: название, год, режиссёра, серии или озвучку. Найдём фильм, выберем раздачу и подготовим его для просмотра на сайте.",
    label: "Что хотите посмотреть?",
    placeholder: "Например: бьютифул с дубляжом",
    find: "Найти",
    looking_film: "Ищем фильм…",
    found_searching: "Нашли: «{title}»{year}. Ищем на трекерах…",
    search_slow: "Поиск затянулся. Загляните в «Мои заказы» чуть позже или попробуйте ещё раз.",
    chip_ready: "готово",
    chip_cached: "в кэше",
    chip_in_library: "есть в медиатеке",
    chip_preparing: "готовится",
    watch: "Смотреть",
    watch_eps: "Смотреть {eps}",
    order_btn: "Заказать",
    order_eps: "Заказать {eps}",
    other_version: "Другая версия ▾",
    other_version_hide: "Скрыть варианты ▴",
    choose: "Выбрать",
    eta_in: "Будет готово примерно за {eta}",
    eta_short: "≈ {eta}",
    eta_lt5: "меньше 5 мин",
    min: "{m} мин",
    hour: "{h} ч",
    hour_min: "{h} ч {m} мин",
    at_today: "около {time}",
    at_tomorrow: "завтра около {time}",
    at_date: "{date} около {time}",
    ready_at: "готово {at}",
    rest_at: "остальные {at}",
    preparing_eta: "Готовится, {at}",
    eps_one: "серия {eps}",
    eps_many: "серии {eps}",
    eps_ready_one: "серия {eps} готова",
    eps_ready_many: "серии {eps} готовы",
    ready_of: "Готовы {n} из {total} серий",
    series: "Сериал",
    season: "сезон {n}",
    season_eps: "сезон {n}, {count}",
    ep_one: "{n} серия",
    ep_few: "{n} серии",
    ep_many: "{n} серий",
    did_you_mean: "Вы имели в виду?",
    existing_title: "Этот фильм уже заказан",
    existing_current: "Готовится версия: {label}",
    switch_btn: "Сменить на эту",
    switch_confirm: "Сменить версию заказа? Уже скачанное этой раздачи будет удалено, кодирование начнётся заново.",
    switched: "Версия заказа сменена.",
    also_wait: "Тоже жду",
    other_versions: "Другие версии",
    not_found: "Пока не найти: раздач нет или они без нужной озвучки.",
    film_not_found: "Не нашли такой фильм. Попробуйте написать иначе: название, год или режиссёра.",
    notify_me: "Сообщить, когда появится",
    will_notify: "Сообщим, когда появится раздача. Следить можно в «Мои заказы».",
    search_failed: "Трекеры сейчас не отвечают. Попробуйте ещё раз через несколько минут.",
    retry: "Попробовать снова",
    ordered: "Заказ принят.",
    to_orders: "Мои заказы",
    limit_day: "Сегодня заказов больше нельзя: {used} из {max}. Завтра с 00:00.",
    limit_active: "В работе уже {active} из {max} — дождитесь, пока будет готов прошлый заказ.",
    limit_other: "Сейчас заказать нельзя.",
    limit_left_one: "Сегодня можно ещё {n} заказ",
    limit_left_few: "Сегодня можно ещё {n} заказа",
    queue_full: "Очередь заполнена, попробуйте позже.",
    queue_full_at: "Очередь заполнена, попробуйте позже — освободится {at}.",
    queue_note: "Очередь: {n}, ваш заказ был бы готов {at}.",
    queue_films_one: "{n} фильм",
    queue_films_few: "{n} фильма",
    queue_films_many: "{n} фильмов",
    error: "Не удалось: {reason}",
    error_net: "Нет связи с сервером.",
    // Мои заказы
    orders_title: "Мои заказы",
    orders_tagline: "Что заказано, сколько осталось и что уже можно смотреть.",
    orders_refresh: "Обновить",
    orders_empty: "Заказов пока нет. Закажите фильм во вкладке «Заказать».",
    orders_loading: "Загрузка…",
    cancel: "Отменить",
    cancel_confirm: "Отменить заказ «{title}»?",
    cancel_encoding_confirm: "Отменить заказ «{title}»? Уже готовые серии останутся.",
    dont_notify: "Не уведомлять",
    stop_waiting: "Не сообщать",
    try_other: "Попробовать другую версию",
    cancelled_ok: "Заказ отменён.",
    notify_off_ok: "Уведомления выключены.",
    answer_ok: "Ответ принят.",
    toast_ready: "Готово: «{title}» — можно смотреть",
    toast_ready_many: "Готово заказов: {n} — можно смотреть",
    done_at: "Готово · {time}",
    question_default: "Нужной озвучки нет — подготовить с другой?",
    answer_any: "Подготовить с другой",
    by_other: "заказал другой пользователь",
    // Статусы словами
    st_parsed: "Разбираем запрос",
    st_searching: "Ищем раздачу",
    st_proposed: "Ждёт заказа",
    st_waiting_release: "Ждём, когда появится раздача",
    st_search_failed: "Трекеры не ответили, повторим позже",
    st_awaiting_approval: "Ждёт одобрения владельца",
    st_approved: "Одобрен, скоро начнём",
    st_downloading: "Качается раздача",
    st_downloading_pct: "Качается раздача {pct} %",
    st_checking_audio: "Проверяем озвучку",
    st_awaiting_user: "Нужен ваш ответ",
    st_encoding: "Кодируется",
    st_encoding_pct: "Кодируется {pct} %",
    st_ready: "Готово",
    st_failed: "Не получилось",
    st_failed_reason: "Не получилось: {reason}",
    st_rejected: "Отклонён",
    st_rejected_reason: "Отклонён: {reason}",
    st_cancelled: "Отменён",
    tone_ready: "готово",
    tone_bad: "ошибка",
    tone_wait: "ждёт",
    tone_run: "в работе"
  };

  function format(template, params) {
    if (!params) return String(template);
    return String(template).replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : m));
  }
  function T(key, params) {
    const def = STR[key] !== undefined ? STR[key] : key;
    if (typeof window !== "undefined" && typeof window.tr === "function") return window.tr("order." + key, params, def);
    return format(def, params);
  }

  // ---- Чистые функции (без DOM) ----

  /** Русское множественное: 1 — one, 2–4 — few, остальное — many. */
  function pluralForm(n) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return "many";
    if (b === 1) return "one";
    if (b >= 2 && b <= 4) return "few";
    return "many";
  }

  function num(v) {
    if (v === null || v === undefined || v === "") return NaN;
    return Number(v);
  }

  /** Сколько ждать (секунды) с округлением до 5 мин: «меньше 5 мин», «40 мин», «1 ч 10 мин». Неизвестно → "". */
  function etaText(sec) {
    const v = num(sec);
    if (!Number.isFinite(v) || v < 0) return "";
    const m5 = Math.round(v / 300) * 5;
    if (m5 <= 0) return T("eta_lt5");
    if (m5 < 60) return T("min", { m: m5 });
    const h = Math.floor(m5 / 60);
    const m = m5 % 60;
    return m ? T("hour_min", { h, m }) : T("hour", { h });
  }

  const pad2 = n => String(n).padStart(2, "0");

  /** Время (unix-секунды) с округлением до 5 мин относительно now (мс): «около 21:40», «завтра около 09:15», «25.11 около 09:15». */
  function aroundText(unix, nowMs) {
    const v = num(unix);
    if (!Number.isFinite(v) || v <= 0) return "";
    const d = new Date(Math.round(v / 300) * 300 * 1000);
    const now = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
    const time = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(d) - day(now)) / 864e5);
    if (diff <= 0) return T("at_today", { time });
    if (diff === 1) return T("at_tomorrow", { time });
    return T("at_date", { time, date: pad2(d.getDate()) + "." + pad2(d.getMonth() + 1) });
  }

  /** «готово около 21:40» (или ""), см. aroundText. */
  function readyAtText(unix, nowMs) {
    const at = aroundText(unix, nowMs);
    return at ? T("ready_at", { at }) : "";
  }

  /** Номера серий → «5–10», «1–3, 5», «7». Пусто → "". */
  function episodesText(list) {
    if (!Array.isArray(list)) return "";
    const ns = [...new Set(list.map(Number).filter(n => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < ns.length; ) {
      let j = i;
      while (j + 1 < ns.length && ns[j + 1] === ns[j] + 1) j++;
      parts.push(j > i ? ns[i] + "–" + ns[j] : String(ns[i]));
      i = j + 1;
    }
    return parts.join(", ");
  }

  /** «серия 3» / «серии 5–10» (ready=true: «серия 3 готова» / «серии 1–4 готовы»). Пусто → "". */
  function episodesLabel(list, ready) {
    const eps = episodesText(list);
    if (!eps) return "";
    const one = /^\d+$/.test(eps);
    return T(ready ? (one ? "eps_ready_one" : "eps_ready_many") : one ? "eps_one" : "eps_many", { eps });
  }

  function countText(n, prefix) {
    return T(prefix + "_" + pluralForm(n), { n });
  }

  /** «2 ч 28 мин» для длительности фильма в минутах. */
  function runtimeText(min) {
    const v = num(min);
    if (!Number.isFinite(v) || v <= 0) return "";
    const h = Math.floor(v / 60);
    const m = Math.round(v % 60);
    if (!h) return T("min", { m });
    return m ? T("hour_min", { h, m }) : T("hour", { h });
  }

  /** Строка под названием: «2010 · Алехандро Гонсалес Иньярриту · 2 ч 28 мин», «Сериал · 2026 · сезон 1, 10 серий». */
  function filmMeta(film) {
    if (!film || typeof film !== "object") return "";
    const parts = [];
    const tv = film.type === "tv";
    if (tv) parts.push(T("series"));
    if (film.year) parts.push(String(film.year));
    if (film.director) parts.push(String(film.director));
    if (tv && film.season) {
      parts.push(film.season_episodes ? T("season_eps", { n: film.season, count: countText(Number(film.season_episodes), "ep") }) : T("season", { n: film.season }));
    }
    if (!tv && film.runtime_min) parts.push(runtimeText(film.runtime_min));
    return parts.filter(Boolean).join(" · ");
  }

  /** Состояние трекеров: «RuTracker ✓ 6 · Kinozal … · Rutor ✕». ok не задано — ещё ищет. */
  function providersLine(list) {
    if (!Array.isArray(list)) return "";
    return list
      .filter(p => p && p.name)
      .map(p => {
        if (p.ok === true) return String(p.name) + " ✓" + (Number.isFinite(Number(p.count)) && p.count !== null ? " " + Number(p.count) : "");
        if (p.ok === false) return String(p.name) + " ✕";
        return String(p.name) + " …";
      })
      .join(" · ");
  }

  /** Почему нельзя заказать (лимиты и очередь) или null. */
  function blockReason(limits, queue, nowMs) {
    const l = limits && typeof limits === "object" ? limits : null;
    if (l && l.can_order === false) {
      if (l.reason) return String(l.reason);
      const used = num(l.day_used), max = num(l.day_max), act = num(l.active), amax = num(l.active_max);
      if (Number.isFinite(max) && Number.isFinite(used) && used >= max) return T("limit_day", { used, max });
      if (Number.isFinite(amax) && Number.isFinite(act) && act >= amax) return T("limit_active", { active: act, max: amax });
      return T("limit_other");
    }
    const q = queue && typeof queue === "object" ? queue : null;
    if (q && q.full) {
      const at = aroundText(q.eta_at, nowMs);
      return at ? T("queue_full_at", { at }) : T("queue_full");
    }
    return null;
  }

  /** «Сегодня можно ещё 1 заказ», когда осталось 1–2 (иначе ""). */
  function limitLeftText(limits) {
    const l = limits && typeof limits === "object" ? limits : null;
    if (!l || l.can_order === false) return "";
    const used = num(l.day_used), max = num(l.day_max);
    if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0) return "";
    const left = max - used;
    if (left < 1 || left > 2) return "";
    return T(pluralForm(left) === "one" ? "limit_left_one" : "limit_left_few", { n: left });
  }

  /** «Очередь: 4 фильма, ваш заказ был бы готов около 23:10» (очередь пуста или нет прогноза → ""). */
  function queueNote(queue, nowMs) {
    const q = queue && typeof queue === "object" ? queue : null;
    const n = q ? num(q.length) : NaN;
    if (!q || q.full || !Number.isFinite(n) || n <= 0) return "";
    const at = aroundText(q.eta_at, nowMs);
    return at ? T("queue_note", { n: countText(n, "queue_films"), at }) : "";
  }

  /** Ответ lookup или GET order/:id → единый вид: { proposal, alternatives (с _idx — номер кандидата для submit), available, order_id }. */
  function normalizeLookup(r) {
    const o = r && typeof r === "object" ? r : {};
    const out = Object.assign({}, o);
    out.order_id = o.order_id || o.id || null;
    let proposal = o.proposal || null;
    let alts = Array.isArray(o.alternatives) ? o.alternatives : null;
    if (proposal) {
      proposal = Object.assign({}, proposal, { _idx: 0 });
      alts = (alts || []).map((c, i) => Object.assign({}, c, { _idx: i + 1 }));
    } else if (Array.isArray(o.candidates) && o.candidates.length) {
      const chosen = Number.isInteger(o.chosen) && o.chosen >= 0 && o.chosen < o.candidates.length ? o.chosen : 0;
      const all = o.candidates.map((c, i) => Object.assign({}, c, { _idx: i }));
      proposal = all[chosen];
      alts = alts ? alts.map((c, i) => Object.assign({}, c, { _idx: i + 1 })) : all.filter((c, i) => i !== chosen);
    }
    out.proposal = proposal;
    out.alternatives = (alts || []).filter(c => c && typeof c === "object");
    if (!Array.isArray(o.available)) {
      out.available = Array.isArray(o.ready) ? o.ready.map(x => Object.assign({ status: "ready" }, x)) : [];
    }
    return out;
  }

  const ACTIVE_ORDER = ["awaiting_approval", "approved", "downloading", "checking_audio", "awaiting_user", "encoding"];
  const ORDERED_STATUSES = ["parsed", "awaiting_approval", "approved", "downloading", "checking_audio", "awaiting_user", "encoding", "failed", "rejected", "cancelled"];

  /** Какой экран показать по ответу lookup / order:
      thinking | ready | partial | proposed | choices | not_found | waiting | search_failed | ordered | existing | error. */
  function lookupView(resp, nowMs) {
    if (!resp || typeof resp !== "object" || !resp.status) return { view: "error", canOrder: false, reason: null };
    const r = normalizeLookup(resp);
    const s = String(r.status);
    let view;
    // фильм уже заказан (этим или другим пользователем): показать заказ, а не новое предложение
    if (r.existing && r.order && ACTIVE_ORDER.includes(String(r.order.status))) return { view: "existing", canOrder: false, reason: null };
    if (s === "searching" || s === "parsed" && !r.film) view = "thinking";
    else if (s === "ready") view = "ready";
    else if (s === "partial") view = r.proposal ? "partial" : "ready";
    else if (s === "proposed") view = r.proposal ? "proposed" : "not_found";
    else if (s === "ambiguous") view = Array.isArray(r.choices) && r.choices.length ? "choices" : "not_found";
    else if (s === "not_found") view = "not_found";
    else if (s === "waiting_release") view = "waiting";
    else if (s === "search_failed") view = "search_failed";
    else if (ORDERED_STATUSES.includes(s)) view = "ordered";
    else view = "error";
    const reason = view === "proposed" || view === "partial" ? blockReason(r.limits, r.queue, nowMs) : null;
    return { view, canOrder: (view === "proposed" || view === "partial") && !reason && !!r.proposal, reason };
  }

  /** Готовые серии из available: номера (только status ready с episode). */
  function readyEpisodes(available) {
    return (Array.isArray(available) ? available : []).filter(a => a && a.status !== "encoding" && Number.isInteger(Number(a.episode)) && a.episode !== null).map(a => Number(a.episode));
  }

  /** Первый готовый файл из списка (available/ready), чтобы открыть просмотр. */
  function firstReady(list) {
    const rows = (Array.isArray(list) ? list : []).filter(a => a && a.ad_id && a.path && a.status !== "encoding");
    rows.sort((a, b) => (Number(a.episode) || 0) - (Number(b.episode) || 0));
    return rows[0] || null;
  }

  /** Адрес страницы просмотра — как у готового фильма в медиатеке (index.html: watch/<id>?f=<путь>). */
  function watchHref(item) {
    if (!item || !item.ad_id || !item.path) return null;
    return "watch/" + encodeURIComponent(String(item.ad_id)) + "?f=" + encodeURIComponent(String(item.path));
  }

  /** Постер: только адреса своего сервера (CSP img-src 'self'); путь TMDB «/x.jpg» — через прокси постеров. */
  function posterPath(p) {
    if (typeof p !== "string" || !p) return null;
    if (/^\/api\/[A-Za-z0-9/_.-]+$/.test(p)) return p;
    if (/^\/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(p)) return "/api/poster/img/w342" + p;
    return null;
  }

  /** Чипы кандидата: метка «BDRip 1080p · дубляж · 8 ГБ» по частям + «в кэше». */
  function candidateChips(c) {
    if (!c || typeof c !== "object") return [];
    const chips = [];
    if (c.label) {
      for (const part of String(c.label).split(" · ")) if (part.trim()) chips.push({ text: part.trim(), tone: "" });
    } else if (c.title) {
      chips.push({ text: String(c.title), tone: "" });
    }
    if (c.in_library) chips.push({ text: T("chip_in_library"), tone: "ok" });
    else if (c.cached) chips.push({ text: T("chip_cached"), tone: "ok" });
    return chips;
  }

  /** Строка запасного варианта справа: «≈ 30 мин · нет дубляжа». */
  function altNote(c) {
    if (!c) return "";
    const parts = [];
    const eta = etaText(c.eta_s);
    if (eta) parts.push(T("eta_short", { eta }));
    if (Array.isArray(c.reasons) && c.reasons.length) parts.push(c.reasons.map(String).join(", "));
    return parts.join(" · ");
  }

  /** Статус заказа словами: сначала status_text сервера, иначе по статусу и прогрессу. */
  function statusText(o) {
    if (!o || typeof o !== "object") return "";
    if (typeof o.status_text === "string" && o.status_text.trim()) return o.status_text.trim();
    const s = String(o.status || "");
    const p = num(o.progress);
    const pct = Number.isFinite(p) ? Math.max(0, Math.min(100, Math.round(p * 100))) : null;
    const reason = o.error && o.error.reason ? String(o.error.reason) : "";
    if (s === "downloading" && pct !== null) return T("st_downloading_pct", { pct });
    if (s === "encoding" && pct !== null) return T("st_encoding_pct", { pct });
    if (s === "failed" && reason) return T("st_failed_reason", { reason });
    if (s === "rejected" && reason) return T("st_rejected_reason", { reason });
    return STR["st_" + s] !== undefined ? T("st_" + s) : s;
  }

  /** Цвет и подпись чипа: ok (готово), bad (ошибка), wait (ждёт), run (в работе), "" (отменён). */
  function statusTone(status) {
    const s = String(status || "");
    if (s === "ready") return "ok";
    if (s === "failed" || s === "rejected") return "bad";
    if (s === "cancelled") return "";
    if (s === "awaiting_approval" || s === "awaiting_user" || s === "waiting_release" || s === "proposed" || s === "search_failed") return "wait";
    return "run";
  }

  const ETA_STATUSES = ["awaiting_approval", "approved", "downloading", "checking_audio", "encoding"];
  const CANCEL_STATUSES = ["proposed", "awaiting_approval", "approved", "downloading", "checking_audio", "awaiting_user", "encoding", "search_failed", "waiting_release"];

  function isActive(status) {
    return ETA_STATUSES.includes(String(status)) || status === "awaiting_user" || status === "searching" || status === "parsed";
  }

  /** Название заказа: «Бегущие по краю 2 · серии 5–10». */
  function orderTitle(o) {
    if (!o) return "";
    const title = (o.film && (o.film.title || o.film.original)) || o.query || "";
    const eps = o.want && Array.isArray(o.want.episodes) ? episodesLabel(o.want.episodes) : "";
    return eps ? title + " · " + eps : String(title);
  }

  /** Что можно сделать с заказом (для кнопок): { watch, cancel, cancelLabel, dontNotify, tryOther, answer }. */
  function orderActions(o) {
    const s = String((o && o.status) || "");
    const mine = !o || o.mine !== false;
    const watcher = !!(o && o.watcher && !o.mine);
    const ready = Array.isArray(o && o.ready) ? o.ready : [];
    const cands = Array.isArray(o && o.candidates) ? o.candidates : [];
    const chosen = Number.isInteger(o && o.chosen) ? o.chosen : 0;
    return {
      watch: ready.length ? firstReady(ready) : null,
      cancel: mine && CANCEL_STATUSES.includes(s),
      cancelLabel: s === "waiting_release" ? T("stop_waiting") : T("cancel"),
      dontNotify: watcher && s !== "ready" && s !== "cancelled" && s !== "failed" && s !== "rejected",
      tryOther: mine && s === "failed" && chosen + 1 < cands.length ? chosen + 1 : null,
      answer: mine && s === "awaiting_user"
    };
  }

  /** Подпись под названием: статус + «готово около 21:40» / «Готово · 19:12» / «Готовы 2 из 6 серий · остальные около 22:10». */
  function orderSub(o, nowMs) {
    if (!o) return "";
    const s = String(o.status || "");
    const ready = Array.isArray(o.ready) ? o.ready : [];
    const total = o.want && Array.isArray(o.want.episodes) ? o.want.episodes.length : 0;
    const at = ETA_STATUSES.includes(s) ? aroundText(o.eta_at, nowMs) : "";
    if (s === "encoding" && total > 1 && ready.length && ready.length < total && !o.status_text) {
      return T("ready_of", { n: ready.length, total }) + (at ? " · " + T("rest_at", { at }) : "");
    }
    if (s === "ready") {
      const t = num(o.updated_at);
      if (Number.isFinite(t) && t > 0) {
        const d = new Date((t > 1e12 ? t : t * 1000));
        return T("done_at", { time: pad2(d.getHours()) + ":" + pad2(d.getMinutes()) });
      }
      return T("st_ready");
    }
    const base = statusText(o);
    return at ? base + " · " + T("ready_at", { at }) : base;
  }

  /** Вопрос awaiting_user: { text, choices:[{id,label}] }; сервер может прислать order.question. */
  function questionOf(o) {
    const q = o && o.question && typeof o.question === "object" ? o.question : null;
    const choices = q && Array.isArray(q.choices)
      ? q.choices.map(c => (typeof c === "string" ? { id: c, label: c } : c && { id: String(c.id ?? c.choice ?? c.label), label: String(c.label ?? c.id) })).filter(c => c && c.id)
      : [];
    return {
      text: (q && q.text && String(q.text)) || (o && o.status_text) || T("question_default"),
      choices: choices.length ? choices : [{ id: "any", label: T("answer_any") }]
    };
  }

  /** Какие заказы стали готовыми с прошлого опроса (prev: Map id→status; первый опрос — ничего). */
  function newlyReady(prev, orders) {
    if (!prev || !prev.size) return [];
    return (Array.isArray(orders) ? orders : []).filter(o => o && o.status === "ready" && prev.has(o.id) && prev.get(o.id) !== "ready");
  }

  const pure = {
    STR, T, pluralForm, etaText, aroundText, readyAtText, episodesText, episodesLabel, runtimeText, filmMeta, providersLine,
    blockReason, limitLeftText, queueNote, normalizeLookup, lookupView, readyEpisodes, firstReady, watchHref, posterPath,
    candidateChips, altNote, statusText, statusTone, isActive, orderTitle, orderActions, orderSub, questionOf, newlyReady
  };

  if (typeof module === "object" && module && module.exports) {
    module.exports = pure;
    return;
  }
  if (typeof document === "undefined") return;
  window.SuslikOrder = pure;
  // Админка заказов берёт только чистые функции; страница сайта — с вкладками «Заказать» и «Мои заказы»
  if (!document.getElementById("orderTab") && !document.getElementById("ordersTab")) return;

  // ---- Страница ----

  const byId = id => document.getElementById(id);
  const url = p => (typeof apiUrl === "function" ? apiUrl(p) : p.replace(/^\//, "../"));
  const POLL_LOOKUP_MS = 1500;
  const POLL_LOOKUP_MAX_MS = 90000;
  const POLL_ORDERS_MS = 30000;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null && text !== "") e.textContent = String(text);
    return e;
  }
  function btn(text, cls, onClick) {
    const b = el("button", "sm-btn" + (cls ? " " + cls : ""), text);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }
  function toast(text, isError) {
    if (typeof showToast === "function") showToast(text, isError);
  }

  async function request(method, path, body) {
    let res;
    try {
      res = await fetch(url(path), {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined
      });
    } catch {
      return { status: 0, body: null, error: T("error_net") };
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    const error = res.ok ? null : (data && data.error) || "HTTP " + res.status;
    return { status: res.status, body: data, error };
  }

  function posterEl(film, small) {
    const box = el("div", "ord-poster" + (small ? " ord-poster-sm" : ""));
    const p = posterPath(film && film.poster);
    if (p) {
      const img = document.createElement("img");
      img.alt = "";
      img.decoding = "async";
      img.loading = "lazy";
      img.addEventListener("error", () => img.remove());
      img.src = url(p);
      box.append(img);
    }
    return box;
  }

  function chipsEl(chips) {
    const row = el("div", "ord-chips");
    for (const c of chips) row.append(el("span", "ord-chip" + (c.tone ? " " + c.tone : ""), c.text));
    return row;
  }

  function filmCard(film) {
    const card = el("div", "ord-card");
    const body = el("div", "ord-body");
    body.append(el("div", "ord-title", (film && (film.title || film.original)) || ""));
    const meta = filmMeta(film);
    if (meta) body.append(el("div", "ord-sub", meta));
    card.append(posterEl(film), body);
    return { card, body };
  }

  // ---- «Заказать» ----

  const look = { token: 0, timer: null, startedAt: 0, last: null };

  function resultBox() {
    return byId("orderResult");
  }

  function stopLookupPoll() {
    if (look.timer) clearTimeout(look.timer);
    look.timer = null;
  }

  async function runLookup(body) {
    stopLookupPoll();
    const token = ++look.token;
    look.last = null;
    look.startedAt = 0;
    renderThinking(null);
    const b = byId("orderBtn");
    if (b) b.disabled = true;
    const r = await request("POST", "/api/order/lookup", body);
    if (b) b.disabled = false;
    if (token !== look.token) return;
    if (!r.body || r.error) return renderError(r.error);
    showLookup(r.body, token);
  }

  function showLookup(data, token) {
    // Опрос заказа отдаёт Order — лимиты, очередь и готовое берём из первого ответа lookup
    const merged = Object.assign({}, look.last || {}, data);
    if (look.last && !data.limits) merged.limits = look.last.limits;
    if (look.last && !data.queue) merged.queue = look.last.queue;
    look.last = merged;
    const st = lookupView(merged);
    if (st.view === "thinking") {
      renderThinking(merged);
      const id = merged.order_id || merged.id;
      if (!id) return;
      if (!look.startedAt) look.startedAt = Date.now();
      if (Date.now() - look.startedAt > POLL_LOOKUP_MAX_MS) {
        look.startedAt = 0;
        return renderMessage(T("search_slow"), merged.film);
      }
      look.timer = setTimeout(async () => {
        const r = await request("GET", "/api/order/" + encodeURIComponent(id));
        if (token !== look.token) return;
        if (!r.body || r.error) return renderError(r.error);
        showLookup(r.body, token);
      }, POLL_LOOKUP_MS);
      return;
    }
    look.startedAt = 0;
    // нормализованный вид: у предложения и запасных — _idx (номер раздачи для submit); без него «Выбрать» заказывает главную
    renderLookup(normalizeLookup(merged), st);
  }

  function renderThinking(data) {
    const box = resultBox();
    if (!box) return;
    const wrap = el("div", "ord-thinking");
    const skel = el("div", "ord-card ord-skel");
    skel.append(el("div", "ord-poster"), el("div", "ord-skel-lines"));
    wrap.append(skel);
    const film = data && data.film;
    wrap.append(el("div", "ord-sub", film && film.title ? T("found_searching", { title: film.title, year: film.year ? " (" + film.year + ")" : "" }) : T("looking_film")));
    const prov = providersLine(data && data.providers);
    if (prov) wrap.append(el("div", "ord-sub ord-providers", prov));
    box.replaceChildren(wrap);
  }

  function renderError(text) {
    const box = resultBox();
    if (!box) return;
    box.replaceChildren(el("div", "status error", T("error", { reason: text || T("error_net") })));
  }

  function renderMessage(text, film) {
    const box = resultBox();
    if (!box) return;
    if (film) {
      const { card, body } = filmCard(film);
      body.append(el("p", "ord-note", text));
      box.replaceChildren(card);
    } else box.replaceChildren(el("p", "ord-note", text));
  }

  function actionsOf(...items) {
    const row = el("div", "ord-actions");
    row.append(...items);
    return row;
  }

  function watchLink(item, label) {
    const href = watchHref(item);
    if (!href) return null;
    const a = el("a", "sm-btn sm-btn-primary ord-watch", label || T("watch"));
    a.href = href;
    return a;
  }

  function proposalBlock(r, st, epsWanted) {
    const frag = el("div", "ord-proposal");
    const p = r.proposal;
    frag.append(chipsEl(candidateChips(p)));
    if (Array.isArray(p.reasons) && p.reasons.length) frag.append(el("div", "ord-reason", p.reasons.map(String).join(", ")));
    const eta = etaText(r.eta_s ?? p.eta_s);
    if (eta) frag.append(el("div", "ord-sub", T("eta_in", { eta })));
    const actions = el("div", "ord-actions");
    const label = epsWanted ? T("order_eps", { eps: epsWanted }) : T("order_btn");
    const orderBtn = btn(label, "sm-btn-primary", () => submitOrder(r, p._idx, orderBtn));
    orderBtn.disabled = !st.canOrder;
    actions.append(orderBtn);
    const alts = r.alternatives.slice(0, 3);
    let altBox = null;
    if (alts.length) {
      const toggle = btn(T("other_version"), "ord-ghost", () => {
        const open = altBox.classList.toggle("hidden") === false;
        toggle.textContent = open ? T("other_version_hide") : T("other_version");
        toggle.setAttribute("aria-expanded", String(open));
      });
      toggle.setAttribute("aria-expanded", "false");
      actions.append(toggle);
      altBox = el("div", "ord-alts hidden");
      for (const c of alts) {
        const row = el("div", "ord-alt");
        const left = el("div", "ord-alt-main");
        left.append(el("span", "ord-alt-label", c.label || c.title || ""), el("span", "ord-alt-note", altNote(c)));
        const pick = btn(T("choose"), "sm-btn-sm", () => submitOrder(r, c._idx, pick));
        pick.disabled = !st.canOrder;
        row.append(left, pick);
        altBox.append(row);
      }
    }
    frag.append(actions);
    if (st.reason) frag.append(el("div", "ord-reason ord-block", st.reason));
    else {
      const left = limitLeftText(r.limits);
      if (left) frag.append(el("div", "ord-sub", left));
    }
    if (altBox) frag.append(altBox);
    const qn = queueNote(r.queue);
    if (qn) frag.append(el("div", "ord-sub", qn));
    return frag;
  }

  function renderLookup(r, st) {
    const box = resultBox();
    if (!box) return;
    if (st.view === "error") return renderError(r.error);
    if (st.view === "choices") {
      const wrap = el("div", "ord-choices");
      wrap.append(el("div", "ord-cap", T("did_you_mean")));
      for (const c of r.choices.slice(0, 4)) {
        const b = el("button", "ord-card ord-choice");
        b.type = "button";
        const body = el("div", "ord-body");
        body.append(el("div", "ord-title", c.title || ""));
        const meta = [c.year, c.director, c.genre, c.country].filter(Boolean).map(String).join(" · ");
        if (meta) body.append(el("div", "ord-sub", meta));
        b.append(posterEl(c, true), body);
        b.addEventListener("click", () => runLookup({ tmdb: { type: c.type, id: c.id } }));
        wrap.append(b);
      }
      return box.replaceChildren(wrap);
    }
    if (!r.film && (st.view === "not_found" || st.view === "waiting")) {
      return box.replaceChildren(el("p", "ord-note", T("film_not_found")));
    }
    const { card, body } = filmCard(r.film);
    const readyItem = firstReady(r.available);
    const readyEps = readyEpisodes(r.available);
    const encoding = (Array.isArray(r.available) ? r.available : []).filter(a => a && a.status === "encoding");

    if (st.view === "ready" || st.view === "partial") {
      if (readyItem) {
        body.append(chipsEl([{ text: readyEps.length && r.film && r.film.type === "tv" ? episodesLabel(readyEps, true) : T("chip_ready"), tone: "ok" }]));
        const a = watchLink(readyItem);
        if (a) body.append(actionsOf(a));
      } else if (encoding.length) {
        const eta = Math.max(...encoding.map(a => Number(a.eta_s) || 0));
        body.append(chipsEl([{ text: T("chip_preparing"), tone: "wait" }]));
        const e = etaText(eta);
        if (e) body.append(el("div", "ord-sub", T("eta_in", { eta: e })));
      }
      if (st.view === "partial" && r.proposal) {
        const eps = Array.isArray(r.missing_episodes) && r.missing_episodes.length ? r.missing_episodes : null;
        const head = eps ? episodesLabel(eps) : "";
        if (head) body.append(el("div", "ord-sub ord-sub-head", head.charAt(0).toUpperCase() + head.slice(1)));
        body.append(proposalBlock(r, st, eps ? episodesLabel(eps) : ""));
      }
    } else if (st.view === "proposed") {
      body.append(proposalBlock(r, st, ""));
    } else if (st.view === "existing") {
      renderExisting(body, r);
    } else if (st.view === "not_found") {
      body.append(el("p", "ord-note", T("not_found")));
      const id = r.order_id;
      if (id) {
        const b = btn(T("notify_me"), "ord-ghost", async () => {
          b.disabled = true;
          const res = await request("POST", "/api/order/" + encodeURIComponent(id) + "/submit", {});
          if (res.error) {
            b.disabled = false;
            return toast(T("error", { reason: res.error }), true);
          }
          b.replaceWith(el("p", "ord-note", T("will_notify")));
          refreshOrders();
        });
        body.append(actionsOf(b));
      }
    } else if (st.view === "waiting") {
      body.append(el("p", "ord-note", T("will_notify")));
    } else if (st.view === "search_failed") {
      body.append(el("p", "ord-note", T("search_failed")));
      const b = btn(T("retry"), "", () => {
        const q = byId("orderInput");
        if (q && q.value.trim()) runLookup({ query: q.value.trim() });
        else if (r.film) runLookup({ tmdb: { type: r.film.type, id: r.film.id } });
      });
      body.append(actionsOf(b));
    } else if (st.view === "ordered") {
      renderOrdered(body, r);
    }
    box.replaceChildren(card);
  }

  /** Уже оформленный заказ того же фильма: статус, какая версия готовится; автор и админ могут сменить версию. */
  function renderExisting(body, r) {
    const o = r.order || {};
    body.append(el("div", "ord-title-sm", T("existing_title")));
    body.append(el("div", "ord-sub", orderSub(Object.assign({ film: r.film }, o))));
    const all = [r.proposal].concat(r.alternatives || []).filter(Boolean);
    const chosen = Number.isInteger(o.chosen) ? o.chosen : 0;
    const cur = all.find(c => c._idx === chosen);
    if (cur) body.append(el("div", "ord-sub", T("existing_current", { label: cur.label || cur.title || "" })));
    const actions = el("div", "ord-actions");
    if (!o.mine && !o.can_switch) actions.append(btn(T("also_wait"), "sm-btn-primary", () => submitOrder(r, undefined, null)));
    actions.append(btn(T("to_orders"), "", () => setTab("orders")));
    body.append(actions);
    const others = all.filter(c => c._idx !== chosen).slice(0, 3);
    if (o.can_switch && others.length) {
      body.append(el("div", "ord-cap", T("other_versions")));
      const box = el("div", "ord-alts");
      for (const c of others) {
        const row = el("div", "ord-alt");
        const left = el("div", "ord-alt-main");
        left.append(el("span", "ord-alt-label", c.label || c.title || ""), el("span", "ord-alt-note", altNote(c)));
        const pick = btn(T("switch_btn"), "sm-btn-sm", () => switchOrderVersion(r, c._idx, pick));
        row.append(left, pick);
        box.append(row);
      }
      body.append(box);
    }
  }

  async function switchOrderVersion(r, idx, button) {
    const id = (r.order && r.order.id) || r.order_id;
    if (!id || !Number.isInteger(idx)) return;
    if (!window.confirm(T("switch_confirm"))) return;
    if (button) button.disabled = true;
    const res = await request("POST", "/api/order/" + encodeURIComponent(id) + "/submit", { candidate: idx });
    if (res.error || !res.body) {
      if (button) button.disabled = false;
      return toast(T("error", { reason: res.error || T("error_net") }), true);
    }
    toast(T("switched"));
    const box = resultBox();
    if (box) {
      const { card, body } = filmCard(r.film);
      const o = Object.assign({}, r, r.order || {}, res.body, { eta_at: res.body.eta_s ? Math.floor(Date.now() / 1000) + Number(res.body.eta_s) : null });
      body.append(el("div", "ord-title-sm", T("switched")));
      renderOrdered(body, o);
      box.replaceChildren(card);
    }
    refreshOrders();
  }

  function renderOrdered(body, o) {
    body.append(el("div", "ord-sub", orderSub(o)));
    const actions = el("div", "ord-actions");
    const to = btn(T("to_orders"), "", () => setTab("orders"));
    actions.append(to);
    body.append(actions);
  }

  async function submitOrder(r, idx, button) {
    const id = r.order_id;
    if (!id) return;
    if (button) button.disabled = true;
    const res = await request("POST", "/api/order/" + encodeURIComponent(id) + "/submit", Number.isInteger(idx) && idx >= 0 ? { candidate: idx } : {});
    if (res.error || !res.body) {
      if (button) button.disabled = false;
      return toast(T("error", { reason: res.error || T("error_net") }), true);
    }
    toast(T("ordered"));
    const box = resultBox();
    if (box) {
      const { card, body } = filmCard(r.film);
      const o = Object.assign({}, r, res.body, { eta_at: res.body.eta_s ? Math.floor(Date.now() / 1000) + Number(res.body.eta_s) : null });
      body.append(el("div", "ord-title-sm", T("ordered")));
      renderOrdered(body, o);
      box.replaceChildren(card);
    }
    refreshOrders();
  }

  // ---- «Мои заказы» ----

  const mine = { timer: null, prev: new Map(), loading: false, orders: [], unseen: 0, disabled: false, seenSent: new Set() };

  function ordersVisible() {
    const t = byId("ordersTab");
    return !!t && !t.classList.contains("hidden");
  }

  function setBadge(n) {
    const b = byId("ordersBadge");
    if (b) b.textContent = n > 0 ? String(n) : "";
  }

  function authed() {
    return document.body && document.body.classList.contains("authenticated");
  }

  async function refreshOrders() {
    if (mine.loading || mine.disabled || !authed()) return;
    mine.loading = true;
    const r = await request("GET", "/api/orders");
    mine.loading = false;
    if (r.status === 404) {
      // сервер без заказов: прячем вкладки, опрос не нужен
      mine.disabled = true;
      for (const id of ["showOrderTab", "showOrdersTab"]) if (byId(id)) byId(id).classList.add("hidden");
      return;
    }
    if (!r.body || r.error) {
      if (ordersVisible()) {
        const s = byId("ordersStatus");
        if (s) {
          s.textContent = T("error", { reason: r.error || T("error_net") });
          s.className = "status error";
        }
      }
      return;
    }
    const orders = Array.isArray(r.body.orders) ? r.body.orders : [];
    const fresh = newlyReady(mine.prev, orders);
    if (fresh.length === 1) toast(T("toast_ready", { title: orderTitle(fresh[0]) }));
    else if (fresh.length > 1) toast(T("toast_ready_many", { n: fresh.length }));
    mine.prev = new Map(orders.map(o => [o.id, o.status]));
    mine.orders = orders;
    mine.unseen = Number(r.body.unseen_ready) || 0;
    setBadge(mine.unseen);
    if (ordersVisible()) {
      renderOrders();
      markSeen();
    }
  }

  async function sendSeen(id) {
    if (!id || mine.seenSent.has(id)) return;
    mine.seenSent.add(id);
    const r = await request("POST", "/api/orders/" + encodeURIComponent(id) + "/seen");
    if (r.error) mine.seenSent.delete(id);
    else {
      mine.unseen = Math.max(0, mine.unseen - 1);
      setBadge(mine.unseen);
    }
  }

  // Открыли «Мои заказы» — готовые, помеченные сервером как непросмотренные (seen:false), считаем увиденными
  function markSeen() {
    for (const o of mine.orders) if (o && o.status === "ready" && o.seen === false) sendSeen(o.id);
  }

  function renderOrders() {
    const list = byId("ordersList");
    const status = byId("ordersStatus");
    if (!list) return;
    if (status) {
      status.textContent = mine.orders.length ? "" : T("orders_empty");
      status.className = "status";
    }
    list.replaceChildren(...mine.orders.map(orderRow));
  }

  async function act(button, path, body, okText) {
    if (button) button.disabled = true;
    const r = await request("POST", path, body);
    if (button) button.disabled = false;
    if (r.error) return toast(T("error", { reason: r.error }), true);
    if (okText) toast(okText);
    refreshOrders();
  }

  function orderRow(o) {
    const row = el("article", "ord-card ord-row");
    const body = el("div", "ord-body");
    body.append(el("div", "ord-title", orderTitle(o)));
    if (o.watcher && !o.mine) body.append(el("div", "ord-sub ord-muted", T("by_other")));
    body.append(el("div", "ord-sub", orderSub(o)));
    const p = num(o.progress);
    if (Number.isFinite(p) && isActive(o.status) && o.status !== "awaiting_user") {
      const bar = el("div", "ord-bar");
      const fill = el("i");
      fill.style.width = Math.max(0, Math.min(100, Math.round(p * 100))) + "%";
      bar.append(fill);
      body.append(bar);
    }
    const a = orderActions(o);
    const id = encodeURIComponent(o.id);
    const actions = el("div", "ord-actions");
    const tone = statusTone(o.status);
    if (tone) actions.append(el("span", "ord-chip " + tone, T(tone === "ok" ? "tone_ready" : tone === "bad" ? "tone_bad" : tone === "wait" ? "tone_wait" : "tone_run")));
    if (a.watch) {
      const total = o.want && Array.isArray(o.want.episodes) ? o.want.episodes.length : 0;
      const eps = (o.ready || []).map(x => x.episode).filter(x => x !== null && x !== undefined);
      const label = o.status !== "ready" && total > 1 && eps.length ? T("watch_eps", { eps: episodesText(eps) }) : T("watch");
      const link = watchLink(a.watch, label);
      if (link) {
        if (o.status === "ready") link.addEventListener("click", () => sendSeen(o.id));
        actions.append(link);
      }
    }
    if (a.answer) {
      const q = questionOf(o);
      body.append(el("div", "ord-reason", q.text));
      for (const c of q.choices) {
        const b = btn(c.label, "sm-btn-primary", () => act(b, "/api/order/" + id + "/answer", { choice: c.id }, T("answer_ok")));
        actions.append(b);
      }
    }
    if (a.tryOther !== null) {
      const b = btn(T("try_other"), "", () => act(b, "/api/order/" + id + "/submit", { candidate: a.tryOther }, T("ordered")));
      actions.append(b);
    }
    if (a.dontNotify) {
      const b = btn(T("dont_notify"), "ord-ghost", () => act(b, "/api/order/" + id + "/notify", { on: false }, T("notify_off_ok")));
      actions.append(b);
    }
    if (a.cancel) {
      const b = btn(a.cancelLabel, "ord-ghost", () => {
        const title = orderTitle(o);
        if (!window.confirm(T(o.status === "encoding" ? "cancel_encoding_confirm" : "cancel_confirm", { title }))) return;
        act(b, "/api/order/" + id + "/cancel", null, T("cancelled_ok"));
      });
      actions.append(b);
    }
    body.append(actions);
    row.append(posterEl(o.film, true), body);
    return row;
  }

  function startOrdersPoll() {
    if (mine.timer) clearTimeout(mine.timer);
    const tick = async () => {
      if (!document.hidden) await refreshOrders();
      if (!mine.disabled) mine.timer = setTimeout(tick, POLL_ORDERS_MS);
    };
    mine.timer = setTimeout(tick, POLL_ORDERS_MS);
  }

  // ---- Подключение к странице ----

  const form = byId("orderForm");
  if (form) {
    form.addEventListener("submit", e => {
      e.preventDefault();
      const q = byId("orderInput");
      const text = q ? q.value.trim() : "";
      if (text) runLookup({ query: text });
    });
  }
  if (byId("showOrderTab")) byId("showOrderTab").addEventListener("click", () => setTab("order"));
  if (byId("showOrdersTab")) byId("showOrdersTab").addEventListener("click", () => setTab("orders"));
  if (byId("ordersRefresh")) byId("ordersRefresh").addEventListener("click", () => refreshOrders());

  if (typeof setTab === "function") {
    const baseSetTab = setTab;
    setTab = function (tab) {
      const r = baseSetTab.apply(this, arguments);
      try {
        if (tab !== "order") stopLookupPoll();
        if (tab === "order") setTimeout(() => { try { byId("orderInput").focus(); } catch (e) {} }, 50);
        if (tab === "orders") {
          if (!mine.orders.length) {
            const s = byId("ordersStatus");
            if (s) s.textContent = T("orders_loading");
          }
          renderOrders();
          refreshOrders();
          markSeen();
        }
      } catch (e) {
        console.warn("order.js", e);
      }
      return r;
    };
  }

  // вернулись на вкладку — свежие заказы, но не чаще раза в 15 с (переключение туда-сюда не шлёт запросы)
  let visibleAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || Date.now() - visibleAt < 15000) return;
    visibleAt = Date.now();
    refreshOrders();
  });
  // Первый опрос — когда страница поняла, что вход выполнен (showApp шлёт «suslik-authed»), без опроса раз в 0,5 с
  let started = false;
  function first() {
    if (started) return;
    started = true;
    refreshOrders();
    startOrdersPoll();
  }
  if (authed()) first();
  else document.addEventListener("suslik-authed", first, { once: true });
})();

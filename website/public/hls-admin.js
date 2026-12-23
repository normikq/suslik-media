/* Админка HLS (docs/HLS-CLIENT.md, T6): очередь кодирования, готовые видео, место на CDN.
   Данные — GET api/hls/admin/state, действия — POST api/hls/admin/{retry,reencode,delete,restore,cancel,clear}.
   Внешний скрипт без инлайна (CSP сайта: script-src 'self'). Чистые функции экспортируются для тестов в Node. */
(function () {
  "use strict";

  const REFRESH_MS = 10000;
  const REFRESH_BUSY_MS = 3000; // что-то кодируется — чаще, чтобы полоса прогресса шла плавно (воркер шлёт раз в 2 с)

  // ---- Чистые функции (без DOM) ----

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b === 1) return one;
    if (b >= 2 && b <= 4) return few;
    return many;
  }

  /** Размер в байтах: «512 Б», «1,5 ГБ», «120 МБ». Нет числа → «—». */
  function formatBytes(n) {
    const v = Number(n);
    if (n === null || n === undefined || n === "" || !Number.isFinite(v) || v < 0) return "—";
    const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
    let x = v;
    let i = 0;
    while (x >= 1024 && i < units.length - 1) {
      x /= 1024;
      i++;
    }
    const text = i === 0 || x >= 100 ? String(Math.round(x)) : x.toFixed(1).replace(/\.0$/, "").replace(".", ",");
    return `${text} ${units[i]}`;
  }

  /** Сколько осталось (секунды): «меньше минуты», «12 мин», «1 ч 5 мин». Неизвестно → «—». */
  function formatEta(s) {
    const v = Number(s);
    if (s === null || s === undefined || s === "" || !Number.isFinite(v) || v < 0) return "—";
    if (v < 60) return "меньше минуты";
    const min = Math.round(v / 60);
    if (min < 60) return `${min} мин`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h} ч ${m} мин` : `${h} ч`;
  }

  /** Длительность фильма (мс): «1 ч 52 мин», «45 мин». */
  function formatDuration(ms) {
    const v = Number(ms);
    if (!ms || !Number.isFinite(v) || v <= 0) return "—";
    return formatEta(v / 1000);
  }

  /** Как давно (unix-секунды относительно now): «только что», «5 мин назад», «3 ч назад», «2 дня назад». */
  function formatAgo(at, now) {
    const t = Number(at);
    if (!at || !Number.isFinite(t)) return "никогда";
    const d = Math.max(0, Math.round(Number(now) - t));
    if (d < 60) return "только что";
    if (d < 3600) return `${Math.floor(d / 60)} мин назад`;
    if (d < 86400) return `${Math.floor(d / 3600)} ч назад`;
    const days = Math.floor(d / 86400);
    return `${days} ${plural(days, "день", "дня", "дней")} назад`;
  }

  /** Доля used/total в процентах (целое) или null. */
  function percent(used, total) {
    const u = Number(used);
    const t = Number(total);
    if (!Number.isFinite(u) || !Number.isFinite(t) || t <= 0 || u < 0) return null;
    return Math.min(100, Math.round((u / t) * 100));
  }

  /** Прогресс задания 0..1 → целые проценты 0..100. */
  function progressPercent(p) {
    const v = Number(p);
    if (!Number.isFinite(v) || v <= 0) return 0;
    return Math.min(100, Math.round(v * 100));
  }

  /** Последняя часть пути файла. */
  function fileName(path) {
    const s = String(path || "");
    return s.split(/[\\/]/).filter(Boolean).pop() || s || "—";
  }

  const STATES = { queued: "В очереди", running: "Кодируется", failed: "Ошибка" };
  const STAGES = {
    mirror: "получение ссылки",
    probe: "разбор файла",
    fingerprint: "проверка содержимого",
    wait: "ждёт такой же файл",
    encode: "кодирование",
    verify: "проверка",
    upload_wait: "ждёт загрузки на CDN",
    upload: "загрузка на CDN",
    done: "готово"
  };
  const PRIORITIES = ["Смотрят сейчас", "Следующие серии", "Новая раздача", "Остальное", "Улучшение качества"];
  const PROFILE_STATUS = { ready: "готово", encoding: "кодируется", queued: "в очереди", failed: "ошибка", cold: "в архиве", restoring: "достаём из архива" };

  const stateText = s => STATES[s] || String(s || "—");
  const stageText = s => (s ? STAGES[s] || String(s) : "");
  // у заданий «звук» (§18) приоритет 1 — «кто-то смотрит этот фильм», 3 — обычный; номера видео-очереди к ним не подходят
  const AUDIO_PRIORITIES = { 0: "Смотрят сейчас", 1: "Смотрят сейчас", 3: "Фоном" };
  const priorityText = (p, type) => (type === "audio" && AUDIO_PRIORITIES[Number(p)]) || PRIORITIES[Number(p)] || `Приоритет ${p}`;
  const profileStatusText = s => PROFILE_STATUS[s] || String(s || "—");

  /** Понятный текст ошибки по HTTP-коду и телу {error, code}. status 0 — нет связи. */
  function errorText(status, body) {
    const code = body && typeof body === "object" ? body.code : null;
    const msg = body && typeof body === "object" && typeof body.error === "string" ? body.error : "";
    if (!status) return "Нет связи с сервером.";
    if (status === 401) return "Нужно войти на сайт.";
    if (status === 403) return code === "forbidden" || !msg ? "Нет доступа." : msg;
    if (code === "already_queued") return "Перекодирование уже в очереди.";
    if (code === "not_cold") return "Этой версии нет в архиве.";
    if (status === 409 || code === "busy") return "Задание сейчас в работе. Попробуйте позже.";
    if (code === "unknown_job") return "Задания уже нет.";
    if (code === "unknown_asset") return "Запись уже удалена.";
    if (code === "unknown_profile") return "Этой версии уже нет.";
    if (code === "unknown_file") return "Файла больше нет в раздаче.";
    if (code === "not_configured" || status === 503) return "HLS на сервере не настроен.";
    if (status === 429) return "Слишком много запросов. Подождите минуту.";
    if (status >= 500) return "Ошибка сервера. Попробуйте позже.";
    return msg || `Ошибка ${status}.`;
  }

  /** Что не задано в .env (по полю configured). */
  function missingConfig(configured) {
    const names = { cdn_url: "HLS_CDN_URL", sign_secret: "HLS_SIGN_SECRET", worker_token: "HLS_WORKER_TOKEN", cdn_token: "HLS_CDN_TOKEN" };
    const c = configured || {};
    return Object.keys(names).filter(k => !c[k]).map(k => names[k]);
  }

  /** hls_id ассетов, у которых перекодирование уже в очереди (кнопку блокируем). */
  function reencodingAssets(queue) {
    const set = new Set();
    for (const j of Array.isArray(queue) ? queue : []) {
      if (!j || !j.force || j.state === "failed") continue;
      if (j.replaces) set.add(j.replaces);
      if (j.hls_id) set.add(j.hls_id);
    }
    return set;
  }

  /** Сдвиг в секундах для людей: «−4,2 с», «+1 с»; 0 — пусто. */
  function offsetText(ms) {
    const n = Number(ms) || 0;
    if (!n) return "";
    const s = (Math.abs(n) / 1000).toFixed(1).replace(/\.0$/, "").replace(".", ",");
    return (n < 0 ? "\u2212" : "+") + s + " с";
  }

  /** Задание «звук» (§18): «Озвучки: HDRezka, LostFilm». */
  function audioJobText(j) {
    const names = (j && Array.isArray(j.tracks) ? j.tracks : []).map(t => (t && (t.name || t.key)) || "").filter(Boolean);
    return names.length ? (names.length === 1 ? "Озвучка: " : "Озвучки: ") + names.join(", ") : "Озвучки";
  }

  /** Внешняя озвучка ассета: «HDRezka — x0, ru, сдвиг −4,2 с, в v1» или «… ещё не готова». */
  function externalText(x) {
    if (!x) return "";
    const bits = [x.dir];
    if (x.language) bits.push(x.language);
    const off = offsetText(x.offset_ms);
    if (off) bits.push("сдвиг " + off);
    bits.push(x.kind === "custom" ? "добавлена пользователем" : "из раздачи");
    const where = Array.isArray(x.profiles) && x.profiles.length ? "в " + x.profiles.join(", ") : "ещё не готова";
    return `${x.name || x.key} — ${bits.join(", ")}, ${where}`;
  }

  /** Задание взято воркером и аренда жива (§19: «Остановить», а не «Убрать»). now — секунды. */
  function isLiveJob(j, now) {
    return !!j && j.state === "running" && (Number(j.leased_until) || 0) > now;
  }

  /** Кнопка снятия задания: «Остановить» (кодируется) или «Убрать» (ждёт, упало). */
  function cancelLabel(j, now) {
    return isLiveJob(j, now) ? "Остановить" : "Убрать";
  }

  /** Подтверждение снятия задания. */
  function cancelConfirmText(j, now) {
    const file = "«" + fileName(j && j.path) + "»";
    const audio = !!j && j.type === "audio";
    if (isLiveJob(j, now)) {
      return `Остановить ${audio ? "кодирование озвучек для" : "кодирование"} ${file}? Кодировщик бросит работу, сделанное пропадёт.`;
    }
    return `Убрать из очереди ${audio ? "озвучки для " : ""}${file}?`;
  }

  /** Сколько заданий уберёт «Очистить очередь»: ждущие и упавшие (взятые воркером не трогаются). */
  function clearableCount(queue, now) {
    return (Array.isArray(queue) ? queue : []).filter(j => j && !isLiveJob(j, now)).length;
  }

  /** Подтверждение «Очистить очередь» с числом заданий. */
  function clearConfirmText(n) {
    return `Убрать из очереди ${n} ${plural(n, "задание", "задания", "заданий")} (ждут или с ошибкой)? Те, что сейчас кодируются, останутся.`;
  }

  const api = { isLiveJob, cancelLabel, cancelConfirmText, clearableCount, clearConfirmText, offsetText, audioJobText, externalText, reencodingAssets, formatBytes, formatEta, formatDuration, formatAgo, percent, progressPercent, fileName, stateText, stageText, priorityText, profileStatusText, errorText, missingConfig };

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
    return;
  }
  if (typeof document === "undefined") return;

  // ---- Страница ----

  const $ = id => document.getElementById(id);
  let timer = null;
  let busy = false; // в очереди есть задание в работе
  let loading = false;
  let lastOk = 0;
  let toastTimer = null;
  let clearable = 0;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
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

  function showAuth(status) {
    $("app").classList.add("hidden");
    $("loading").classList.add("hidden");
    $("authPanel").classList.remove("hidden");
    if (status === 401) {
      $("authText").textContent = "Чтобы открыть эту страницу, войдите через Discord как администратор.";
      $("loginLink").href = "api/auth/discord/start?return=" + encodeURIComponent(location.pathname);
      $("authLink").classList.remove("hidden");
    } else {
      $("authText").textContent = "Нет доступа: страница только для администратора медиатеки.";
      $("authLink").classList.add("hidden");
    }
  }

  async function load() {
    if (loading) return;
    loading = true;
    $("refresh").disabled = true;
    const r = await request("GET", "api/hls/admin/state");
    loading = false;
    $("refresh").disabled = false;
    if (r.status === 401 || r.status === 403) {
      stop();
      showAuth(r.status);
      return;
    }
    if (r.status !== 200 || !r.body) {
      $("loading").classList.add("hidden");
      const box = $("loadError");
      box.textContent = "Не удалось обновить: " + errorText(r.status, r.body) + (lastOk ? " Показаны прежние данные." : "");
      box.classList.remove("hidden");
      return;
    }
    lastOk = Date.now();
    $("loadError").classList.add("hidden");
    $("authPanel").classList.add("hidden");
    $("loading").classList.add("hidden");
    $("app").classList.remove("hidden");
    render(r.body);
    busy = Number(r.body.totals?.running) > 0;
    $("updated").textContent = "Обновлено в " + new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  async function act(button, path, body, okText) {
    button.disabled = true;
    const r = await request("POST", path, body);
    button.disabled = false;
    if (r.status === 200) {
      toast(okText);
      load();
    } else if (r.status === 401) {
      showAuth(401);
    } else {
      toast(errorText(r.status, r.body), true);
    }
  }

  function render(s) {
    const now = s.now || Math.floor(Date.now() / 1000);

    // Состояние
    $("enabledText").textContent = s.enabled ? "HLS включён." : "HLS выключен (HLS_ENABLED в .env). Сайт и приложения играют как раньше.";
    $("enabledText").className = s.enabled ? "ok" : "warn";
    const miss = missingConfig(s.configured);
    const cn = $("configNotice");
    if (miss.length) {
      cn.textContent = "Не задано в .env: " + miss.join(", ") + ".";
      cn.classList.remove("hidden");
    } else {
      cn.classList.add("hidden");
    }
    const t = s.totals || {};
    const totals = $("totals");
    totals.replaceChildren();
    for (const [value, label] of [
      [t.queued, "в очереди"],
      [t.running, "кодируется"],
      [t.failed, "с ошибкой"],
      [t.ready, "готово"],
      [t.assets, "всего записей"],
      [formatBytes(t.bytes), "занимают"],
      ...(t.archived ? [[t.archived, "в архиве"], [formatBytes(t.archive_bytes), "в архиве занимают"]] : []),
      ...(t.cold || t.restoring ? [[(t.cold || 0) + (t.restoring || 0), "только в архиве"]] : [])
    ]) {
      const box = el("div", "stat");
      box.append(el("b", null, value ?? 0), el("span", null, label));
      totals.append(box);
    }

    // CDN
    const cdn = $("cdn");
    cdn.replaceChildren();
    if (!s.cdn) {
      $("cdnAt").textContent = "";
      cdn.append(el("p", "muted", "CDN ещё не присылал данных."));
    } else {
      const c = s.cdn;
      const p = percent(c.disk_used, c.disk_total);
      $("cdnAt").textContent = "обновлено " + formatAgo(c.received_at || c.at, now);
      cdn.append(el("div", null, `Занято ${formatBytes(c.disk_used)} из ${formatBytes(c.disk_total)}` + (p === null ? "" : ` (${p}%)`)));
      const bar = el("div", "bar" + (p !== null && p >= 90 ? " full" : ""));
      const fill = el("div");
      fill.style.width = (p || 0) + "%";
      bar.append(fill);
      cdn.append(bar);
      const parts = [];
      if (c.assets !== null && c.assets !== undefined) parts.push(`видео: ${c.assets}`);
      if (c.profiles !== null && c.profiles !== undefined) parts.push(`версий: ${c.profiles}`);
      if (parts.length) cdn.append(el("div", "muted small", parts.join(", ")));
    }

    // Очередь
    const queue = Array.isArray(s.queue) ? s.queue : [];
    $("queueCount").textContent = queue.length ? String(queue.length) : "";
    const qBox = $("queue");
    qBox.replaceChildren();
    if (!queue.length) qBox.append(el("p", "muted", "Очередь пуста."));
    for (const j of queue) qBox.append(renderJob(j, now));
    clearable = clearableCount(queue, now);
    $("clearQueue").disabled = !clearable;
    $("clearQueue").title = clearable ? "" : "Нет ждущих и упавших заданий.";

    // Ассеты
    const assets = Array.isArray(s.assets) ? s.assets : [];
    $("assetsCount").textContent = assets.length ? String(assets.length) : "";
    const aBox = $("assets");
    aBox.replaceChildren();
    if (!assets.length) aBox.append(el("p", "muted", "Пока ничего нет."));
    const reencoding = reencodingAssets(queue);
    for (const a of assets) aBox.append(renderAsset(a, now, reencoding.has(a.hls_id)));
  }

  function renderJob(j, now) {
    const item = el("div", "item");
    const head = el("div", "item-head");
    const left = el("div");
    left.style.minWidth = "0";
    left.append(el("div", "item-title", fileName(j.path)));
    if (j.ad_id) left.append(el("div", "item-meta", `Раздача ${j.ad_id} · ${j.path}`));
    if (j.type === "audio") left.append(el("div", "item-meta", audioJobText(j)));
    head.append(left);
    const tags = el("div");
    tags.append(el("span", "tag " + (j.state || ""), stateText(j.state)));
    if (j.type === "audio") tags.append(el("span", "tag", "звук"));
    tags.append(el("span", "tag", priorityText(j.priority, j.type)));
    if (j.profile) tags.append(el("span", "tag", j.profile));
    if (j.force) tags.append(el("span", "tag pending", "перекодирование"));
    head.append(tags);
    item.append(head);

    const meta = [];
    if (j.state === "running") {
      const stage = stageText(j.stage);
      if (stage) meta.push(stage);
      meta.push(`${progressPercent(j.progress)}%`);
      // «осталось» — при кодировании и выгрузке на CDN; на разборе файла и проверке оценки нет
      if ((j.stage === "encode" || j.stage === "upload") && j.eta_s != null) meta.push(`осталось ${formatEta(j.eta_s)}`);
    }
    if (j.size) meta.push(formatBytes(j.size));
    if (j.attempts) meta.push(`попыток: ${j.attempts}`);
    if (j.created_at) meta.push(`поставлено ${formatAgo(j.created_at, now)}`);
    item.append(el("div", "item-meta", meta.join(" · ")));
    if (j.state === "running") {
      const pr = el("div", "progress");
      const fill = el("div");
      fill.style.width = progressPercent(j.progress) + "%";
      pr.append(fill);
      item.append(pr);
    }
    if (j.error && j.error.error) {
      const st = stageText(j.error.stage);
      item.append(el("div", "item-meta error", "Ошибка" + (st ? ` (${st})` : "") + ": " + j.error.error));
    }
    const actions = el("div", "item-actions");
    if (j.state === "failed") {
      const b = el("button", "primary", "Повторить");
      b.type = "button";
      b.addEventListener("click", () => act(b, "api/hls/admin/retry", { job_id: j.job_id }, "Задание снова в очереди."));
      actions.append(b);
    }
    const live = isLiveJob(j, now);
    const cb = el("button", "danger", cancelLabel(j, now));
    cb.type = "button";
    cb.addEventListener("click", () => {
      if (!window.confirm(cancelConfirmText(j, now))) return;
      act(cb, "api/hls/admin/cancel", { job_id: j.job_id }, live ? "Кодирование остановлено." : "Задание убрано.");
    });
    actions.append(cb);
    item.append(actions);
    return item;
  }

  function renderAsset(a, now, reencodeQueued) {
    const item = el("div", "item");
    const src = a.source || {};
    const pending = Array.isArray(a.pending_delete) ? a.pending_delete : [];
    const head = el("div", "item-head");
    const left = el("div");
    left.style.minWidth = "0";
    left.append(el("div", "item-title", fileName(src.path)));
    const meta = [`id ${a.hls_id}`];
    if (a.duration_ms) meta.push(formatDuration(a.duration_ms));
    if (a.episode) meta.push(`серия ${a.episode}`);
    if (a.edition) meta.push(a.edition);
    meta.push(`занимает ${formatBytes(a.bytes)}`);
    meta.push(`смотрели ${formatAgo(a.last_access, now)}`);
    left.append(el("div", "item-meta", meta.join(" · ")));
    head.append(left);
    const tags = el("div");
    tags.append(el("span", "tag" + (a.active_profile ? " ready" : ""), a.active_profile ? `играет ${a.active_profile}` : "не играет"));
    head.append(tags);
    item.append(head);

    if (a.error && a.error.error) item.append(el("div", "item-meta error", "Ошибка: " + a.error.error));

    // Профили
    const profiles = el("div", "profiles");
    for (const [name, p] of Object.entries(a.profiles || {})) {
      const row = el("div", "profile");
      const info = el("div");
      info.append(el("b", null, name + " "));
      info.append(el("span", "tag " + (p.status === "ready" ? "ready" : p.status === "cold" || p.status === "queued" ? "" : p.status === "failed" ? "error" : "running"), profileStatusText(p.status)));
      if (p.archived && p.status === "ready") info.append(el("span", "tag", "есть в архиве"));
      if (p.from_archive) info.append(el("span", "tag ready", "играет из архива"));
      if (pending.includes(name)) info.append(el("span", "tag pending", p.archived ? "ждёт удаления на CDN и в архиве" : "ждёт удаления на CDN"));
      const bits = [formatBytes(p.status === "cold" || p.status === "restoring" ? p.archive_bytes || p.bytes : p.bytes)];
      if (p.status === "restoring") bits.push(`осталось ${formatEta(p.eta_s)}`);
      if (p.restore_error) bits.push(`ошибка возврата: ${p.restore_error}`);
      if (p.encoder) bits.push(p.encoder);
      if (p.created_at) bits.push(formatAgo(p.created_at, now));
      info.append(el("span", "muted", " " + bits.join(" · ")));
      row.append(info);
      if ((p.status === "cold" || p.status === "restoring") && !pending.includes(name)) {
        const rb = el("button", "primary", p.status === "restoring" ? "Уже достаём" : "Достать из архива");
        rb.type = "button";
        rb.disabled = p.status === "restoring";
        rb.addEventListener("click", () => act(rb, "api/hls/admin/restore", { hls_id: a.hls_id, profile: name }, "CDN достанет версию из архива."));
        row.append(rb);
      }
      if (!pending.includes(name)) {
        const del = el("button", "danger", "Удалить");
        del.type = "button";
        del.addEventListener("click", () => {
          if (!window.confirm(`Удалить версию ${name} у «${fileName(src.path)}»? Файлы удалит CDN, запись исчезнет после этого.`)) return;
          act(del, "api/hls/admin/delete", { hls_id: a.hls_id, profile: name }, "Версия ждёт удаления на CDN.");
        });
        row.append(del);
      }
      profiles.append(row);
    }
    if (!Object.keys(a.profiles || {}).length) profiles.append(el("div", "muted small", "Версий нет."));
    item.append(profiles);

    // Внешние озвучки (§18): отдельные звуковые дорожки HLS из .mka
    const ext = a.external && Array.isArray(a.external.tracks) ? a.external.tracks : [];
    const extPending = a.external && Array.isArray(a.external.pending) ? a.external.pending : [];
    if (ext.length || extPending.length) {
      item.append(el("div", "item-meta", "Внешние озвучки:"));
      const ul = el("ul", "files");
      for (const x of ext) ul.append(el("li", null, externalText(x)));
      for (const p of extPending) ul.append(el("li", "muted", `${p.profile}/${p.path} — ждёт удаления на CDN`));
      item.append(ul);
    }

    // Файлы: источник и алиасы, с каждого можно перекодировать
    const files = el("ul", "files");
    const seen = new Set();
    const rows = [];
    if (src.ad_id && src.path) rows.push({ ad_id: src.ad_id, path: src.path, label: "источник" });
    for (const al of Array.isArray(a.aliases) ? a.aliases : []) {
      rows.push({ ad_id: al.ad_id, path: al.path, label: al.shift_ms ? `сдвиг ${(al.shift_ms / 1000).toFixed(1).replace(".", ",")} с` : "" });
    }
    for (const f of rows) {
      const key = f.ad_id + "|" + f.path;
      if (seen.has(key)) continue;
      seen.add(key);
      const li = el("li");
      li.append(el("span", null, `Раздача ${f.ad_id} · ${f.path}` + (f.label ? ` (${f.label})` : "")));
      const b = el("button", null, reencodeQueued ? "Уже в очереди" : "Перекодировать с этой раздачи");
      b.type = "button";
      b.disabled = Boolean(reencodeQueued);
      b.addEventListener("click", () => {
        if (!window.confirm(`Перекодировать заново из «${fileName(f.path)}»? Пока идёт кодирование, играет старая версия.`)) return;
        act(b, "api/hls/admin/reencode", { ad_id: Number(f.ad_id), path: f.path, hls_id: a.hls_id }, "Поставлено в очередь первым.");
      });
      li.append(b);
      files.append(li);
    }
    if (rows.length) item.append(files);

    const names = Object.keys(a.profiles || {});
    const live = names.filter(n => !pending.includes(n));
    if (live.length > 1 || !names.length) {
      const actions = el("div", "item-actions");
      const delAll = el("button", "danger", names.length ? "Удалить всё" : "Удалить запись");
      delAll.type = "button";
      delAll.addEventListener("click", () => {
        if (!window.confirm(`Удалить все версии «${fileName(src.path)}»? Файлы удалит CDN, запись исчезнет после этого.`)) return;
        act(delAll, "api/hls/admin/delete", { hls_id: a.hls_id }, "Ждёт удаления на CDN.");
      });
      actions.append(delAll);
      item.append(actions);
    }
    return item;
  }

  function start() {
    stop();
    const tick = async () => {
      await load();
      if (timer) timer = setTimeout(tick, busy ? REFRESH_BUSY_MS : REFRESH_MS);
    };
    timer = setTimeout(tick, REFRESH_MS);
  }

  function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stop();
    } else if ($("authPanel").classList.contains("hidden")) {
      load();
      start();
    }
  });
  $("refresh").addEventListener("click", () => load());
  $("clearQueue").addEventListener("click", () => {
    const b = $("clearQueue");
    if (!clearable || !window.confirm(clearConfirmText(clearable))) return;
    act(b, "api/hls/admin/clear", { running: false }, "Очередь очищена.");
  });

  load();
  if (!document.hidden) start();
})();

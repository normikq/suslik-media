"use strict";

const $ = id => document.getElementById(id);
const page = new URL(location.href);
const pairingPage = /\/link$/i.test(page.pathname) || page.searchParams.has("code")
  || page.searchParams.has("link") || page.hash.startsWith("#link");
const sessionsPage = pairingPage || /\/sessions$/i.test(page.pathname);
const platforms = { desktop: "Windows", android: "Android" };
const dates = new Intl.DateTimeFormat("ru", { dateStyle: "medium" });
const times = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });
const plurals = new Intl.PluralRules("ru");
const releaseHistory = new Map();
let apiRoot = "";
let session = null;
let loadingSessionsFor = null;
let revokeBusy = false;
let sessionItems = [];
let shared = false;

function message(el, text, error = false) {
  el.textContent = text;
  el.hidden = !text;
  el.classList.toggle("error", error);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function tile(icon) {
  const node = element("span", "tile");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#i-" + icon);
  svg.append(use);
  node.append(svg);
  return node;
}

async function api(path, body) {
  const options = { cache: "no-store" };
  if (body !== undefined) {
    options.method = "POST";
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(apiRoot + path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(data?.error || "Не удалось получить ответ сервера. Попробуйте ещё раз.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function discordUrl() {
  const target = new URL(location.href);
  target.searchParams.delete("auth_error");
  if (sessionsPage && $("pair-code").value.trim()) {
    target.searchParams.set("code", $("pair-code").value.trim());
  }
  return apiRoot + "/api/auth/discord/start?return=" + encodeURIComponent(target.pathname + target.search);
}

function showLogin() {
  document.title = "Вход · Suslik Media";
  $("sidebar").hidden = true;
  $("portal-page").hidden = true;
  $("login-page").hidden = false;
  $("discord-login").href = discordUrl();
  $("login-form").hidden = !session.password_enabled;
  $("discord-login").hidden = !session.discord_enabled;
  message($("login-message"), (session.discord_enabled || session.password_enabled) ? "" : "На сервере не настроен вход.");
}

function renderAccount() {
  const user = session?.user;
  $("account-name").textContent = user?.id === "shared" ? "Общий доступ" : user?.name || user?.username || "";
  message($("pair-account"), user
    ? (user.id === "shared" ? "Устройство подключится к общему доступу." : "Аккаунт для подключения — " + (user.name || user.username))
    : "");

  const icon = $("account-icon");
  icon.querySelector("img")?.remove();
  if (!user?.avatar_proxy) return;
  const avatar = element("img", "account-avatar");
  avatar.alt = "";
  avatar.hidden = true;
  avatar.addEventListener("load", () => { avatar.hidden = false; }, { once: true });
  avatar.addEventListener("error", () => avatar.remove(), { once: true });
  avatar.src = apiRoot + user.avatar_proxy;
  icon.append(avatar);
}

function recordRelease(platform, update) {
  const card = document.querySelector('[data-platform="' + platform + '"]');
  const controls = [card.querySelector("[data-download]")];
  if (platform === "android") controls.push(document.querySelector(".tv-card [data-download]"));
  const summary = card.querySelector("[data-release]");
  const label = platform === "desktop" ? "Скачать для Windows" : "Скачать APK";
  if (update?.available) {
    const size = update.size >= 1048576
      ? (update.size / 1048576).toLocaleString("ru", { maximumFractionDigits: 1 }) + " МБ"
      : Math.max(1, Math.round(update.size / 1024)) + " КБ";
    summary.textContent = [
      "Версия " + update.version,
      update.channel === "beta" ? "Бета" : "",
      size,
      update.publishedAt ? dates.format(update.publishedAt) : ""
    ].filter(Boolean).join(" · ");
  } else {
    summary.textContent = update?.error || (update ? "Сборка пока не опубликована" : "Проверяем доступность сборки…");
  }

  for (const control of controls) {
    const next = element(update?.available ? "a" : "button", control.className);
    next.dataset.download = "";
    if (update?.available) {
      next.href = apiRoot + update.url;
      next.download = update.file;
      next.textContent = platform === "desktop" ? label + " (" + update.file.split(".").pop().toUpperCase() + ")" : label;
      if (update.notes) next.title = update.notes;
    } else {
      next.type = "button";
      next.disabled = true;
      next.textContent = update ? (update.error ? "Загрузка недоступна" : "Сборка недоступна") : label;
    }
    control.replaceWith(next);
  }
}

function renderHistory() {
  const preview = $("history-preview");
  const details = $("history-details");
  preview.replaceChildren();
  details.replaceChildren();
  for (const [platform, name] of Object.entries(platforms)) {
    const releases = releaseHistory.get(platform);
    const row = element("div", "history-row");
    const rail = element("div", "version-rail");
    const section = element("section", "changes-platform");
    row.append(element("span", "history-platform", name), rail);
    section.append(element("h3", "", name));
    if (!releases?.length) {
      const status = releases === null ? "Не удалось загрузить" : releases ? "Выпусков пока нет" : "Загружаем…";
      rail.append(element("span", "muted", status));
      section.append(element("p", "muted", status));
    } else {
      for (const release of releases.slice(0, 4).reverse()) {
        rail.append(element("span", "version", "v" + release.version));
      }
      for (const release of releases) {
        const entry = element("details", "change");
        entry.open = release === releases[0];
        entry.append(element("summary", "", ["v" + release.version, release.title].filter(Boolean).join(" · ")));
        const list = element("ul");
        for (const item of release.items || []) list.append(element("li", "", item));
        entry.append(list);
        section.append(entry);
      }
    }
    preview.append(row);
    details.append(section);
  }
}

async function loadHistory() {
  await Promise.all(Object.keys(platforms).map(async platform => {
    try {
      const data = await api("/api/app/changelog?platform=" + platform + "&limit=10");
      releaseHistory.set(platform, data.releases);
    } catch {
      releaseHistory.set(platform, null);
    }
    renderHistory();
  }));
}

async function loadDownloads() {
  const activeSession = session;
  for (const platform of Object.keys(platforms)) recordRelease(platform);
  await Promise.all(Object.keys(platforms).map(async platform => {
    try {
      const update = await api("/api/app/update?platform=" + platform);
      if (session === activeSession) recordRelease(platform, update);
    } catch (error) {
      if (session !== activeSession) return;
      if (error.status === 401) signedOut();
      else recordRelease(platform, { error: error.message });
    }
  }));
}

function countLabel(count) {
  const nouns = { one: "активная сессия", few: "активные сессии", many: "активных сессий" };
  return count + " " + nouns[plurals.select(count)];
}

function sessionIcon(item) {
  if (item.kind === "browser") return "browser";
  if (/\b(?:TV|Tizen)\b/i.test(item.name)) return "tv";
  if (/\bAndroid\b/i.test(item.name)) return "phone";
  return "monitor";
}

function sessionCard(item) {
  const row = element("li", "panel session-card");
  const info = element("div", "session-info");
  info.append(element("strong", "", item.name));
  const subtitle = element("div", "session-subtitle");
  subtitle.append(element("span", "", item.kind === "browser" ? "Веб-браузер" : "Приложение"));
  if (item.current) subtitle.append(element("span", "current", "Текущая сессия"));
  info.append(subtitle);
  const footer = element("div", "session-card-footer");
  footer.append(element("span", "muted", item.current ? "Вы здесь" : item.last_seen
    ? "Последняя активность · " + times.format(item.last_seen) : "Время активности неизвестно"));
  if (item.created_at) footer.firstElementChild.title = "Вход · " + times.format(item.created_at);
  if (!item.current) {
    const revoke = element("button", "button small", "Завершить сессию");
    revoke.type = "button";
    revoke.dataset.revoke = "";
    revoke.setAttribute("aria-label", "Завершить сессию «" + item.name + "»");
    revoke.addEventListener("click", () => confirmRevoke("Завершить сессию «" + item.name + "»?",
      "/api/sessions/revoke", { id: item.id }));
    footer.append(revoke);
  }
  row.append(tile(sessionIcon(item)), info, footer);
  return row;
}

function sessionControls() {
  const busy = loadingSessionsFor === session || revokeBusy;
  $("refresh").disabled = busy;
  const hasOthers = sessionItems.some(item => !item.current);
  $("revoke-all").disabled = busy || !hasOthers;
  $("revoke-stale").hidden = !sessionItems.some(item => !item.current && item.last_seen < Date.now() - 7 * 864e5);
  $("revoke-stale").disabled = busy;
  for (const button of $("session-list").querySelectorAll("[data-revoke]")) button.disabled = busy;
}

function sessionState(title, text) {
  $("session-state").hidden = !title;
  $("session-state-title").textContent = title;
  $("session-state-text").textContent = text;
  $("session-login").hidden = true;
}

function renderSessions() {
  $("session-list").replaceChildren(...sessionItems.map(sessionCard));
  $("session-total").textContent = countLabel(sessionItems.length);
  $("nav-count").textContent = sessionItems.length;
  $("nav-count").hidden = !sessionItems.length;
  if (shared) {
    sessionState("Общий доступ", "При входе по общему паролю доступна только текущая сессия.");
    $("session-login").hidden = !session.discord_enabled;
  } else {
    sessionState(sessionItems.length ? "" : "Активных сессий нет", "");
  }
}

async function loadSessions() {
  if (!session.authenticated) return;
  const activeSession = session;
  if (loadingSessionsFor === activeSession) return;
  loadingSessionsFor = activeSession;
  sessionControls();
  try {
    const data = await api("/api/sessions");
    if (session !== activeSession) return;
    sessionItems = data.sessions;
    shared = data.shared;
    renderSessions();
  } catch (error) {
    if (session !== activeSession) return;
    if (error.status === 401) signedOut();
    else {
      if (!sessionItems.length) {
        $("session-total").textContent = "Сессии недоступны";
        sessionState("Не удалось загрузить сессии", "Обновите список, чтобы повторить запрос.");
      }
      message($("session-message"), error.message, true);
    }
  } finally {
    if (loadingSessionsFor === activeSession) loadingSessionsFor = null;
    if (session === activeSession) sessionControls();
  }
}

function confirmRevoke(label, path, body) {
  if (revokeBusy || loadingSessionsFor === session) return;
  const dialog = $("confirm-dialog");
  dialog.returnValue = "";
  $("confirm-text").textContent = label;
  dialog.addEventListener("close", async () => {
    if (dialog.returnValue !== "confirm") return;
    const activeSession = session;
    revokeBusy = true;
    sessionControls();
    message($("session-message"), "");
    try {
      const result = await api(path, body);
      if (session !== activeSession) return;
      await loadSessions();
      if (session === activeSession && !$("session-message").textContent) {
        message($("session-message"), result.revoked === undefined ? "Сессия завершена." : "Завершено сессий — " + result.revoked + ".");
      }
    } catch (error) {
      if (session !== activeSession) return;
      if (error.status === 401) signedOut();
      else {
        message($("session-message"), error.message, true);
        if (error.status === 404) await loadSessions();
      }
    } finally {
      revokeBusy = false;
      sessionControls();
    }
  }, { once: true });
  dialog.showModal();
}

function renderSession() {
  if (!session.authenticated) {
    showLogin();
    return;
  }
  document.title = (sessionsPage ? "Управление сессиями" : "Скачать приложения") + " · Suslik Media";
  renderAccount();
  $("login-page").hidden = true;
  $("sidebar").hidden = false;
  $("portal-page").hidden = false;
  if (sessionsPage) {
    loadSessions();
    if (pairingPage && $("pair-code").value) $("pair-code").focus();
  } else {
    loadHistory();
    loadDownloads();
  }
}

function signedOut() {
  if (!session?.authenticated) return;
  session = { ...session, authenticated: false, user: null };
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  renderAccount();
  sessionItems = [];
  $("session-list").replaceChildren();
  $("nav-count").hidden = true;
  $("session-total").textContent = "Проверяем сессии…";
  sessionState("Загружаем сессии…", "");
  for (const id of ["portal-message", "session-message", "pair-status"]) message($(id), "");
  showLogin();
}

$("session-login").addEventListener("click", () => location.assign(discordUrl()));
$("show-history").addEventListener("click", () => $("history-dialog").showModal());
$("show-tv").addEventListener("click", () => $("tv-dialog").showModal());
$("refresh").addEventListener("click", () => {
  message($("session-message"), "");
  loadSessions();
});
$("revoke-all").addEventListener("click", () => confirmRevoke(
  "Завершить все сессии, кроме текущей? На других устройствах потребуется снова войти.",
  "/api/sessions/revoke-others", {}));
$("revoke-stale").addEventListener("click", () => confirmRevoke(
  "Завершить другие сессии, которые были неактивны больше 7 дней?", "/api/sessions/revoke-stale", { days: 7 }));

$("logout").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api("/api/logout", {});
    signedOut();
  } catch (error) {
    if (error.status === 401) signedOut();
    else message($("portal-message"), error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("login-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  message($("login-message"), "");
  try {
    await api("/api/login", { password: $("password").value });
    session = await api("/api/session");
    $("password").value = "";
    if (!session.authenticated) throw new Error("Сеанс не сохранился. Разрешите файлы cookie и попробуйте войти снова.");
    renderSession();
  } catch (error) {
    message($("login-message"), error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("pair-form").addEventListener("submit", async event => {
  event.preventDefault();
  const input = $("pair-code");
  const code = input.value.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[0-9A-F]{6}$/.test(code)) {
    message($("pair-status"), "Введите шесть знаков кода, который показывает приложение.", true);
    input.focus();
    return;
  }
  if (!session?.authenticated) return;
  const activeSession = session;
  $("pair-submit").disabled = true;
  message($("pair-status"), "Проверяем код…");
  try {
    const result = await api("/api/auth/device/confirm", { user_code: code });
    if (session !== activeSession) return;
    input.value = "";
    const target = new URL(location.href);
    target.searchParams.delete("code");
    target.searchParams.delete("link");
    target.hash = "";
    window.history.replaceState(null, "", target);
    message($("pair-status"), result.message);
    await loadSessions();
  } catch (error) {
    if (session !== activeSession) return;
    if (error.status === 401) signedOut();
    else message($("pair-status"), error.message, true);
  } finally {
    $("pair-submit").disabled = false;
  }
});

async function init() {
  if (sessionsPage) {
    $("downloads").hidden = true;
    $("sessions").hidden = false;
    $("download-nav").removeAttribute("aria-current");
    $("sessions-nav").setAttribute("aria-current", "page");
    $("pair-code").value = (page.searchParams.get("code") || "").slice(0, 12);
  }
  if (pairingPage) $("login-intro").textContent = "Войдите, чтобы подключить устройство.";
  const authError = page.searchParams.has("auth_error");
  if (authError) {
    page.searchParams.delete("auth_error");
    window.history.replaceState(null, "", page);
  }
  try {
    const response = await fetch("portal-config.json", { cache: "no-store" });
    if (!response.ok) throw new Error();
    ({ apiRoot } = await response.json());
  } catch {
    message($("login-message"), "Сайт не смог подключиться к серверу. Обновите страницу.", true);
    return;
  }
  try {
    session = await api("/api/session");
    renderSession();
    if (authError) {
      message($(session.authenticated ? "portal-message" : "login-message"),
        "Вход через Discord не завершён. Попробуйте ещё раз.", true);
    }
  } catch (error) {
    message($("login-message"), error.message, true);
  }
}

init();

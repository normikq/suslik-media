"use strict";
// Русскоязычные трекеры: rutor (открытый), rutracker.org, kinozal.tv и NNM-Club (нужен аккаунт или cookie).
// Парсеры написаны по текущей вёрстке сайтов; если вёрстка изменится, включите SEARCH_DEBUG=1 — в лог попадёт
// фрагмент ответа, по нему парсер легко поправить. Самый устойчивый вариант — подключить эти же трекеры через Prowlarr.
//
// Закрытые трекеры (docs/AI-ORDER.md §6.3): запросы к трекерам из TRACKER_PROXY_FOR идут через SOCKS-прокси
// TRACKER_PROXY (выход с воркера, где и FlareSolverr: пропуск Cloudflare привязан к IP); одна проверка Cloudflare
// на сайт за раз, вызовы FlareSolverr — по одному, в его сессии браузера; пропуска и сессии трекеров переживают
// перезапуск (DATA_DIR/search-sessions.json); не больше 1 запроса в секунду и 40 в минуту на трекер.
const axios = require("axios");
const fs = require("fs");
const net = require("net");
const path = require("path");
const crypto = require("crypto");
const { makeJsonWriter } = require("./src/utils/json-writer");
const { isSafeRedirect } = require("./src/utils/net-guard");

// Firefox по умолчанию: с ним прошёл тест 21.11. Cookie из браузера с его cf_clearance работают только с UA того же
// браузера — тогда UA задаётся в .env (SEARCH_UA общий, RUTRACKER_UA / KINOZAL_UA / NNMCLUB_UA поверх него).
const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
const uaFor = tracker => String((tracker && process.env[`${tracker.toUpperCase()}_UA`]) || process.env.SEARCH_UA || DEFAULT_UA).trim();
const TIMEOUT = Number(process.env.SEARCH_TIMEOUT_MS || 10000);
const DEBUG = process.env.SEARCH_DEBUG === "1";

// Часы и пауза подменяются в тестах (_setClock).
let nowFn = () => Date.now();
let sleepFn = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => nowFn();

// ---- журнал без секретов -----------------------------------------------------------------------
// Cookie (имя=значение), пароли из .env и ответы FlareSolverr в журнал и в тексты ошибок не попадают.
const SECRET_COOKIE = /\b(bb_session|bb_data|bb_ssl|cf_clearance|__cf_bm|cf_chl_[\w-]*|pass|uid|phpbb2mysql_4_\w+|[\w-]*_sid|[\w-]*_data|session[\w-]*)=([^;\s"',}]+)/gi;
function redact(s) {
  let out = String(s == null ? "" : s).replace(SECRET_COOKIE, "$1=***");
  for (const k of ["RUTRACKER_PASS", "KINOZAL_PASS", "NNMCLUB_PASS", "RUTRACKER_COOKIE", "KINOZAL_COOKIE", "NNMCLUB_COOKIE"]) {
    const v = String(process.env[k] || "").trim();
    if (v.length >= 4) out = out.split(v).join("***");
  }
  return out;
}
const warn = msg => console.warn(redact(msg));

// ---- кодировка windows-1251 ------------------------------------------------------------------
const cp1251 = new TextDecoder("windows-1251");
function encodeCp1251(str) {
  let out = "";
  for (const ch of String(str)) {
    const c = ch.codePointAt(0);
    let b;
    if (c < 0x80) { out += /[A-Za-z0-9_.~-]/.test(ch) ? ch : "%" + c.toString(16).toUpperCase().padStart(2, "0"); continue; }
    if (c >= 0x410 && c <= 0x44f) b = c - 0x410 + 0xc0;
    else if (c === 0x401) b = 0xa8;
    else if (c === 0x451) b = 0xb8;
    else b = 0x3f; // '?'
    out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}
function formBody(pairs) { return pairs.map(([k, v]) => `${k}=${encodeCp1251(v)}`).join("&"); }

// ---- сохранённое состояние: пропуска Cloudflare, сессии трекеров, пауза входа, magnet -------------------
const SESSION_TTL_MS = 7 * 86400_000;  // сессия по паролю живёт, пока трекер её принимает; потом — новый вход
const CF_MAX_MS = 12 * 3600_000;        // пропуск Cloudflare — до expires cf_clearance, не дольше 12 ч
const CF_DEFAULT_MS = 3600_000;         // без expires (сессионная cookie)
const CAPTCHA_PAUSE_MS = 3600_000;      // капча при входе → час без попыток входа
const MAGNET_TTL_MS = 7 * 86400_000;
const MAGNET_MAX = 3000;

const cfCache = new Map();      // host -> { cookie, ua, until, at }
const sessions = new Map();     // tracker -> { cookie, until, since }
const loginPause = new Map();   // tracker -> { until, reason }
const cookieSince = new Map();  // tracker -> { fp, since } — с какого времени работает cookie из .env
const magnets = new Map();      // "tracker:id" -> { magnet, infoHash, until }
const topicPages = new Map();   // "tracker:id" -> { html, until } — страницы раздач RuTracker в памяти (не на диске)
let loaded = false;
let writer = null;

function stateFile() {
  if (process.env.SEARCH_SESSIONS_FILE) return path.resolve(process.env.SEARCH_SESSIONS_FILE);
  const dir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
  return path.join(dir, "search-sessions.json");
}
function loadState() {
  if (loaded) return;
  loaded = true;
  let j;
  try { j = JSON.parse(fs.readFileSync(stateFile(), "utf8")); } catch { return; }
  const t = now();
  const put = (map, obj, alive) => { for (const [k, v] of Object.entries(obj || {})) if (v && alive(v)) map.set(k, v); };
  put(cfCache, j.cf, v => v.until > t && typeof v.cookie === "string");
  put(sessions, j.sessions, v => v.until > t && typeof v.cookie === "string");
  put(loginPause, j.pause, v => v.until > t);
  put(cookieSince, j.cookieSince, v => typeof v.fp === "string");
  put(magnets, j.magnets, v => v.until > t);
}
function collectState() {
  const t = now();
  const obj = (map, alive = v => !v.until || v.until > t) => Object.fromEntries([...map].filter(([, v]) => alive(v)));
  return { v: 1, cf: obj(cfCache), sessions: obj(sessions), pause: obj(loginPause), cookieSince: obj(cookieSince), magnets: obj(magnets) };
}
function persist() {
  if (!writer) writer = makeJsonWriter(stateFile(), collectState, 1000);
  writer();
}

// ---- вежливость: ≤1 запрос в секунду и ≤40 в минуту на трекер ------------------------------------------
const POLITE = new Set(["rutracker", "kinozal", "nnmclub", "rutor"]);
const politeGapMs = () => Number(process.env.TRACKER_MIN_GAP_MS ?? 1000);
const politePerMin = () => Number(process.env.TRACKER_PER_MIN || 40);
const polite = new Map(); // tracker -> { chain, stamps:[время начала запроса] }
function politeSlot(tracker) {
  if (!POLITE.has(tracker)) return Promise.resolve();
  let p = polite.get(tracker);
  if (!p) polite.set(tracker, p = { chain: Promise.resolve(), stamps: [] });
  const turn = p.chain.then(async () => {
    const t = now();
    p.stamps = p.stamps.filter(s => s > t - 60_000);
    let at = Math.max(t, p.stamps.length ? p.stamps[p.stamps.length - 1] + politeGapMs() : t);
    const max = politePerMin();
    if (p.stamps.length >= max) at = Math.max(at, p.stamps[p.stamps.length - max] + 60_000);
    p.stamps.push(at);
    if (at > t) await sleepFn(at - t);
  });
  p.chain = turn.catch(() => {});
  return turn;
}

// ---- выход через воркер: SOCKS-прокси для трекеров из TRACKER_PROXY_FOR -------------------------------
const proxyUrl = () => String(process.env.TRACKER_PROXY || "").trim();
const proxyFor = () => String(process.env.TRACKER_PROXY_FOR || "rutracker,kinozal").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const proxyTimeoutMs = () => Number(process.env.TRACKER_PROXY_TIMEOUT_MS || 3000);
let agentCache = null; // { url, agent }
function proxyAgent(tracker) {
  const url = proxyUrl();
  if (!url || !tracker || !proxyFor().includes(tracker)) return null;
  if (agentCache && agentCache.url === url) return agentCache.agent;
  const { SocksProxyAgent } = require("socks-proxy-agent");
  // Своя граница на соединение с прокси (рукопожатие SOCKS): без ответа — ошибка за 3 с, а не таймаут запроса.
  // Таймаут самого агента не используется: он ещё и рвёт медленный ответ трекера после соединения.
  class TimedSocks extends SocksProxyAgent {
    connect(req, opts) {
      const ms = proxyTimeoutMs();
      const p = super.connect(req, opts);
      let timer;
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => {
          p.then(s => s && s.destroy && s.destroy(), () => {});
          reject(Object.assign(new Error(`прокси не ответил за ${Math.round(ms / 100) / 10} с`), { code: "EPROXYTIMEOUT" }));
        }, ms);
      });
      return Promise.race([p, limit]).finally(() => clearTimeout(timer));
    }
  }
  agentCache = { url, agent: new TimedSocks(url) };
  return agentCache.agent;
}
function proxyError(err) {
  const raw = String((err && err.message) || err);
  const code = err && err.code;
  if (code === "EPROXYTIMEOUT" || /socks|proxy/i.test(raw) || (code === "ECONNREFUSED" && agentCache && raw.includes(new URL(agentCache.url).port))) {
    return Object.assign(new Error(`трекеры через воркер недоступны (${redact(raw).slice(0, 80)})`), { code: "EPROXY" });
  }
  return err;
}

// ---- HTTP ------------------------------------------------------------------------------------
async function request(url, { method = "GET", headers = {}, data, charset = "utf-8", buffer = false, tracker = "" } = {}) {
  await politeSlot(tracker);
  const agent = proxyAgent(tracker);
  let res;
  try {
    res = await axios.request({
      url, method, data, headers: { "User-Agent": uaFor(tracker), "Accept-Language": "ru,en;q=0.8", ...headers },
      timeout: TIMEOUT, maxRedirects: 0, responseType: "arraybuffer", maxContentLength: 10 * 1024 * 1024, validateStatus: () => true,
      ...(agent ? { httpAgent: agent, httpsAgent: agent, proxy: false } : {})
    });
  } catch (err) {
    throw agent ? proxyError(err) : err;
  }
  const buf = Buffer.from(res.data);
  return {
    status: res.status, headers: res.headers, buf,
    text: buffer ? "" : (charset === "windows-1251" ? cp1251.decode(buf) : buf.toString("utf8")),
    cookies: [].concat(res.headers["set-cookie"] || []).map(c => c.split(";")[0]).filter(c => c && !/=\s*(deleted)?$/.test(c))
  };
}
// GET with up to 3 redirects (mirrors often redirect http -> https or to a canonical domain).
// The tracker's cookie (login session) never goes to another site a redirect points to — only within the same domain
// (www.x.org → x.org, http → https).
const siteOf = u => new URL(u).hostname.toLowerCase().split(".").slice(-2).join(".");
function withoutCookie(opts) {
  const headers = Object.fromEntries(Object.entries(opts.headers || {}).filter(([k]) => k.toLowerCase() !== "cookie"));
  return { ...opts, headers };
}
async function assertPublicHttp(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("редирект на неподдерживаемый адрес");
  const { isPrivateAddress } = require("./src/utils/helpers");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const list = await require("dns").promises.lookup(host, { all: true });
  if (list.some(a => isPrivateAddress(a.address))) throw new Error("редирект во внутреннюю сеть");
}
async function getFollow(url, opts = {}) {
  let cur = url;
  for (let i = 0; i < 4; i++) {
    const r = await request(cur, opts);
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      const next = new URL(String(r.headers.location), cur).toString();
      // зеркало трекера не уведёт сервер на его же службы (FlareSolverr, rclone RC) и во внутреннюю сеть (SSRF)
      if (!isSafeRedirect(next)) throw new Error("перенаправление на внутренний адрес");
      await assertPublicHttp(next);
      if (siteOf(next) !== siteOf(cur)) opts = withoutCookie(opts);
      cur = next;
      continue;
    }
    r.finalUrl = cur;
    return r;
  }
  throw new Error("слишком много редиректов");
}

// ---- Cloudflare: страница-проверка «Just a moment…» не проходится обычным запросом -------------------
// Если задан FLARESOLVERR_URL (https://github.com/FlareSolverr/FlareSolverr), страница открывается настоящим
// браузером; полученные cf_clearance + User-Agent хранятся до expires cookie (≤12 ч) и дальше используются обычными
// запросами. Одновременно — одна проверка на сайт (solving) и один вызов FlareSolverr (flareChain).
const flare = () => String(process.env.FLARESOLVERR_URL || "").trim().replace(/\/+$/, "");
const FLARE_TIMEOUT_MS = () => Number(process.env.FLARESOLVERR_TIMEOUT_MS || 60000);
const FLARE_IDLE_MS = 15 * 60_000;
function isChallenge(r) {
  if (![200, 403, 429, 503].includes(r.status)) return false;
  return /<title>\s*(Just a moment|Attention Required)|_cf_chl_opt|cf-browser-verification/i.test(r.buf.slice(0, 6000).toString("latin1"));
}
function parseCookies(str) {
  return String(str || "").split(";").map(p => p.trim()).filter(Boolean).map(p => { const i = p.indexOf("="); return i < 0 ? null : [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }).filter(Boolean);
}
function mergeCookies(...parts) {
  const m = new Map();
  for (const p of parts) for (const [k, v] of parseCookies(p)) m.set(k, v);
  return [...m].map(([k, v]) => `${k}=${v}`).join("; ");
}

let flareChain = Promise.resolve();
const flareSessions = new Map(); // host -> { id, lastUsed }
const flareCalls = [];           // { at, ms } за последний час — для /api/search/health
let flareSweepTimer = null;
function flareOnce(body) {
  const run = async () => {
    const ms = FLARE_TIMEOUT_MS();
    const res = await axios.post(`${flare()}/v1`, { maxTimeout: Math.max(1000, ms - 15000), ...body },
      { timeout: ms, validateStatus: () => true, headers: { "Content-Type": "application/json" } });
    if (res.data?.status !== "ok") {
      // Текст ошибки FlareSolverr может повторять запрос с cookie — в сообщение идёт только начало, без секретов.
      throw Object.assign(new Error("FlareSolverr: " + redact(String(res.data?.message || "HTTP " + res.status)).slice(0, 100)), { flare: true });
    }
    return res.data;
  };
  const turn = flareChain.then(run, run);
  flareChain = turn.catch(() => {});
  return turn;
}
async function flareSession(host) {
  const s = flareSessions.get(host);
  if (s) { s.lastUsed = now(); return s.id; }
  const id = `suslik-${host}`;
  try {
    await flareOnce({ cmd: "sessions.create", session: id });
  } catch (err) {
    if (!/already exists/i.test(err.message)) throw err; // осталась после перезапуска сайта — берём её
  }
  flareSessions.set(host, { id, lastUsed: now() });
  if (!flareSweepTimer) { flareSweepTimer = setInterval(() => { sweepFlareSessions().catch(() => {}); }, 60_000); flareSweepTimer.unref?.(); }
  return id;
}
async function dropFlareSession(host) {
  const s = flareSessions.get(host);
  if (!s) return;
  flareSessions.delete(host);
  await flareOnce({ cmd: "sessions.destroy", session: s.id }).catch(() => {});
}
// Сессии без запросов 15 мин закрываются: Chromium на воркере не держит память зря.
async function sweepFlareSessions() {
  const t = now();
  for (const [host, s] of [...flareSessions]) if (t - s.lastUsed >= FLARE_IDLE_MS) await dropFlareSession(host);
}
// Запрос браузером FlareSolverr в сессии сайта; при ошибке сессия пересоздаётся и запрос повторяется один раз.
async function flareRequest(tracker, body) {
  const host = new URL(body.url).host;
  for (let attempt = 0; ; attempt++) {
    const session = await flareSession(host);
    await politeSlot(tracker);
    const r0 = Date.now(); // настоящее время вызова (часы now() в тестах подменяются)
    try {
      const data = await flareOnce({ ...body, session });
      const ms = Date.now() - r0;
      flareCalls.push({ at: now(), ms });
      while (flareCalls.length && flareCalls[0].at < now() - 3600_000) flareCalls.shift();
      const s = flareSessions.get(host);
      if (s) s.lastUsed = now();
      if (!data.solution) throw new Error("FlareSolverr: пустой ответ");
      return data.solution;
    } catch (err) {
      await dropFlareSession(host);
      if (attempt >= 1 || !err.flare) throw err;
    }
  }
}
function cfUntil(sol) {
  const c = (sol.cookies || []).find(x => x && x.name === "cf_clearance");
  const exp = c && Number(c.expires) > 0 ? Number(c.expires) * 1000 : 0;
  return Math.min(now() + CF_MAX_MS, exp > now() ? exp : now() + CF_DEFAULT_MS);
}
const solCookie = sol => (sol.cookies || []).map(c => `${c.name}=${c.value}`).join("; ");
function rememberCf(host, sol, trackerName) {
  cfCache.set(host, { cookie: solCookie(sol), ua: sol.userAgent || uaFor(trackerName), until: cfUntil(sol), at: now() });
  cfGen.set(host, (cfGen.get(host) || 0) + 1);
  persist();
}
async function solveWithFlare(url, cookieStr, tracker) {
  const u = new URL(url);
  const cookies = parseCookies(cookieStr).map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" }));
  const sol = await flareRequest(tracker, { cmd: "request.get", url, cookies });
  rememberCf(u.host, sol, tracker);
  return { status: sol.status, html: String(sol.response || ""), url: sol.url || url, ua: sol.userAgent || uaFor(tracker), cookie: solCookie(sol) };
}
// Login form POST through the browser: the session is then created from the worker's IP (the same as all requests).
async function flarePost(url, formStr, tracker) {
  const sol = await flareRequest(tracker, { cmd: "request.post", url, postData: formStr });
  return { html: String(sol.response || ""), ua: sol.userAgent || uaFor(tracker), cookie: solCookie(sol), sol };
}
const rejectedCookie = new Set(); // sites that refused the cookie from .env (then login/password is tried instead)
const envCookie = (name, value, defName) => rejectedCookie.has(name) ? "" : normCookie(value, defName);

// Одна проверка Cloudflare на сайт: параллельные запросы ждут её и берут тот же пропуск.
const solving = new Map(); // host -> Promise<sol>
const cfGen = new Map();   // host -> номер пропуска (растёт с каждой пройденной проверкой)

// Like getFollow, but passes the Cloudflare challenge (when FLARESOLVERR_URL is set) and reuses its clearance.
async function fetchPage(url, opts = {}) {
  loadState();
  const host = new URL(url).host;
  const tracker = opts.tracker || "";
  const baseCookie = (opts.headers && opts.headers.Cookie) || "";
  if (solving.has(host)) await solving.get(host).catch(() => {});
  const attempt = () => {
    const cached = cfCache.get(host);
    const live = cached && cached.until > now() ? cached : null;
    const o = { ...opts, headers: { ...(opts.headers || {}), Cookie: mergeCookies(baseCookie, live ? live.cookie : ""), ...(live ? { "User-Agent": live.ua } : {}) } };
    return { gen: cfGen.get(host) || 0, p: getFollow(url, o) };
  };
  let a = attempt();
  let r = await a.p;
  if (!isChallenge(r)) return r;
  // Пока шёл запрос, другой уже прошёл проверку (или проходит её) — повторяем с новым пропуском.
  if (solving.has(host)) await solving.get(host).catch(() => {});
  if ((cfGen.get(host) || 0) !== a.gen && cfCache.get(host)?.until > now()) {
    a = attempt();
    r = await a.p;
    if (!isChallenge(r)) return r;
  }
  if (!flare()) throw new Error("Cloudflare-защита сайта не пускает сервер: задайте FLARESOLVERR_URL (см. README) или подключите трекер через Prowlarr");
  let own = false;
  let p = solving.get(host);
  if (!p) {
    own = true;
    cfCache.delete(host); // пропуск больше не принимают — сразу сбрасываем и проходим заново
    p = solveWithFlare(url, baseCookie, tracker).finally(() => solving.delete(host));
    solving.set(host, p);
  }
  const sol = await p;
  if (own && !opts.buffer) { // text pages: the browser already decoded them
    return { status: sol.status, headers: {}, buf: Buffer.from(sol.html), text: sol.html, cookies: [], finalUrl: sol.url };
  }
  r = await getFollow(url, { ...opts, headers: { ...(opts.headers || {}), Cookie: mergeCookies(baseCookie, sol.cookie), "User-Agent": sol.ua } });
  if (isChallenge(r)) throw new Error(opts.buffer ? "Cloudflare не пропустил скачивание .torrent даже после FlareSolverr" : "Cloudflare не пропустил запрос даже после FlareSolverr");
  return r;
}

// ---- разбор HTML -----------------------------------------------------------------------------
const ENT = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", laquo: "«", raquo: "»", ndash: "–", mdash: "—", hellip: "…" };
function decodeHtml(s) {
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") { try { return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))); } catch { return m; } }
    return ENT[e.toLowerCase()] ?? m;
  });
}
function text(html) { return decodeHtml(String(html || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim(); }
const MONTHS = { янв: 0, фев: 1, мар: 2, апр: 3, май: 4, мая: 4, июн: 5, июл: 6, авг: 7, сен: 8, окт: 9, ноя: 10, дек: 11 };
function ruDate(s, nowMs = now()) { // "10 Окт 26" | "10-Окт-26" | "10.10.2026" | "10.10.26" | "Сегодня 12:00" | "Вчера 15:30"
  const t = text(s).toLowerCase();
  const year = y => (Number(y) < 100 ? 2000 + Number(y) : Number(y));
  let m = /(?<!\d)(\d{1,2})[\s-]+([а-я]{3})[а-я]*\.?[\s-]+(\d{4}|\d{2})(?!\d)/.exec(t);
  if (m && MONTHS[m[2]] !== undefined) return Date.UTC(year(m[3]), MONTHS[m[2]], Number(m[1]));
  m = /(?<!\d)(\d{1,2})[.-](\d{1,2})[.-](\d{4}|\d{2})(?!\d)/.exec(t);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return Date.UTC(year(m[3]), Number(m[2]) - 1, Number(m[1]));
  m = /(?:^|[^а-я])(сегодня|вчера)(?![а-я])/.exec(t);
  if (m) { const d = new Date(nowMs - (m[1] === "вчера" ? 86_400_000 : 0)); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); }
  return 0;
}
function debugEmpty(name, html, url) {
  if (!DEBUG) return;
  const title = (/<title>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || "";
  warn(`[поиск:${name}] 0 строк. ${url} · <title>${text(title).slice(0, 80)}</title> · ${html.length} симв. · начало: ${text(html).slice(0, 300)}`);
}

// ---- сессии (логин по паролю или готовая cookie) -----------------------------------------------
const fingerprint = s => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 12);
const LABELS = { rutracker: "RuTracker", kinozal: "Kinozal", nnmclub: "NNM-Club" };
// Капча на странице входа: повторять вход бесполезно и вредно (трекер только дольше её показывает).
const hasCaptcha = html => /name=["']?cap_(?:sid|code)|g-recaptcha|h-captcha|cf-turnstile|captcha/i.test(String(html || ""));
function captchaError(name) {
  const msg = `${LABELS[name] || name} просит капчу — вставьте свежую cookie в .env`;
  loginPause.set(name, { until: now() + CAPTCHA_PAUSE_MS, reason: msg });
  persist();
  return Object.assign(new Error(msg), { captcha: true });
}
async function sessionCookie(name, envValue, login) {
  loadState();
  if (envValue) {
    const fp = fingerprint(envValue);
    const c = cookieSince.get(name);
    if (!c || c.fp !== fp) { cookieSince.set(name, { fp, since: now() }); persist(); }
    return envValue;
  }
  const s = sessions.get(name);
  if (s && s.until > now()) return s.cookie;
  const pause = loginPause.get(name);
  if (pause && pause.until > now()) throw Object.assign(new Error(pause.reason), { captcha: true });
  const cookie = await login();
  sessions.set(name, { cookie, until: now() + SESSION_TTL_MS, since: now() });
  loginPause.delete(name);
  persist();
  return cookie;
}
function dropSession(name) {
  if (sessions.delete(name)) persist();
}

// "0-123-abc" (значение без имени, как его копируют из DevTools) -> "bb_session=0-123-abc"
function normCookie(v, defaultName) {
  const c = String(v || "").trim().replace(/^["']|["']$/g, "");
  return c && !c.includes("=") ? `${defaultName}=${c}` : c;
}

// magnet раздачи «ленивых» трекеров — 7 дней по (трекер, id): страницу раздачи второй раз не открываем.
async function cachedResolve(key, fn) {
  loadState();
  const hit = magnets.get(key);
  if (hit && hit.until > now()) return { magnet: hit.magnet, infoHash: hit.infoHash };
  const x = await fn();
  if (x && (x.magnet || x.infoHash)) {
    magnets.set(key, { magnet: x.magnet || "", infoHash: x.infoHash || "", until: now() + MAGNET_TTL_MS });
    while (magnets.size > MAGNET_MAX) magnets.delete(magnets.keys().next().value);
    persist();
  }
  return x;
}
const lazyKey = (tracker, r) => `${r.lazy.via === "torapi" ? "torapi:" : ""}${tracker}:${r.lazy.topic || r.lazy.id}`;

// ---- состояние для /api/search/health ----------------------------------------------------------
// login: "cookie" | "password" | "torapi" | null; session_age_s; cf_expires_at (unix, с); login_paused_until (unix, с).
function hostOf(u) { try { return new URL(u).host; } catch { return ""; } }
function trackerState(name, base, account) {
  loadState();
  const sec = ms => (ms ? Math.floor(ms / 1000) : null);
  const t = now();
  const pause = loginPause.get(name);
  const paused = pause && pause.until > t ? pause : null;
  const envSet = !!process.env[`${name.toUpperCase()}_COOKIE`] && !rejectedCookie.has(name);
  const pw = !!(process.env[`${name.toUpperCase()}_USER`] && process.env[`${name.toUpperCase()}_PASS`]);
  const torapi = !!String(process.env.TORAPI_URL || "").trim() && name !== "nnmclub";
  let login = null, since = 0;
  if (account && envSet) { login = "cookie"; since = cookieSince.get(name)?.since || 0; }
  else if (account && pw && !paused) { login = "password"; const s = sessions.get(name); since = s && s.until > t ? s.since : 0; }
  else if (torapi) login = "torapi";
  const cf = cfCache.get(hostOf(base));
  return {
    login, session_age_s: since ? Math.max(0, Math.floor((t - since) / 1000)) : null,
    cf_expires_at: cf && cf.until > t ? sec(cf.until) : null,
    login_paused_until: paused ? sec(paused.until) : null, login_error: paused ? paused.reason : null,
    proxied: !!proxyAgent(name)
  };
}
async function flareHealth() {
  const t = now();
  while (flareCalls.length && flareCalls[0].at < t - 3600_000) flareCalls.shift();
  const calls = flareCalls.length;
  const avg = calls ? Math.round(flareCalls.reduce((a, c) => a + c.ms, 0) / calls) : null;
  if (!flare()) return { ok: null, version: null, calls_hour: calls, avg_ms: avg };
  try {
    const res = await axios.get(`${flare()}/`, { timeout: 3000, validateStatus: () => true, responseType: "json" });
    const ok = res.status === 200;
    return { ok, version: ok && res.data && res.data.version ? String(res.data.version) : null, calls_hour: calls, avg_ms: avg };
  } catch {
    return { ok: false, version: null, calls_hour: calls, avg_ms: avg };
  }
}
function tcpReachable(host, port, ms) {
  return new Promise(resolve => {
    const s = net.connect({ host, port });
    const done = ok => { clearTimeout(timer); s.destroy(); resolve(ok); };
    const timer = setTimeout(() => done(false), ms);
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}
// Туннель воркера: FlareSolverr (8191) и SOCKS (1080) на 127.0.0.1 сервера. Не настроен — ok: null.
let tunnelCache = null; // { ok, checked_at, at }
async function tunnelHealth() {
  const t = now();
  if (tunnelCache && t - tunnelCache.at < 30_000) return { ok: tunnelCache.ok, checked_at: tunnelCache.checked_at };
  const checks = [];
  const pu = proxyUrl();
  if (pu) { try { const u = new URL(pu); checks.push(tcpReachable(u.hostname, Number(u.port) || 1080, proxyTimeoutMs())); } catch { checks.push(Promise.resolve(false)); } }
  if (flare()) { try { const u = new URL(flare()); checks.push(tcpReachable(u.hostname, Number(u.port) || (u.protocol === "https:" ? 443 : 80), 3000)); } catch { checks.push(Promise.resolve(false)); } }
  const ok = checks.length ? (await Promise.all(checks)).every(Boolean) : null;
  tunnelCache = { ok, checked_at: Math.floor(t / 1000), at: t };
  return { ok, checked_at: tunnelCache.checked_at };
}

// ---- для тестов ----------------------------------------------------------------------------------
function _setClock({ now: n, sleep } = {}) {
  if (n) nowFn = n;
  if (sleep) sleepFn = sleep;
}
function _reset() {
  for (const m of [cfCache, sessions, loginPause, cookieSince, magnets, topicPages, solving, cfGen, flareSessions, polite]) m.clear();
  rejectedCookie.clear();
  flareCalls.length = 0;
  flareChain = Promise.resolve();
  agentCache = null;
  tunnelCache = null;
  loaded = false;
  if (writer) writer.flush();
  writer = null;
  if (flareSweepTimer) { clearInterval(flareSweepTimer); flareSweepTimer = null; }
  nowFn = () => Date.now();
  sleepFn = ms => new Promise(resolve => setTimeout(resolve, ms));
}
function _flush() { if (writer) writer.flush(); }

function make(h) {
  const { int, parseSize, normHash } = h;

  // magnet со страницы раздачи (RuTracker, NNM-Club) и инфо-хеш со страницы Kinozal
  function topicMagnet(html) {
    const mg = /href="(magnet:\?xt=urn:btih:[^"]+)"/i.exec(html);
    return { magnet: mg ? decodeHtml(mg[1]) : "", infoHash: mg ? normHash((/btih:([0-9a-f]{40})/i.exec(mg[1]) || [])[1]) : "" };
  }
  // Kinozal: хеш — в ответе get_srv_details.php?id=…&action=2 (первый <li> «Инфо хеш: …», нужен вход);
  // на details.php его обычно нет. Запасной разбор — <li> с одним хешем (если кириллица пришла не в той кодировке)
  function kinozalHash(html) {
    const s = String(html || "");
    const hm = /Инфо\s*хеш[\s\S]{0,200}?\b([0-9a-f]{40})\b/i.exec(s) || /<li\b[^>]*>[^<]{0,40}:\s*([0-9a-f]{40})\s*<\/li>/i.exec(s);
    return { magnet: "", infoHash: hm ? normHash(hm[1]) : "" };
  }

  // ---------- rutor (без регистрации) ----------
  function rutorBases() {
    const list = String(process.env.RUTOR_URL || "https://rutor.info,https://rutor.is,https://6tor.net").split(",").map(s => s.trim().replace(/\/+$/, "")).filter(Boolean);
    return list;
  }
  function parseRutor(html) {
    const out = [];
    for (const m of html.matchAll(/<tr\b[^>]*class="(?:gai|tum)"[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const row = m[1];
      const mg = /href="(magnet:\?[^"]+)"/i.exec(row);
      const t = /<a\b[^>]*href="\/torrent\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(row);
      if (!mg || !t) continue;
      const magnet = decodeHtml(mg[1]);
      const hash = normHash((/btih:([0-9a-f]{40})/i.exec(magnet) || [])[1]);
      if (!hash) continue;
      const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(c => c[1]);
      const sizeCell = cells.find(c => /^\s*[\d.,]+\s*(?:&nbsp;|\s)\s*[KMGT]B\s*$/i.test(c)) || "";
      const seed = /<span\b[^>]*class="green"[^>]*>([\s\S]*?)<\/span>/i.exec(row);
      const leech = /<span\b[^>]*class="red"[^>]*>([\s\S]*?)<\/span>/i.exec(row);
      out.push({
        title: text(t[2]), size: parseSize(text(sizeCell)), seeders: int(text(seed ? seed[1] : "")), leechers: int(text(leech ? leech[1] : "")),
        date: ruDate(cells[0] || ""), infoHash: hash, magnet
      });
    }
    return out;
  }
  const rutor = {
    label: "Rutor", ru: true,
    enabled: () => true,
    async search(q) {
      let lastErr;
      for (const base of rutorBases()) {
        try {
          const r = await fetchPage(`${base}/search/0/0/000/0/${encodeURIComponent(q)}`, { tracker: "rutor" });
          if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
          let rows = parseRutor(r.text);

          // Rutor Sphinx search engine requires adjacent words in queries;
          // because Russian titles on Rutor are separated from the year by the English title
          // (e.g. "Новый Человек-паук / The Amazing Spider-Man (2012)"), queries like "новый человек паук 2012"
          // return 0 results. If 0 results and query contains a year, retry without the year and filter by year.
          const yearMatch = /\b(19\d{2}|20\d{2})\b/.exec(q);
          if (!rows.length && yearMatch) {
            const cleanQ = q.replace(/\b(19\d{2}|20\d{2})\b/g, "").replace(/\s+/g, " ").trim();
            if (cleanQ.length >= 2) {
              const r2 = await fetchPage(`${base}/search/0/0/000/0/${encodeURIComponent(cleanQ)}`, { tracker: "rutor" });
              if (r2.status === 200) {
                const rows2 = parseRutor(r2.text);
                const targetYear = yearMatch[1];
                const matchingYear = rows2.filter(row => row.title && row.title.includes(targetYear));
                rows = matchingYear.length > 0 ? matchingYear : rows2;
              }
            }
          }

          if (!rows.length) debugEmpty("rutor", r.text, r.finalUrl);
          return rows;
        } catch (err) { lastErr = err; } // следующее зеркало
      }
      throw lastErr || new Error("нет доступных зеркал");
    }
  };

  // ---------- rutracker.org (аккаунт или RUTRACKER_COOKIE) ----------
  const rtBase = () => String(process.env.RUTRACKER_URL || "https://rutracker.org").trim().replace(/\/+$/, "");
  async function rtCookie() {
    return sessionCookie("rutracker", envCookie("rutracker", process.env.RUTRACKER_COOKIE, "bb_session"), async () => {
      const base = rtBase();
      const form = formBody([["login_username", process.env.RUTRACKER_USER || ""], ["login_password", process.env.RUTRACKER_PASS || ""], ["login", "Вход"]]);
      if (flare()) { // Cloudflare-safe login from the same IP as all requests (the worker)
        const sol = await flarePost(`${base}/forum/login.php`, form, "rutracker");
        if (!/bb_session=/.test(sol.cookie)) {
          if (hasCaptcha(sol.html)) throw captchaError("rutracker");
          throw new Error("вход по паролю не удался (неверный пароль или капча) — проверьте RUTRACKER_USER/RUTRACKER_PASS");
        }
        rememberCf(new URL(base).host, sol.sol, "rutracker");
        return sol.cookie;
      }
      const r = await request(`${base}/forum/login.php`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: `${base}/forum/login.php`, Origin: base },
        data: form, charset: "windows-1251", tracker: "rutracker"
      });
      if (isChallenge(r)) throw new Error("Cloudflare-защита мешает входу по паролю: используйте RUTRACKER_COOKIE + FLARESOLVERR_URL");
      const cookie = r.cookies.join("; ");
      if (!/bb_session=/.test(cookie)) {
        if (hasCaptcha(r.text)) throw captchaError("rutracker");
        throw new Error("вход не удался (пароль или капча) — задайте RUTRACKER_COOKIE");
      }
      return cookie;
    });
  }
  function parseRutracker(html) {
    const out = [];
    for (const m of html.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)) {
      const attrs = m[1], row = m[2];
      if (!/\btCenter\b|\bid="(?:trs-tr-|tor_)/i.test(attrs)) continue;
      const a = /<a\b([^>]*\btLink\b[^>]*)>([\s\S]*?)<\/a>/i.exec(row) || /<a\b([^>]*href="[^"]*viewtopic\.php\?t=\d+[^"]*"[^>]*)>([\s\S]*?)<\/a>/i.exec(row);
      const id = a && /viewtopic\.php\?t=(\d+)/.exec(a[1]);
      if (!a || !id) continue;
      const mg = /href="(magnet:\?xt=urn:btih:[^"]+)"/i.exec(row); // logged-in result rows usually carry the magnet already
      const magnet = mg ? decodeHtml(mg[1]) : "";
      const sizeAttr = /class="[^"]*\btor-size\b[^"]*"[^>]*data-ts_text="(\d+)"/i.exec(row) || /data-ts_text="(\d+)"[^>]*class="[^"]*\btor-size\b/i.exec(row);
      const sizeTxt = /<a\b[^>]*\bdl-stub\b[^>]*>([\s\S]*?)<\/a>/i.exec(row) || /<u>\s*(\d+)\s*<\/u>/i.exec(row);
      const seed = /class="[^"]*\bseedmed\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i.exec(row);
      const leech = /class="[^"]*\bleechmed\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i.exec(row);
      const stamps = [...row.matchAll(/data-ts_text="(\d{9,11})"/g)].map(x => Number(x[1]));
      let size = sizeAttr ? Number(sizeAttr[1]) : parseSize(text(sizeTxt ? sizeTxt[1] : ""));
      if (!size && sizeTxt && /^\d+$/.test(text(sizeTxt[1]))) size = Number(text(sizeTxt[1]));
      out.push({
        title: text(a[2]), size,
        seeders: int(text(seed ? seed[1] : "")), leechers: int(text(leech ? leech[1] : "")),
        date: (stamps.length ? stamps[stamps.length - 1] : 0) * 1000,
        infoHash: magnet ? normHash((/btih:([0-9a-f]{40})/i.exec(magnet) || [])[1]) : "", magnet, lazy: { topic: id[1] }
      });
    }
    return out;
  }
  // ---------- TorAPI (https://github.com/Lifailon/TorAPI): RuTracker и Kinozal без аккаунта ----------
  // Свой экземпляр на VPS (TORAPI_URL=http://127.0.0.1:8443). Используется, когда для трекера не задан
  // аккаунт/cookie; magnet берётся по id раздачи только при нажатии «В библиотеку».
  const torapiBase = () => String(process.env.TORAPI_URL || "").trim().replace(/\/+$/, "");
  const TORAPI_TIMEOUT = Number(process.env.TORAPI_TIMEOUT_MS || 20000);
  async function torapiGet(path) {
    const res = await axios.get(torapiBase() + path, {
      timeout: TORAPI_TIMEOUT, headers: { Accept: "application/json", "User-Agent": uaFor("") }, validateStatus: () => true, responseType: "json"
    });
    if (res.status === 404) return []; // «ничего не найдено» в некоторых версиях отдаётся как 404
    if (res.status !== 200) throw new Error(`TorAPI: HTTP ${res.status}`);
    let j = res.data;
    if (typeof j === "string") { try { j = JSON.parse(j); } catch { throw new Error("TorAPI вернул не JSON"); } }
    return j;
  }
  function torDate(v) {
    const t = String(v || "").trim();
    if (!t) return 0;
    const ru = ruDate(t.replace(/-/g, " ")) || ruDate(t);       // «29-Авг-25», «29.08.2025»
    if (ru) return ru;
    const d = Date.parse(t);                                      // ISO / «2025-08-29 12:00»
    return Number.isFinite(d) ? d : 0;
  }
  function torapiRows(j, tracker) {
    // {"Result":"Server is not available"} = TorAPI не достучался до трекера: показываем это, а не «0 найдено».
    if (j && !Array.isArray(j) && typeof j.Result === "string" && !/no matches|не найден|nothing/i.test(j.Result))
      throw new Error(`TorAPI: ${j.Result}${/not available/i.test(j.Result) ? " — трекер недоступен с VPS (блокировка?), нужен прокси" : ""}`);
    const list = Array.isArray(j) ? j : (Array.isArray(j && j.Result) ? j.Result : []);
    return list.filter(x => x && (x.Name || x.Title) && x.Id).map(x => ({
      title: String(x.Name || x.Title).replace(/\s+/g, " ").trim(),
      size: parseSize(String(x.Size || "")), seeders: int(String(x.Seeds ?? "").replace(/\D/g, "")), leechers: int(String(x.Peers ?? "").replace(/\D/g, "")),
      date: torDate(x.Date), infoHash: "", lazy: { via: "torapi", tracker, id: String(x.Id) }
    }));
  }
  async function torapiSearch(tracker, q) {
    return torapiRows(await torapiGet(`/api/search/title/${tracker}?query=${encodeURIComponent(q)}&page=0`), tracker);
  }
  async function torapiResolve(r) {
    const j = await torapiGet(`/api/search/id/${r.lazy.tracker}?query=${encodeURIComponent(r.lazy.id)}`);
    const x = Array.isArray(j) ? j[0] : j;
    const magnet = x && typeof x.Magnet === "string" && /^magnet:\?/i.test(x.Magnet) ? x.Magnet : "";
    const infoHash = normHash((x && x.Hash) || (/btih:([0-9a-f]{40})/i.exec(magnet) || [])[1] || "");
    if (!magnet && !infoHash) throw new Error("TorAPI не вернул magnet для этой раздачи");
    return { magnet, infoHash };
  }
  const viaTorapi = r => r && r.lazy && r.lazy.via === "torapi";

  const rtAccount = () => !!((process.env.RUTRACKER_USER && process.env.RUTRACKER_PASS) || process.env.RUTRACKER_COOKIE);
  const rutracker = {
    label: "RuTracker", ru: true,
    enabled: () => rtAccount() || !!torapiBase(),
    async search(q) {
      if (!rtAccount()) return torapiSearch("rutracker", q);
      try {
        return await this.searchAccount(q);
      } catch (err) {
        if (err.captcha && torapiBase()) return torapiSearch("rutracker", q); // капча при входе — пока через TorAPI
        throw err;
      }
    },
    async searchAccount(q) {
      const base = rtBase();
      for (let attempt = 0; attempt < 2; attempt++) {
        const cookie = await rtCookie();
        const r = await fetchPage(`${base}/forum/tracker.php?nm=${encodeCp1251(q)}`, { headers: { Cookie: cookie }, charset: "windows-1251", tracker: "rutracker" });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        if (/name="login_username"/.test(r.text)) {
          dropSession("rutracker");
          if (process.env.RUTRACKER_COOKIE && !rejectedCookie.has("rutracker")) {
            if (process.env.RUTRACKER_USER && process.env.RUTRACKER_PASS) { rejectedCookie.add("rutracker"); continue; } // fall back to password login
            throw new Error("сайт не принял cookie (устарела, неполная или создана с другого IP). Войдите заново и скопируйте ВСЕ cookie rutracker.org либо задайте RUTRACKER_USER/RUTRACKER_PASS + FLARESOLVERR_URL");
          }
          continue;
        }
        const rows = parseRutracker(r.text);
        if (!rows.length) debugEmpty("rutracker", r.text, r.finalUrl);
        return rows;
      }
      throw new Error("не удалось войти");
    },
    async resolve(r) { // magnet со страницы раздачи; .torrent — отдельно
      return cachedResolve(lazyKey("rutracker", r), async () => {
        if (viaTorapi(r)) return torapiResolve(r);
        const base = rtBase(), cookie = await rtCookie();
        const page = await fetchPage(`${base}/forum/viewtopic.php?t=${r.lazy.topic}`, { headers: { Cookie: cookie }, charset: "windows-1251", tracker: "rutracker" });
        return topicMagnet(page.text);
      });
    },
    // То же плюс HTML страницы раздачи (описание с MediaInfo — для разбора в order-search.js). Через TorAPI html нет.
    // Страница хранится в памяти 1 ч (повторный заказ того же фильма её не перекачивает); magnet — в общем кэше на 7 дней.
    async resolveDetailed(r) {
      if (viaTorapi(r)) return { ...(await this.resolve(r)), html: "" };
      const key = lazyKey("rutracker", r);
      const hit = topicPages.get(key);
      if (hit && hit.until > now()) return { ...topicMagnet(hit.html), html: hit.html };
      const base = rtBase(), cookie = await rtCookie();
      const page = await fetchPage(`${base}/forum/viewtopic.php?t=${r.lazy.topic}`, { headers: { Cookie: cookie }, charset: "windows-1251", tracker: "rutracker" });
      topicPages.set(key, { html: page.text, until: now() + 3600_000 });
      while (topicPages.size > 100) topicPages.delete(topicPages.keys().next().value);
      const x = topicMagnet(page.text);
      await cachedResolve(key, async () => x);
      return { ...x, html: page.text };
    },
    async download(r) {
      if (viaTorapi(r) && !rtAccount()) throw new Error("Файл .torrent RuTracker отдаёт только с аккаунтом — используется magnet");
      const base = rtBase(), cookie = await rtCookie();
      const res = await fetchPage(`${base}/forum/dl.php?t=${r.lazy.topic}`, { headers: { Cookie: cookie, Referer: `${base}/forum/viewtopic.php?t=${r.lazy.topic}` }, buffer: true, tracker: "rutracker" });
      if (res.status !== 200 || res.buf[0] !== 0x64) throw new Error("RuTracker не отдал .torrent (нужна авторизация или раздача закрыта)");
      return res.buf;
    }
  };

  // ---------- kinozal.tv (аккаунт или KINOZAL_COOKIE) ----------
  const kzBase = () => String(process.env.KINOZAL_URL || "https://kinozal.tv").trim().replace(/\/+$/, "");
  const kzDl = () => String(process.env.KINOZAL_DL_URL || kzBase().replace("//kinozal.", "//dl.kinozal.")).replace(/\/+$/, "");
  async function kzCookie() {
    return sessionCookie("kinozal", envCookie("kinozal", process.env.KINOZAL_COOKIE, "pass"), async () => {
      const base = kzBase();
      const form = formBody([["username", process.env.KINOZAL_USER || ""], ["password", process.env.KINOZAL_PASS || ""], ["returnto", ""]]);
      if (flare()) {
        const sol = await flarePost(`${base}/takelogin.php`, form, "kinozal");
        if (!/(^|;\s*)pass=/.test(sol.cookie)) {
          if (hasCaptcha(sol.html)) throw captchaError("kinozal");
          throw new Error("вход по паролю не удался (неверный пароль или капча) — проверьте KINOZAL_USER/KINOZAL_PASS");
        }
        rememberCf(new URL(base).host, sol.sol, "kinozal");
        return sol.cookie;
      }
      const r = await request(`${base}/takelogin.php`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: `${base}/`, Origin: base },
        data: form, charset: "windows-1251", tracker: "kinozal"
      });
      if (isChallenge(r)) throw new Error("Cloudflare-защита мешает входу по паролю: используйте KINOZAL_COOKIE + FLARESOLVERR_URL");
      const cookie = r.cookies.join("; ");
      if (!/(^|;\s*)pass=/.test(cookie)) {
        if (hasCaptcha(r.text)) throw captchaError("kinozal");
        throw new Error("вход не удался (пароль или капча) — задайте KINOZAL_COOKIE");
      }
      return cookie;
    });
  }
  function parseKinozal(html) {
    const out = [];
    for (const m of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const row = m[1];
      if (!/class=['"](?:bt|nam|sl_s)['"]/i.test(row)) continue;
      const a = /<a\b[^>]*href=['"]\/?details\.php\?id=(\d+)[^'"]*['"][^>]*>([\s\S]*?)<\/a>/i.exec(row);
      if (!a) continue;
      const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(c => text(c[1]));
      const seed = /class=['"]sl_s['"][^>]*>\s*(\d+)/i.exec(row);
      const leech = /class=['"]sl_p['"][^>]*>\s*(\d+)/i.exec(row);
      const size = /(\d[\d.,]*\s*(?:ТБ|ГБ|МБ|КБ|[KMGT]B))/i.exec(cells[3] || "") || /(\d[\d.,]*\s*(?:ТБ|ГБ|МБ|КБ|[KMGT]B))/i.exec(text(row));
      out.push({
        title: text(a[2]), size: parseSize(size ? size[1] : ""),
        seeders: int(seed ? seed[1] : cells[4]), leechers: int(leech ? leech[1] : cells[5]),
        date: ruDate(text(row)), infoHash: "", lazy: { id: a[1] }
      });
    }
    return out;
  }
  const kzAccount = () => !!((process.env.KINOZAL_USER && process.env.KINOZAL_PASS) || process.env.KINOZAL_COOKIE);
  const kinozal = {
    label: "Kinozal", ru: true,
    enabled: () => kzAccount() || !!torapiBase(),
    async search(q) {
      if (!kzAccount()) return torapiSearch("kinozal", q);
      try {
        return await this.searchAccount(q);
      } catch (err) {
        if (err.captcha && torapiBase()) return torapiSearch("kinozal", q);
        throw err;
      }
    },
    async searchAccount(q) {
      const base = kzBase();
      for (let attempt = 0; attempt < 2; attempt++) {
        const cookie = await kzCookie();
        const r = await fetchPage(`${base}/browse.php?s=${encodeCp1251(q)}&g=0&c=0&v=0&d=0&w=0&t=0&f=0`, { headers: { Cookie: cookie }, charset: "windows-1251", tracker: "kinozal" });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        if (/name=['"]password['"]/.test(r.text) && !/browse\.php\?.*page=/.test(r.text) && !/class=['"]bg['"]/.test(r.text)) {
          dropSession("kinozal");
          if (process.env.KINOZAL_COOKIE && !rejectedCookie.has("kinozal")) {
            if (process.env.KINOZAL_USER && process.env.KINOZAL_PASS) { rejectedCookie.add("kinozal"); continue; }
            throw new Error("сайт не принял cookie (устарела или создана с другого IP): скопируйте заново uid и pass либо задайте KINOZAL_USER/KINOZAL_PASS + FLARESOLVERR_URL");
          }
          continue;
        }
        const rows = parseKinozal(r.text);
        if (!rows.length) debugEmpty("kinozal", r.text, r.finalUrl);
        return rows;
      }
      throw new Error("не удалось войти");
    },
    async resolve(r) { // инфо-хеш со страницы раздачи -> magnet
      return cachedResolve(lazyKey("kinozal", r), async () => {
        if (viaTorapi(r)) return torapiResolve(r);
        const base = kzBase(), cookie = await kzCookie();
        const id = encodeURIComponent(r.lazy.id);
        const headers = { Cookie: cookie, Referer: `${base}/details.php?id=${id}`, "X-Requested-With": "XMLHttpRequest" };
        const srv = await fetchPage(`${base}/get_srv_details.php?id=${id}&action=2`, { headers, charset: "windows-1251", tracker: "kinozal" });
        let x = srv.status === 200 ? kinozalHash(srv.text) : { magnet: "", infoHash: "" };
        if (!x.infoHash) {
          const page = await fetchPage(`${base}/details.php?id=${id}`, { headers: { Cookie: cookie }, charset: "windows-1251", tracker: "kinozal" });
          x = kinozalHash(page.text);
          // страница входа вместо раздачи: сессия устарела — следующая попытка войдёт заново
          if (!x.infoHash && /name=['"]password['"]/.test(page.text)) dropSession("kinozal");
        }
        if (!x.infoHash) console.warn(`[поиск:kinozal] нет инфо-хеша для раздачи ${r.lazy.id} (get_srv_details: HTTP ${srv.status})`);
        return x;
      });
    },
    async download(r) {
      if (viaTorapi(r) && !kzAccount()) throw new Error("Файл .torrent Kinozal отдаёт только с аккаунтом — используется magnet");
      const cookie = await kzCookie();
      const res = await fetchPage(`${kzDl()}/download.php?id=${encodeURIComponent(r.lazy.id)}`, { headers: { Cookie: cookie, Referer: `${kzBase()}/details.php?id=${encodeURIComponent(r.lazy.id)}` }, buffer: true, tracker: "kinozal" });
      if (res.status !== 200 || res.buf[0] !== 0x64) throw new Error("Kinozal не отдал .torrent (нужна авторизация или недостаточно рейтинга)");
      return res.buf;
    }
  };

  // ---------- NNM-Club (аккаунт или NNMCLUB_COOKIE) ----------
  // Вёрстка — типовой phpBB-трекер (tracker.php, строки с a.topictitle и td.seedmed/leechmed). Написано по общей схеме
  // таких трекеров, без доступа к живому сайту: при расхождении включите SEARCH_DEBUG=1.
  const nnmBase = () => String(process.env.NNMCLUB_URL || "https://nnmclub.to").trim().replace(/\/+$/, "");
  const nnmLoggedOut = html => /name="username"[\s\S]{0,400}name="password"|name="password"[\s\S]{0,400}name="username"/i.test(html) && !/logout/i.test(html);
  const nnmHasAuth = () => !!((process.env.NNMCLUB_USER && process.env.NNMCLUB_PASS) || process.env.NNMCLUB_COOKIE);
  async function nnmCookie() {
    if (!nnmHasAuth()) return ""; // гостевой режим: аккаунт не нужен
    return sessionCookie("nnmclub", envCookie("nnmclub", process.env.NNMCLUB_COOKIE, "phpbb2mysql_4_sid"), async () => {
      const base = nnmBase();
      const form = formBody([["username", process.env.NNMCLUB_USER || ""], ["password", process.env.NNMCLUB_PASS || ""], ["autologin", "on"], ["redirect", "index.php"], ["login", "Вход"]]);
      if (flare()) {
        const sol = await flarePost(`${base}/forum/login.php`, form, "nnmclub");
        if (!/_(?:sid|data)=[^;\s]{8,}/.test(sol.cookie)) {
          if (hasCaptcha(sol.html)) throw captchaError("nnmclub");
          throw new Error("вход по паролю не удался (неверный пароль или капча) — проверьте NNMCLUB_USER/NNMCLUB_PASS");
        }
        rememberCf(new URL(base).host, sol.sol, "nnmclub");
        return sol.cookie;
      }
      const r = await request(`${base}/forum/login.php`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: `${base}/forum/login.php`, Origin: base }, data: form, charset: "windows-1251", tracker: "nnmclub"
      });
      if (isChallenge(r)) throw new Error("Защита сайта мешает входу по паролю: используйте NNMCLUB_COOKIE и/или FLARESOLVERR_URL");
      const cookie = r.cookies.join("; ");
      if (!/_(?:sid|data)=[^;\s]{8,}/.test(cookie)) {
        if (hasCaptcha(r.text)) throw captchaError("nnmclub");
        throw new Error("вход не удался (пароль или капча) — задайте NNMCLUB_COOKIE");
      }
      return cookie;
    });
  }
  function parseNnm(html) {
    const out = [];
    for (const m of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const row = m[1];
      if (!/seedmed|leechmed/i.test(row)) continue;
      const a = /<a\b[^>]*class="[^"]*\btopictitle\b[^"]*"[^>]*href="[^"]*viewtopic\.php\?t=(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(row)
        || /<a\b[^>]*href="[^"]*viewtopic\.php\?t=(\d+)[^"]*"[^>]*class="[^"]*\btopictitle\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(row)
        || /<a\b[^>]*href="[^"]*viewtopic\.php\?t=(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(row);
      if (!a) continue;
      const mg = /href="(magnet:\?xt=urn:btih:[^"]+)"/i.exec(row);
      const magnet = mg ? decodeHtml(mg[1]) : "";
      const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(c => c[1]);
      // ячейка размера: «<u>байты</u> 2.36 GB». Единицу ищем только в ячейке целиком (перед ней допустимы байты),
      // чтобы не поймать «700MB» из названия; точные байты из <u> надёжнее округлённого текста.
      const sizeM = cells.map(c => /^(?:\d{5,}\s+)?(\d[\d.,]*)\s*([KMGT]i?B|[КМГТ]Б)$/i.exec(text(c).trim())).find(Boolean);
      const sizeBytes = /<u>\s*(\d{5,})\s*<\/u>/i.exec(row);
      const size = sizeBytes ? Number(sizeBytes[1]) : (sizeM ? parseSize(`${sizeM[1]} ${sizeM[2]}`) : 0);
      const seed = /class="[^"]*\bseedmed\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i.exec(row);
      const leech = /class="[^"]*\bleechmed\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i.exec(row);
      out.push({
        title: text(a[2]), size, seeders: int(text(seed ? seed[1] : "")), leechers: int(text(leech ? leech[1] : "")),
        date: ruDate(text(cells[cells.length - 1] || "")),
        infoHash: magnet ? normHash((/btih:([0-9a-f]{40})/i.exec(magnet) || [])[1]) : "", magnet, lazy: { topic: a[1] }
      });
    }
    return out;
  }
  // NNM-Club ожидает поисковый запрос nm в кодировке UTF-8. Если отправлять cp1251, движок NNM-Club
  // вырезает кириллические байты как невалидный UTF-8, оставляя только цифры (напр. "2012"), из-за чего
  // сайт возвращал случайные раздачи 2012 года. При пустом запросе отдаётся общая лента свежих раздач.
  const normQ = s => String(s || "").toLowerCase().replace(/[ёэ]/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  function nnmMatching(rows, q) {
    const words = normQ(q).split(" ").filter(w => w.length >= 3 && !/^\d{4}$/.test(w));
    if (!words.length) return rows;
    const stems = words.map(w => (w.length > 5 ? w.slice(0, -2) : w)); // окончания: «бэтмена», «матрицы»
    return rows.filter(r => { const t = normQ(r.title); return stems.some(st => t.includes(st)); });
  }
  const looksIgnored = (rows, hits) => rows.length >= 5 && hits.length < rows.length * 0.3;
  async function nnmSearchPage(q, headers) {
    const base = nnmBase();
    const r = await fetchPage(`${base}/forum/tracker.php?nm=${encodeURIComponent(q)}`, { headers, charset: "windows-1251", tracker: "nnmclub" });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    let rows = parseNnm(r.text), hits = nnmMatching(rows, q);
    if (looksIgnored(rows, hits)) {
      const body = `nm=${encodeURIComponent(q)}&f=-1&o=10&s=2&submit_search=%CF%EE%E8%F1%EA`;
      const r2 = await fetchPage(`${base}/forum/tracker.php`, {
        method: "POST", data: body, charset: "windows-1251", tracker: "nnmclub",
        headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded", Referer: `${base}/forum/tracker.php` }
      }).catch(() => null);
      if (r2 && r2.status === 200) {
        const rows2 = parseNnm(r2.text), hits2 = nnmMatching(rows2, q);
        if (!looksIgnored(rows2, hits2)) return { r: r2, rows: rows2 };
        rows = rows2.length ? rows2 : rows; hits = nnmMatching(rows, q);
      }
      return { r, rows: hits }; // лента вместо поиска: оставляем только то, что подходит под запрос
    }
    return { r, rows };
  }

  const nnmclub = {
    label: "NNM-Club", ru: true,
    enabled: () => true,
    async search(q) {
      const base = nnmBase();
      if (!nnmHasAuth()) { // без аккаунта
        const { r, rows } = await nnmSearchPage(q, {});
        if (!rows.length) {
          if (nnmLoggedOut(r.text)) throw new Error("поиск на сайте требует вход: задайте NNMCLUB_USER/NNMCLUB_PASS или NNMCLUB_COOKIE");
          debugEmpty("nnmclub", r.text, r.finalUrl);
        }
        return rows;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const cookie = await nnmCookie();
        const { r, rows } = await nnmSearchPage(q, { Cookie: cookie });
        if (nnmLoggedOut(r.text)) {
          dropSession("nnmclub");
          if (process.env.NNMCLUB_COOKIE && !rejectedCookie.has("nnmclub")) {
            if (process.env.NNMCLUB_USER && process.env.NNMCLUB_PASS) { rejectedCookie.add("nnmclub"); continue; }
            throw new Error("сайт не принял cookie (устарела или создана с другого IP): скопируйте заново либо задайте NNMCLUB_USER/NNMCLUB_PASS");
          }
          continue;
        }
        if (!rows.length) debugEmpty("nnmclub", r.text, r.finalUrl);
        return rows;
      }
      throw new Error("не удалось войти");
    },
    async resolve(r) { // magnet со страницы раздачи
      return cachedResolve(lazyKey("nnmclub", r), async () => {
        const base = nnmBase(), cookie = await nnmCookie();
        const page = await fetchPage(`${base}/forum/viewtopic.php?t=${r.lazy.topic}`, { headers: { Cookie: cookie }, charset: "windows-1251", tracker: "nnmclub" });
        return topicMagnet(page.text);
      });
    }
  };

  // Разбор страниц — для тестов на сохранённых страницах (test/fixtures/trackers/).
  for (const [p, parse, page] of [[rutor, parseRutor], [rutracker, parseRutracker, topicMagnet], [kinozal, parseKinozal, kinozalHash], [nnmclub, parseNnm, topicMagnet]]) {
    Object.defineProperty(p, "parse", { value: parse, enumerable: false });
    if (page) Object.defineProperty(p, "parsePage", { value: page, enumerable: false });
  }
  // Состояние входа для /api/search/health (search.js health()).
  rutracker.state = () => trackerState("rutracker", rtBase(), rtAccount());
  kinozal.state = () => trackerState("kinozal", kzBase(), kzAccount());
  nnmclub.state = () => trackerState("nnmclub", nnmBase(), nnmHasAuth());
  rutor.state = () => ({ login: null, session_age_s: null, cf_expires_at: (() => { const c = cfCache.get(hostOf(rutorBases()[0] || "")); return c && c.until > now() ? Math.floor(c.until / 1000) : null; })(), proxied: !!proxyAgent("rutor") });

  return { rutor, rutracker, kinozal, nnmclub };
}

module.exports = {
  make, encodeCp1251, parseHelpers: { text, ruDate, decodeHtml }, redact, uaFor,
  health: { trackerState, flareHealth, tunnelHealth },
  _setClock, _reset, _flush, _sweepFlareSessions: sweepFlareSessions, _stateFile: stateFile
};

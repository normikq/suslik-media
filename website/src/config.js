"use strict";

const path = require("path");
const crypto = require("crypto");
const fs = require("fs");

const ROOT_DIR = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT || 3000);
const SITE_PASSWORD = process.env.SITE_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const ALLDEBRID_API_KEY = process.env.ALLDEBRID_API_KEY || "";
const ALLDEBRID_API_BASE = process.env.ALLDEBRID_API_BASE || "https://api.alldebrid.com";
const TMDB_API_KEY = process.env.TMDB_API_KEY || "";
// TheIntroDB (заставки и титры, services/markers.js): без ключа — 5000 запросов в день с адреса сервера, с ключом — больше
const THEINTRODB_API_KEY = process.env.THEINTRODB_API_KEY || "";
const COOKIE_SECURE = process.env.COOKIE_SECURE === "true";
const OWNER_LOCK = process.env.OWNER_LOCK !== "false";
// Автоочистка библиотеки: не открывали N дней или раздач больше максимума (services/cleanup.js)
const AUTO_CLEAN = process.env.AUTO_CLEAN !== "false";
const LIBRARY_IDLE_DAYS = Math.max(1, Number(process.env.LIBRARY_IDLE_DAYS || 10));
const LIBRARY_MAX_ITEMS = Math.max(10, Number(process.env.LIBRARY_MAX_ITEMS || 800));
// Синхронизация прогресса и дорожек по аккаунту Discord: запись, которой не пользовались N дней, удаляется (services/sync.js)
const SYNC_IDLE_DAYS = Math.max(1, Number(process.env.SYNC_IDLE_DAYS || 10));
// «Определить через ИИ» (services/aititle.js): ключ Gemini только здесь, в клиентах и репозитории его нет.
// Без ключа кнопка не показывается. Кулдаун — на пользователя, дневной лимит — на весь сервер.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const AI_TITLE_MODEL = process.env.AI_TITLE_MODEL || "gemini-3.5-flash-lite";
const AI_TITLE_COOLDOWN_MIN = Math.max(0, Number(process.env.AI_TITLE_COOLDOWN_MIN ?? 15));
const AI_TITLE_DAILY_MAX = Math.max(0, Number(process.env.AI_TITLE_DAILY_MAX ?? 200));
// «Подбор по настроению» (services/aidiscovery.js): тот же ключ Gemini, своя модель, кулдаун в секундах и дневной лимит.
const AI_DISCOVERY_MODEL = process.env.AI_DISCOVERY_MODEL || AI_TITLE_MODEL;
const AI_DISCOVERY_COOLDOWN_SEC = Math.max(0, Number(process.env.AI_DISCOVERY_COOLDOWN_SEC ?? 5));
const AI_DISCOVERY_DAILY_MAX = Math.max(0, Number(process.env.AI_DISCOVERY_DAILY_MAX ?? 500));
const TRUST_PROXY = process.env.TRUST_PROXY;
const BETA_CODE = process.env.BETA_CODE || "";
const UPDATE_TOKEN = process.env.UPDATE_TOKEN || "";
const LIBRARY_CACHE_MS = Number(process.env.LIBRARY_CACHE_MS || 20000);
const MIRROR_TTL = Math.max(1, Number(process.env.MIRROR_TTL_HOURS || 12)) * 3600;
const MIRROR_DEBUG = process.env.MIRROR_DEBUG === "1";
const STREAM_IDLE_MS = Number(process.env.STREAM_IDLE_MS || 25000);
const MIRROR_ACCEL = process.env.MIRROR_ACCEL === "1";
const FFPROBE_PATH = process.env.FFPROBE_PATH || "ffprobe";
// Поток для телевизора (Tizen): звук DTS/TrueHD → AC3 через ffmpeg, видео как есть (services/tvstream.js).
// TV_STREAM=false выключает; TV_STREAM_MAX — сколько ffmpeg сразу (каждый ~5–15 % ядра)
const FFMPEG_PATH = process.env.FFMPEG_PATH || "ffmpeg";
const TV_STREAM = process.env.TV_STREAM !== "false";
const TV_STREAM_MAX = Math.max(1, Number(process.env.TV_STREAM_MAX || 2));
// Контейнер потока: ts (MPEG-TS; AVPlay на UE40NU7100 MKV из трубы не открыл — «unknown error», 21.10) или mkv
const TV_STREAM_FORMAT = process.env.TV_STREAM_FORMAT === "mkv" ? "mkv" : "ts";
const APP_DOWNLOAD_RATE_LIMIT = "5242880";
const SERVER_REV = "2026-10-23 tv-dubs";
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SITE_PREFIX = (process.env.SITE_PREFIX || "").replace(/\/+$/, "");

// Discord OAuth2 & Access Control
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || "";
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || "";
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || "";
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || "";
const DISCORD_ROLE_ALLOW = (process.env.DISCORD_ROLE_ALLOW || "").split(",").map(s => s.trim()).filter(Boolean);
const DISCORD_ROLE_ADMIN = (process.env.DISCORD_ROLE_ADMIN || "").split(",").map(s => s.trim()).filter(Boolean);
const DISCORD_ALLOWED_USERS = (process.env.DISCORD_ALLOWED_USERS || "").split(",").map(s => s.trim()).filter(Boolean);
const DISCORD_OWNER_ID = process.env.DISCORD_OWNER_ID || "";
const DISCORD_REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || "";
const DISCORD_ENABLED = Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET);
// Discord Activity: внешний адрес сайта для ссылок «Открыть в приложении» (внутри Activity видно только discordsays.com)
const ACTIVITY_SITE_URL = (process.env.ACTIVITY_SITE_URL || "").trim().replace(/\/+$/, "");
const PASSWORD_AUTH_ENABLED = process.env.PASSWORD_AUTH_ENABLED !== "false" && Boolean(SITE_PASSWORD);
// HLS (docs/HLS.md §13): только из .env, доменов и секретов по умолчанию нет. Выключено — сайт ведёт себя как раньше.
const HLS_ENABLED = process.env.HLS_ENABLED === "true";
// «Смотреть» (variant-url с сайта и из приложений) сам ставит файл и следующие серии в очередь кодирования.
// Выключено: на CDN попадает только заказанное (docs/AI-ORDER.md).
const HLS_ENCODE_ON_WATCH = process.env.HLS_ENCODE_ON_WATCH === "true";
// Новая раздача медиатеки сама ставит все свои видео в очередь (onLibrary). Выключено: набор из нескольких сезонов,
// скачанный ради одного, кодировался целиком. Привязка к уже готовой версии работает и без флага.
const HLS_ENCODE_NEW = process.env.HLS_ENCODE_NEW === "true";
// Адрес CDN без схемы («cdn.example.org») дал бы в master.m3u8 относительные ссылки — браузер достроил бы их
// от адреса сайта и получил 404. Поэтому схема по умолчанию https://.
function normalizeCdnUrl(raw) {
  let s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol) || !u.hostname) return "";
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "";
  }
}
const HLS_CDN_URL = normalizeCdnUrl(process.env.HLS_CDN_URL);
const HLS_SIGN_SECRET = process.env.HLS_SIGN_SECRET || "";
const HLS_WORKER_TOKEN = process.env.HLS_WORKER_TOKEN || "";
const HLS_CDN_TOKEN = process.env.HLS_CDN_TOKEN || "";
const HLS_BETA_USERS = (process.env.HLS_BETA_USERS || "").split(",").map(s => s.trim()).filter(Boolean);
// §20: CDN умеет отдавать вытесненную (cold) версию прямо из архива (HLS_ARCHIVE_STREAM=1 в cdn.env) — играть её сразу
const HLS_ARCHIVE_STREAM = process.env.HLS_ARCHIVE_STREAM === "true";

// Where small runtime files live (sessions, library cache, metadata cache). Defaults to the website folder.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : ROOT_DIR;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const UPDATES_DIR = process.env.UPDATES_DIR ? path.resolve(process.env.UPDATES_DIR) : path.join(DATA_DIR, "updates");
const BETA_DIR = path.join(UPDATES_DIR, "beta");
const CHANGELOG_DIR = path.join(DATA_DIR, "changelog");
const REPORTS_DIR = path.join(DATA_DIR, "reports");
const POSTER_DIR = path.join(DATA_DIR, "poster-cache");

// Ensure runtime directories exist
for (const dir of [DATA_DIR, UPDATES_DIR, BETA_DIR, CHANGELOG_DIR, REPORTS_DIR, POSTER_DIR]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
}

// Data files
const OWNERS_FILE = path.join(DATA_DIR, "owners.json");
const FAVORITES_FILE = path.join(DATA_DIR, "favorites.json");
const COMMENTS_FILE = path.join(DATA_DIR, "comments.json"); // комментарии на страницах фильмов (services/comments.js)
const TREE_CACHE_FILE = path.join(DATA_DIR, "library-files-cache.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const MEDIA_CACHE_FILE = path.join(DATA_DIR, "media-metadata-cache.json");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const DEVICES_FILE = path.join(DATA_DIR, "devices.json");
const SHELF_FILE = path.join(DATA_DIR, "shelf.json");
const VOICE_DUCK_FILE = path.join(DATA_DIR, "voice-duck.json"); // приглушение фильма, когда говорят в Discord (services/voice-duck.js)
const TAGS_FILE = path.join(DATA_DIR, "media-tags.json"); // Dolby Vision / HDR / DTS по ffprobe, до удаления раздачи (services/mediatags.js)
const USAGE_FILE = path.join(DATA_DIR, "usage.json"); // когда раздачу последний раз открывали (services/cleanup.js)
const SYNC_FILE = path.join(DATA_DIR, "sync.json"); // прогресс и дорожки пользователей Discord (services/sync.js)
const AUDIO_TRACKS_FILE = path.join(DATA_DIR, "audio-tracks.json"); // внешние озвучки, привязанные к фильмам (services/custom-audio.js)
const AI_TITLE_FILE = path.join(DATA_DIR, "ai-titles.json"); // названия, предложенные ИИ, и кулдауны (services/aititle.js)
const MARKERS_FILE = path.join(DATA_DIR, "markers-cache.json"); // заставки и титры из AniSkip (services/markers.js)
const VARIANT_OFFSETS_FILE = path.join(DATA_DIR, "variant-offsets.json"); // подстройка времени между раздачами в комнатах (services/variant-offsets.js)
// HLS (services/hls-store.js, docs/HLS.md §3): ассеты, алиасы файлов раздач, очередь кодирования
const HLS_ASSETS_FILE = path.join(DATA_DIR, "hls-assets.json");
const HLS_ALIASES_FILE = path.join(DATA_DIR, "hls-aliases.json");
const HLS_QUEUE_FILE = path.join(DATA_DIR, "hls-queue.json");
const CARDS_FILE = path.join(DATA_DIR, "cards.json"); // постоянные записи каталога (services/cards.js)

// Заказ фильмов (docs/AI-ORDER.md, services/orders.js): заказы и индекс «фильм TMDB → раздачи»
const ORDERS_FILE = path.join(DATA_DIR, "orders.json");
const TMDB_INDEX_FILE = path.join(DATA_DIR, "tmdb-index.json");
const intEnv = (name, def, min = 0) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== "" && process.env[name] !== undefined ? Math.max(min, Math.round(v)) : def;
};
const listEnv = name => (process.env[name] || "").split(",").map(s => s.trim()).filter(Boolean);
// Владелец (§2.10): номер пользователя сайта (u_<discord id> или discord id); пусто — владелец любой админ
const OWNER_USER_ID = (process.env.OWNER_USER_ID || "").trim();
// Доверенные: заказы без одобрения (с этапа 7; на этапе 1 одобрение у всех, кроме владельца), свои лимиты
const ORDER_TRUSTED = listEnv("ORDER_TRUSTED");
const ORDER_QUEUE_MAX = intEnv("ORDER_QUEUE_MAX", 20, 1); // заказов в работе на весь сервер
const ORDER_DAY_MAX = intEnv("ORDER_DAY_MAX", 3); // остальные: в сутки
const ORDER_ACTIVE_MAX = intEnv("ORDER_ACTIVE_MAX", 1); // остальные: одновременно в работе
const ORDER_TRUSTED_DAY_MAX = intEnv("ORDER_TRUSTED_DAY_MAX", 10);
const ORDER_TRUSTED_ACTIVE_MAX = intEnv("ORDER_TRUSTED_ACTIVE_MAX", 3);
// Сколько lookup ждёт поиск по трекерам, прежде чем ответить searching и продолжить в фоне
const ORDER_LOOKUP_WAIT_MS = intEnv("ORDER_LOOKUP_WAIT_MS", 3000);
// Поиск по трекерам для заказа (services/order-search.js, §6.4–6.5)
const ORDER_SEARCH_PROVIDERS = listEnv("ORDER_SEARCH_PROVIDERS").length ? listEnv("ORDER_SEARCH_PROVIDERS") : ["rutracker", "kinozal", "rutor", "nnmclub"];
const ORDER_SEARCH_DEADLINE_MS = intEnv("ORDER_SEARCH_DEADLINE_MS", 8000, 1000);
const ORDER_MAX_GB = intEnv("ORDER_MAX_GB", 40, 1);
// Фоновые проходы заказов (опрос AllDebrid раз в минуту, индекс TMDB раз в сутки); false — выключены (тесты)
const ORDER_TICKER = process.env.ORDER_TICKER !== "false";
// (Комнаты совместного просмотра живут только в памяти: после перезапуска приложения входят заново)

if (!process.env.SESSION_SECRET) {
  console.warn("ПРЕДУПРЕЖДЕНИЕ: SESSION_SECRET не задан в .env (сгенерирован временный случайный ключ). Сеансы и временные ссылки зеркала сбросятся при перезапуске сервера.");
}
if (DISCORD_ENABLED && !(DISCORD_BOT_TOKEN && DISCORD_GUILD_ID) && DISCORD_ALLOWED_USERS.length === 0) {
  console.warn("ПРЕДУПРЕЖДЕНИЕ: вход через Discord включён, но не заданы ни бот (DISCORD_BOT_TOKEN + DISCORD_GUILD_ID), ни DISCORD_ALLOWED_USERS: войти сможет только DISCORD_OWNER_ID.");
}
// Секрет подписи CDN попадает в secure_link_md5 nginx: другие символы ломают конфиг CDN (infra/cdn)
const HLS_SECRET_RE = /^[A-Za-z0-9._~+/=-]+$/;
if (HLS_ENABLED && HLS_SIGN_SECRET && !HLS_SECRET_RE.test(HLS_SIGN_SECRET)) {
  console.warn("ПРЕДУПРЕЖДЕНИЕ: HLS_SIGN_SECRET содержит недопустимые символы (можно A-Z a-z 0-9 . _ ~ + / = -): подписи CDN не совпадут с nginx.");
}
if (HLS_ENABLED && process.env.HLS_CDN_URL && !HLS_CDN_URL) {
  console.warn("ПРЕДУПРЕЖДЕНИЕ: HLS_CDN_URL не похож на адрес (нужно https://cdn.<домен>): HLS выдаваться не будет.");
} else if (HLS_ENABLED && HLS_CDN_URL && !/^https?:\/\//i.test(String(process.env.HLS_CDN_URL).trim())) {
  console.warn(`ПРЕДУПРЕЖДЕНИЕ: в HLS_CDN_URL нет схемы — используется ${HLS_CDN_URL}. Лучше записать её явно.`);
}
if (!SITE_PASSWORD) {
  console.warn("ПРЕДУПРЕЖДЕНИЕ: SITE_PASSWORD не задан. Вход будет недоступен, пока пароль не будет указан в .env.");
}

module.exports = {
  ROOT_DIR,
  PORT,
  SITE_PASSWORD,
  SESSION_SECRET,
  ALLDEBRID_API_KEY,
  ALLDEBRID_API_BASE,
  TMDB_API_KEY,
  THEINTRODB_API_KEY,
  COOKIE_SECURE,
  OWNER_LOCK,
  TRUST_PROXY,
  BETA_CODE,
  UPDATE_TOKEN,
  LIBRARY_CACHE_MS,
  MIRROR_TTL,
  MIRROR_DEBUG,
  STREAM_IDLE_MS,
  MIRROR_ACCEL,
  FFPROBE_PATH,
  FFMPEG_PATH,
  TV_STREAM,
  TV_STREAM_MAX,
  TV_STREAM_FORMAT,
  APP_DOWNLOAD_RATE_LIMIT,
  SERVER_REV,
  SESSION_MAX_AGE_MS,
  DATA_DIR,
  PUBLIC_DIR,
  UPDATES_DIR,
  BETA_DIR,
  CHANGELOG_DIR,
  REPORTS_DIR,
  POSTER_DIR,
  OWNERS_FILE,
  FAVORITES_FILE,
  COMMENTS_FILE,
  TREE_CACHE_FILE,
  SESSIONS_FILE,
  MEDIA_CACHE_FILE,
  USERS_FILE,
  DEVICES_FILE,
  SHELF_FILE,
  VOICE_DUCK_FILE,
  USAGE_FILE,
  TAGS_FILE,
  SYNC_FILE,
  AUDIO_TRACKS_FILE,
  AI_TITLE_FILE,
  MARKERS_FILE,
  VARIANT_OFFSETS_FILE,
  HLS_ASSETS_FILE,
  HLS_ALIASES_FILE,
  HLS_QUEUE_FILE,
  CARDS_FILE,
  ORDERS_FILE,
  TMDB_INDEX_FILE,
  OWNER_USER_ID,
  ORDER_TRUSTED,
  ORDER_QUEUE_MAX,
  ORDER_DAY_MAX,
  ORDER_ACTIVE_MAX,
  ORDER_TRUSTED_DAY_MAX,
  ORDER_TRUSTED_ACTIVE_MAX,
  ORDER_LOOKUP_WAIT_MS,
  ORDER_SEARCH_PROVIDERS,
  ORDER_SEARCH_DEADLINE_MS,
  ORDER_MAX_GB,
  ORDER_TICKER,
  HLS_ENABLED,
  HLS_ENCODE_ON_WATCH,
  HLS_ENCODE_NEW,
  HLS_CDN_URL,
  normalizeCdnUrl,
  HLS_SIGN_SECRET,
  HLS_WORKER_TOKEN,
  HLS_CDN_TOKEN,
  HLS_BETA_USERS,
  HLS_ARCHIVE_STREAM,
  HLS_SECRET_RE,
  GEMINI_API_KEY,
  AI_TITLE_MODEL,
  AI_TITLE_COOLDOWN_MIN,
  AI_TITLE_DAILY_MAX,
  AI_DISCOVERY_MODEL,
  AI_DISCOVERY_COOLDOWN_SEC,
  AI_DISCOVERY_DAILY_MAX,
  SYNC_IDLE_DAYS,
  AUTO_CLEAN,
  LIBRARY_IDLE_DAYS,
  LIBRARY_MAX_ITEMS,
  SITE_PREFIX,
  DISCORD_CLIENT_ID,
  DISCORD_CLIENT_SECRET,
  DISCORD_BOT_TOKEN,
  DISCORD_GUILD_ID,
  DISCORD_ROLE_ALLOW,
  DISCORD_ROLE_ADMIN,
  DISCORD_ALLOWED_USERS,
  DISCORD_OWNER_ID,
  DISCORD_REDIRECT_URI,
  DISCORD_ENABLED,
  ACTIVITY_SITE_URL,
  PASSWORD_AUTH_ENABLED
};

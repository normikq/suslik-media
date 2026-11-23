"use strict";

const express = require("express");
const path = require("path");
const config = require("./config");
const { securityHeaders, setupTrustProxy, sameOriginWrites } = require("./middleware/security");
const { createSessionMiddleware } = require("./middleware/auth");
const { PRECOMPRESSED, precompressed, sendPrecompressed } = require("./services/precompressed");
const { libraryChanged } = require("./services/library");

// Routers
const authRoutes = require("./routes/auth");
const libraryRoutes = require("./routes/library");
const cardsRoutes = require("./routes/cards");
const favoritesRoutes = require("./routes/favorites");
const commentsRoutes = require("./routes/comments");
const magnetsRoutes = require("./routes/magnets");
const searchRoutes = require("./routes/search");
const mirrorRoutes = require("./routes/mirror");
const updatesRoutes = require("./routes/updates");
const mediaRoutes = require("./routes/media");
const roomsRoutes = require("./routes/rooms");
const syncRoutes = require("./routes/sync");
const tagsRoutes = require("./routes/tags");
const tvRoutes = require("./routes/tvstream");
const customAudioRoutes = require("./routes/custom-audio");
const aiTitleRoutes = require("./routes/aititle");
const markersRoutes = require("./routes/markers");
const activity = require("./routes/activity");
const hlsRoutes = require("./routes/hls");
const titleRoutes = require("./routes/title");
const ordersRoutes = require("./routes/orders");
const aiRoutes = require("./routes/ai");
const orders = require("./services/orders");

function createApp() {
  const app = express();
  // Постоянные записи каталога (docs/HLS.md §21): до первых событий HLS и первой чистки данных
  if (config.HLS_ENABLED) require("./services/cards").init();

  app.disable("x-powered-by");

  // Заголовки безопасности
  app.use(securityHeaders);

  // Behind nginx/Caddy set TRUST_PROXY=1 so req.protocol/host and client IP reflect the public HTTPS request.
  setupTrustProxy(app);

  // Discord Activity открывает корень сайта (с frame_id): ей — своя страница, а не сайт
  app.get("/", activity.activityPage);

  // Страница и стили сайта сжимаются один раз (gzip и brotli), а не на каждый запрос
  app.get(["/", "/index.html", "/redesign.css"], (req, res, next) => {
    if (!sendPrecompressed(req, res, PRECOMPRESSED[req.path] || "index.html")) next();
  });

  // Страница фильма (docs/HLS-CLIENT.md «Страница фильма»): /watch/<номер раздачи>?s=&e=|f=&t= — своя страница со своим
  // CSP (хеши её встроенных скриптов; их нет, код — watch.js). Номер не из цифр — та же страница с 404 («Не найдено»).
  // Лишний путь после номера (/watch/1/, /watch/1/dune) — относительный редирект на /watch/1: страница грузит свои файлы
  // по «../watch.js», а сайт может стоять под путём (/media/, docs/MIGRATION.md), поэтому абсолютный адрес нельзя.
  app.get(/^\/watch\/([^/]+)(\/.*)?$/, (req, res, next) => {
    const id = req.params[0];
    const rest = req.params[1];
    if (rest) {
      const q = req.originalUrl.indexOf("?");
      const depth = (rest.match(/\//g) || []).length;
      return res.redirect(302, "../".repeat(depth) + encodeURIComponent(id) + (q >= 0 ? req.originalUrl.slice(q) : ""));
    }
    if (!/^\d{1,15}$/.test(id)) res.status(404);
    if (!sendPrecompressed(req, res, "watch.html")) next();
  });

  // Сжатие текстовых ответов (страница, JSON медиатеки и поиска, CSS/JS)
  try {
    const compression = require("compression");
    const NO_COMPRESS = /^\/(?:api\/file\/proxy|api\/playlist|api\/app\/download)(?:\/|$)/;
    app.use(
      compression({
        threshold: 1024,
        filter: (req, res) => !NO_COMPRESS.test(req.path) && !req.headers.range && compression.filter(req, res)
      })
    );
  } catch {
    console.warn("Модуль compression не установлен (npm install): ответы отдаются без сжатия.");
  }

  // Something changed through the site/apps: the short library cache is dropped
  const LIBRARY_CHANGES = /^\/api\/(?:magnets|torrents|search\/add|cards)(?:\/|$)/;
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD" && LIBRARY_CHANGES.test(req.path)) {
      res.on("finish", () => {
        if (res.statusCode < 400) libraryChanged();
      });
    }
    next();
  });

  // HLS: кодировщик и CDN (Bearer-токены, без cookie) — свой парсер JSON до 256 КБ, поэтому до общего (20 КБ)
  app.use(hlsRoutes.internal);

  // Body parsers
  app.use("/api/playlist", express.json({ limit: "200kb" }));
  app.use("/api/app/changelog", express.json({ limit: "200kb" }));
  app.use("/api/sync", express.json({ limit: "512kb" })); // первая выгрузка прогресса — до 500 записей
  app.use(/^\/api\/rooms\/[^/]+\/rutracker\/reply$/, express.json({ limit: "512kb" })); // до 100 раздач RuTracker от ПК (routes/activity.js)
  app.use(express.json({ limit: "20kb" }));
  app.use(express.urlencoded({ extended: false, limit: "20kb" }));

  // Изменяющие запросы с cookie — только со страниц самого сайта
  app.use(sameOriginWrites);

  // Sessions
  app.use(createSessionMiddleware());

  // Mount API routes
  app.use(authRoutes);
  app.use(libraryRoutes);
  app.use(cardsRoutes);
  app.use(favoritesRoutes);
  app.use(commentsRoutes);
  app.use(magnetsRoutes);
  app.use(searchRoutes);
  app.use(mirrorRoutes);
  app.use(updatesRoutes);
  app.use(mediaRoutes);
  app.use(roomsRoutes);
  app.use(syncRoutes);
  app.use(tagsRoutes);
  app.use(tvRoutes);
  app.use(customAudioRoutes);
  app.use(aiTitleRoutes);
  app.use(markersRoutes);
  app.use(hlsRoutes.router);
  app.use(titleRoutes);
  // Заказ фильмов (docs/AI-ORDER.md §4) и счётчики ИИ; фон заказов (опрос AllDebrid, сроки, индекс TMDB) — ORDER_TICKER
  app.use(ordersRoutes);
  app.use(aiRoutes);
  orders.start();
  app.use(activity.router);

  // Static files
  app.use(
    express.static(config.PUBLIC_DIR, {
      index: "index.html",
      dotfiles: "deny",
      setHeaders: (res, filePath) => {
        if (/\.html?$/i.test(filePath)) {
          res.setHeader("Cache-Control", "no-cache");
          const page = precompressed("index.html");
          if (page && page.csp) res.setHeader("Content-Security-Policy", page.csp);
        } else if (
          /\.woff2$/i.test(filePath) ||
          (/\.(?:css|js)$/i.test(filePath) && res.req && res.req.query && res.req.query.v)
        ) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
      }
    })
  );

  // Страница привязки устройства /link — та же главная. Остальные неизвестные адреса — на главную: по чужому пути
  // («/ api/…» с пробелом) её скрипты и запросы «api/…» уходили не туда, и оставалась пустая заставка.
  // Относительный адрес: сайт может стоять под путём (/media/, docs/MIGRATION.md)
  app.get("*path", (req, res, next) => {
    if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Не найдено." });
    if (!/^\/link\/?$/.test(req.path)) {
      const depth = (req.path.match(/\//g) || []).length - 1;
      return res.redirect(302, "../".repeat(depth) || "./");
    }
    if (sendPrecompressed(req, res, "index.html")) return;
    const page = precompressed("index.html");
    if (page && page.csp) res.setHeader("Content-Security-Policy", page.csp);
    res.sendFile(path.join(config.PUBLIC_DIR, "index.html"), err => {
      if (err) next(err);
    });
  });

  // Error handling middleware
  app.use((err, req, res, next) => {
    if (res.headersSent) {
      console.error("Ошибка после начала ответа:", err.message);
      return res.destroy();
    }
    if (err && err.type === "entity.too.large") {
      return res.status(413).json({
        error: req.path === "/api/torrents" ? "Торрент-файл должен быть не больше 1 МБ." : "Слишком большой запрос."
      });
    }
    if (err && err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Некорректный запрос: тело не является JSON." });
    }
    if (err && err.status >= 400 && err.status < 500 && err.expose) {
      return res.status(err.status).json({ error: "Некорректный запрос." });
    }
    console.error("Ошибка запроса:", err.message);
    res.status(err.status || 500).json({ error: "Непредвиденная ошибка сервера." });
  });

  return app;
}

module.exports = { createApp };

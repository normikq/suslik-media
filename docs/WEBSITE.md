# Suslik Media — Сервер и веб-интерфейс (`website/`)

Документация по серверной части и веб-клиенту Suslik Media: архитектура, устройство файлов, маршруты API, зеркалирование медиапотоков, интеграция с трекерами и развёртывание.

---

## 1. Назначение и архитектурная роль

Серверная часть Suslik Media (`website/`) выполняет две ключевые функции:
1. **Бэкенд и зеркало (Proxy) медиатеки AllDebrid:**
   - Поскольку AllDebrid и многие торрент-трекеры заблокированы в РФ, сервер (развёрнутый на зарубежном VPS) выступает доверенным шлюзом.
   - Все запросы к AllDebrid API, парсинг трекеров, загрузка метаданных/постеров и раздача видеопотоков осуществляются через сервер.
   - Прямой трафик видео проксируется через связку **Node.js** (проверка HMAC-подписи и получение прямых ссылок) и **nginx** (`X-Accel-Redirect` для высокопроизводительной отдачи без нагрузки на Event Loop Node.js).
2. **Веб-интерфейс и дистрибуция клиентских приложений:**
   - Легковесный одностраничный веб-клиент (`public/index.html`) для просмотра и управления медиатекой из браузера.
   - Система самообновления мобильного и десктопного клиентов: раздача APK и MSI (каналы `beta` и `stable`), загрузка артефактов из CI GitHub Actions, приём телеметрии и отчётов об ошибках (`crash reports`).

---

## 2. Структура файлов `website/`

```
website/
├── server.js               Точка входа: запуск Express-сервера и таймауты сокетов (~25 строк)
├── src/                    Модульная архитектура сервера
│   ├── app.js              Фабрика Express-приложения createApp(), middleware и сборка маршрутов
│   ├── config.js           Конфигурация, переменные окружения (.env), пути к данным
│   ├── middleware/         Промежуточные обработчики
│   │   ├── auth.js         Сессии (FileSessionStore), resolveAuth (сессия или токен устройства), requireLogin, deviceId, verifyPassword
│   │   ├── rate-limit.js   Ограничители частоты запросов (rate limiters)
│   │   └── security.js     Заголовки безопасности (HSTS, CSP, X-Frame) и trust proxy
│   ├── routes/             Маршруты API Express
│   │   ├── auth.js         /api/login, /api/logout, /api/session, /api/status, вход через Discord, вход устройств по коду
│   │   ├── rooms.js        /api/rooms — комнаты совместного просмотра и поток событий (SSE)
│   │   ├── library.js      /api/library
│   │   ├── favorites.js    /api/favorites
│   │   ├── magnets.js      /api/magnets, /api/torrents, файлы и отмена
│   │   ├── search.js       /api/search, /api/search/add
│   │   ├── mirror.js       /api/file/mirror-url, /api/file/variant-url, /api/file/proxy, /api/playlist
│   │   ├── updates.js      /api/app/* (обновления, каналы beta/stable, changelog, отчёты)
│   │   ├── media.js        /api/media-metadata, /api/poster, /api/poster/img
│   │   ├── sync.js         /api/sync — прогресс и дорожки по аккаунту Discord (с key/cid — запись и по canonical_id)
│   │   ├── tags.js         /api/tags — метки Dolby Vision / HDR / DTS
│   │   ├── tvstream.js     /api/file/tv-info, /api/file/tv — поток для Samsung TV (ffmpeg)
│   │   ├── custom-audio.js /api/custom-audio — внешние озвучки (docs/CUSTOM-AUDIO-API.md)
│   │   ├── aititle.js      /api/library/…/ai-title — «Определить через ИИ» (docs/AI-TITLE.md)
│   │   └── markers.js      /api/markers — заставки и титры (docs/MARKERS.md)
│   ├── services/           Бизнес-логика подсистем
│   │   ├── alldebrid.js    Клиент AllDebrid API, деревья файлов, кэш структуры
│   │   ├── discord.js      OAuth2 Discord (обмен кода, профиль, отзыв токена), проверка участника и ролей ботом
│   │   ├── users.js        Пользователи (users.json), токены устройств (devices.json, только хеши), коды связки
│   │   ├── rooms.js        Комнаты совместного просмотра: состояние, участники, ожидание загрузки
│   │   ├── shelf.js        «Мои фильмы»: личный список раздач (shelf.json, /api/shelf)
│   │   ├── downloads.js    Лимиты (2 активных на IP), привязка раздач к владельцам
│   │   ├── favorites.js    Управление избранным по устройствам (cookie sdev)
│   │   ├── library.js      Сборка медиатеки AllDebrid, кэширование и инвалидация
│   │   ├── mirror.js       Генерация и валидация подписей, проксирование видеопотока
│   │   ├── updates.js      Версионирование, кэш changelog, чистка старых сборок, отчёты
│   │   ├── metadata.js     ffprobe-анализ видеопотоков (битрейт, кодек, FPS)
│   │   ├── posters.js      Поиск постеров TMDB и локальное кэширование картинок
│   │   ├── mediatags.js    Метки по ffprobe (media-tags.json)
│   │   ├── sync.js         Прогресс по аккаунту (sync.json), чистка через SYNC_IDLE_DAYS
│   │   ├── cleanup.js      Автоочистка давно не открытых раздач (AUTO_CLEAN=false выключает)
│   │   ├── tvstream.js     ffprobe/ffmpeg для ТВ: что ТВ не сыграет, перепаковка звука
│   │   ├── custom-audio.js, audio-duration.js  Внешние озвучки
│   │   ├── aititle.js      Gemini: название, тип, сезон (ai-titles.json)
│   │   ├── markers.js      TheIntroDB / AniSkip (markers-cache.json)
│   │   └── precompressed.js Предварительное сжатие index.html/redesign.css (gzip/br) и CSP
│   └── utils/              Вспомогательные модули
│       ├── helpers.js      clientIp, readCookie, safeHttpsUrl, cleanFileName, contentDisposition, basePath/publicBase (путь сервера)
│       └── json-writer.js  Атомарная отложенная запись JSON с flush по сигналам SIGINT/SIGTERM
├── search.js               Мета-поиск торрентов: Prowlarr, Jackett, TPB (apibay), nyaa, yts
├── search-ru.js            Парсеры русскоязычных трекеров (rutor, rutracker, kinozal, NNM-Club)
├── classify.js             Классификатор типа раздач (фильм, сериал, другое)
├── poster-query.js         Очистка названий релизов для поиска постеров в TMDB
├── tmdb-kind.js            Уточнение типов фильмов/сериалов через TMDB
├── public/
│   ├── index.html          Веб-клиент (HTML/CSS/JS в одном файле)
│   ├── redesign.css        Стили оформления «Проекторная»
│   ├── redesign.js         Логика интерфейса и анимации сайта
│   ├── home.js             Боковая панель, баннер «Продолжить просмотр», метки на постерах
│   ├── searchcore.js       Разбор и фильтр раздач (копия tizen/js/searchcore.js — правим обе)
│   ├── i18n.js             Клиентский модуль локализации (window.tr, автоподстановка data-i18n)
│   ├── locales/            Файлы локализации веб-клиента (ru.json)
│   └── fonts/              Шрифты Onest и Unbounded
├── scripts/
│   └── check.js            Комплексная проверка синтаксиса всех модулей и страниц (npm run check)
├── test/                   Модульные тесты (node --test): классификатор, постеры, вход и комнаты, синхронизация, ИИ,
│                           заставки, озвучки, поток ТВ, локализация, путь сервера (base-path.test.js) и др.
├── NGINX-MIRROR.md         Конфигурация nginx для X-Accel-Redirect зеркала
├── TORAPI.md               Документация по работе с API трекеров и Cloudflare bypass
├── UPDATES.md              Схема раздачи обновлений и переключения beta/stable каналов
└── .env.example            Шаблон конфигурации переменных окружения
```

---

## 3. Маршруты API (`src/routes/`)

Все API-эндпоинты начинаются с `/api/`. Если сервер стоит под путём (`https://домен/путь/`), nginx срезает путь и сообщает
его заголовком `X-Forwarded-Prefix`; адреса, которые сервер отдаёт клиентам (зеркало, плейлисты, озвучки, поток ТВ, Discord),
собираются через `publicBase(req)` с этим путём. Подробно: `docs/MIGRATION.md`.

### 3.1. Аутентификация и сессии
Вход двумя способами: через Discord (основной) и по общему паролю (запасной, выключается `PASSWORD_AUTH_ENABLED=false`).
Каждый запрос проходит `resolveAuth`: сначала токен устройства (`X-Device-Token` или `Authorization: Bearer`), потом сессия.
- `POST /api/login` — вход по общему паролю (`SITE_PASSWORD`, можно bcrypt-хеш). Сессия без пользователя: профиль `shared` с ролью admin.
- `GET /api/auth/discord/start?return=<путь>` — начало входа через Discord (scope только `identify`). `return` — куда вернуть после входа
  (только путь этого сайта; без него — страница из `Referer`, иначе главная с `SITE_PREFIX`). Одноразовый `state` — в сессии и запасной cookie.
- `GET /api/auth/discord/callback` — обмен кода, профиль, **немедленный отзыв токена Discord**, проверка участника и ролей ботом,
  новая сессия с `uid`. Отказ — страница «Доступ ограничен» со ссылкой на главную того же сайта (`/media/`).
- `POST /api/auth/device` — код связки для ТВ/ПК (`user_code` вида `A3F-821`, 10 мин) и ссылка `…/link?code=…`.
- `GET /api/auth/device/check`, `POST /api/auth/device/confirm` (нужен вход) — подтверждение кода на сайте.
- `POST /api/auth/device/poll` — устройство забирает токен (`device_token`, хранится у устройства; на сервере только SHA-256) и профиль. 410 — код истёк.
- `POST /api/logout` — конец сессии; если вошли по токену устройства — токен отзывается.
- `GET /api/session` — `authenticated`, профиль `user` (`id`, `name`, `avatar`, `role`), `discord_enabled`, `password_enabled`,
  `discord_client_id` (публичный ID приложения Discord — для активности в профиле на ПК).

Роль пользователя перепроверяется ботом раз в 15 минут; без роли (`denied`) сессии и токены устройств перестают действовать.
Роль `admin` сервер проверяет при удалении чужих и готовых раздач (`removeChecker`) и в «Определить через ИИ» для чужих
раздач и статистики (`requireAdmin` в `routes/aititle.js`).

### 3.1.1. Совместный просмотр (`/api/rooms`)
Комнаты живут в памяти сервера (перезапуск — комнаты пропадают). Транспорт — Server-Sent Events, а не WebSocket.
- `POST /api/rooms` (`client_id`) — создать комнату; создатель — ведущий (`host_id`, при общем пароле — его устройство `host_client_id`).
- `GET /api/rooms/:id` — состояние; `POST /api/rooms/:id/join` — «кто я» (в список участников попадают с открытием потока).
- `GET /api/rooms/:id/events?client_id=…` — поток событий (`init`, `state_changed`, `member_joined`, `member_left`), `X-Accel-Buffering: no`.
  Участник — это открытый поток: закрылся последний поток устройства — его нет в комнате.
- `POST /api/rooms/:id/leave` — выйти сразу.
- `POST /api/rooms/:id/action` — `change_file`, `play`, `pause`, `seek`, `rate` — **только ведущий**; `buffering` и `variant_change` — любой участник про себя (аккаунт не может менять другого). `variant_key` проверяется: формат `<adId>|<путь>` и, если у файла есть список `variants`, ключ из него; в `buffering` неверный ключ молча пропускается, в `variant_change` — ошибка. Повторное `suggest` того же фильма (по `canonical_id`) пополняет `variants` кандидата (до 30).
- `room.file` (протокол комнат): сохраняет `key` (дефолтный файл ведущего для старых клиентов), а также канонический идентификатор `canonical_id`, монтажную версию `edition` и список пресетов качества `variants: [{ key, label, resolution, source_type, video_tech, audio_tech, bitrate_mbps, size_bytes, duration_sec, offset_ms, score, hardware_flags }]`.
- Голосование и рулетка (`candidates`): хранят канонические сущности с постером TMDB, русским/оригинальным названием, годом, версией монтажа и списком прикреплённых вариантов качества.

Правила доступа и время жизни комнат:
- **1 аккаунт = 1 активная комната** (`moveAccount`, `findUserActiveRoom`, `accountActiveDevices`): один аккаунт может одновременно смотреть только на одном устройстве. При явном входе или создании комнаты с нового устройства (`client_id`) старое устройство (например, ПК при внезапном отключении электричества, севший телефон или переход на ТВ) автоматически освобождает место, а его зависший поток закрывается. Запомненный выбор устройства (`accountActiveDevices`) защищает от гонки: авто-повторы старого устройства получают 403 и не могут перехватить место у нового устройства во время установки TLS-соединения. Если ушедшее устройство было ведущим, права ведущего переходят к новому устройству при его фактическом подключении к потоку. Повторный вход / переподключение с того же устройства в ту же комнату разрешено. Для входа по общему паролю (`shared`) совместный просмотр нескольких устройств сохраняется.
- **Время жизни пустой комнаты**: когда последний участник покидает комнату (`empty_since`), воспроизведение ставится на паузу. Пустая комната удаляется через 5 минут (`EMPTY_ROOM_TTL_MS`, таймер очистки `sweepRooms` проверяет раз в 30 секунд). То же правило действует для комнат, в которые после создания так никто и не подключился.

Состояние: `playing`, `pos` в момент `anchor_server_ms`, `rate`, `seq`, `waiting`. Пока у кого-то `buffering` (не дольше 30 с), комната
ждёт (`waiting`, время стоит); все готовы — идёт дальше с того же места. Никого не осталось — пауза.

### 3.2. Медиатека (AllDebrid Library)
- `GET /api/library` — получение списка всех magnet-раздач пользователя. Сервер запрашивает статус в AllDebrid, кэширует его и отдаёт клиентам в оптимизированном формате.
- `GET /api/magnets/:id` — детальная информация по конкретной раздаче.
- `GET /api/magnets/:id/files` — пакетный запрос дерева файлов раздачи (`POST /v4/magnet/files`).
- `POST /api/magnets/:id/delete` (или `cancel`) — удаление или отмена загрузки раздачи. Защищено механизмом **Owner Lock** (`owners.json`): только устройство, добавившее раздачу, может её удалить.

### 3.3. Добавление медиа
- `POST /api/magnets` — добавление новой magnet-ссылки в AllDebrid.
- `POST /api/torrents` — загрузка `.torrent` файла в AllDebrid.

### 3.4. Поиск торрентов
- `GET /api/search?q=...&cat=...` — мета-поиск по всем подключённым индексаторам и трекерам.
  - Параллельный опрос rutor, rutracker, kinozal, NNM-Club, Prowlarr/Jackett.
  - Объединение дублей по infohash.
  - Приоритет русскоязычных трекеров (бейдж `RU`).
  - Классификация результатов через `classify.js`.
- `POST /api/search/add` — мгновенная отправка найденного результата в AllDebrid (автоматическое получение magnet со страницы раздачи или скачивание `.torrent`).
- `GET /api/favorites`, `POST /api/favorites` — управление списком избранного.

### 3.5. Стриминг и Зеркало видео (Video Proxy)
- `GET /api/file/mirror-url?link=...&name=...` — генерация защищённой подписанной ссылки зеркала (подпись живёт 12 ч; приложения берут здесь новую, когда старая истекла; свой лимит 300 в минуту):
  `/api/file/proxy/<имя>?link=<ссылка>&exp=<время>&sig=<HMAC-SHA256>`.
- `GET /api/file/proxy/:name` — эндпоинт зеркала.
  1. Проверяет цифровую подпись `sig` и срок действия `exp` секретом `SESSION_SECRET`.
  2. Запрашивает у AllDebrid актуальный URL файла.
  3. С `MIRROR_ACCEL=1` отдаёт `X-Accel-Redirect: /_alld/...` (nginx берёт байты с файл-хоста сам, см. `website/NGINX-MIRROR.md`), иначе передаёт поток через Node. HEAD отдаёт только заголовки. Ответ идёт с `Content-Security-Policy: sandbox`, чтобы HTML из раздачи не выполнялся как страница сайта.
  4. Поддерживает HTTP range-запросы (`206 Partial Content`) для мгновенной перемотки.

### 3.6. Сериалы и Плейлисты
- `POST /api/file/variant-url` — ссылка зеркала для другого релиза (пресета качества) без выхода из плеера. Тело: `{ variant_key }` вида `<adId>|<путь>` или `{ ad_id, path }`. Ответ: `url`, `variant_key`, `audio` (озвучки рядом с файлом и пользовательские), `subtitles`. Только POST (путь файла не должен попадать в логи nginx). Ответ без озвучек пользователей кэшируется в памяти не дольше срока подписи ссылок и 15 мин; подбор файлов рядом с видео — `services/sidecars.js`. Как и `/api/playlist`, не проверяет, что раздача входит в медиатеку пользователя — любая раздача аккаунта AllDebrid.
- `POST /api/playlist` — генерация плейлиста сезона `.m3u`.
- `GET /api/playlist/:id/:name` — отдача подписанного M3U-файла, содержащего список последующих серий до конца сезона с уже сгенерированными зеркальными ссылками.

### 3.7. Метаданные и Постеры (TMDB)
- `POST /api/media-metadata` — сведения о видео через ffprobe (не больше двух процессов сразу, одинаковые запросы ждут один анализ).
- `GET /api/poster` — постер и признак «мультфильм»; для баннера «Продолжить просмотр» ещё `backdrop` (лучший широкий кадр без надписей, `/api/poster/img/w1280/…`), `logo` (логотип названия, русский или английский), `overview` (по-русски), `year`, `rating`. Кадры и логотип берутся из `/{movie|tv}/{id}/images` и карточки TMDB (`addBannerExtras` в `services/posters.js`); любой сбой этих запросов оставляет ответ поиска. Старые клиенты лишние поля игнорируют.
- `GET /api/tags` (`routes/tags.js`, `services/mediatags.js`) — `{tags: {id: ["Dolby Vision","HDR","DTS-HD MA"]}, profiles: {id: MediaVariant}, pending}`: метки для постеров по самому файлу и композитные профили качества (`MediaVariant`). ffprobe читает самый большой видеофайл готовой раздачи один раз (запись DOVI → Dolby Vision, PQ/HLG → HDR, дорожка dts → DTS / DTS-HD / DTS-HD MA / DTS:X), по одной раздаче в фоне, пауза 1,5 с, общий лимит ffprobe с `/api/media-metadata`. `buildMediaVariant` формирует профиль качества: разрешение (4K/1080p/720p/SD), тип источника (Remux/BDRip/Web-DL/HDTV), видеотехнологии (DV/HDR10+/HDR10/10-bit/SDR), звук (TrueHD Atmos/DTS:X/DTS-HD MA/DTS 5.1/DD+/AC3), битрейт, размер, вычисляет весовой рейтинг `score` (`calculateScore`) и аппаратные метки `hardware_flags` (`dts`, `dv`, `hdr`, `heavy` через `getHardwareFlags`). Ответ хранится в `media-tags.json`, пока раздача есть в AllDebrid (удалённые убираются при запросе, если список настоящий, не устаревшая копия); не вышло — повтор через 6 ч, не больше 3 раз. Клиенты переспрашивают каждые 30 с, пока `pending > 0`; без ответа сервера метки угадываются по названию.
- `GET /api/poster/img/...` (свой лимит 1000 в минуту) — локальное кэширование и проксирование картинок постеров (чтобы клиенты не зависели от блокировок `image.tmdb.org` и экономили трафик).

### 3.8. Обновления приложений (App Update Distribution)
- `GET /api/app/update?platform=android|desktop` — свежая версия для клиента (бета — с заголовком `X-Beta-Code`): версия, размер, `sha256`, заметки. Файл, положенный вручную, предлагается через минуту после того, как перестал меняться.
- `GET /api/app/download/:file` — скачивание дистрибутива APK или MSI.
- `POST /api/app/upload` — защищённая загрузка новых сборок из GitHub Actions (по токену `UPDATE_TOKEN`).
- `POST /api/app/promote` — перевод версии из канала `beta` в релиз `stable`.
- `GET /api/app/status` — просмотр доступных сборок по каналам.
- `GET /api/app/changelog`, `POST /api/app/changelog` — просмотр и публикация истории изменений (`changelog.json`).

### 3.9. Телеметрия и Сбои
- `POST /api/app/report` — приём отчётов об аварийных завершениях (`crash logs`) от Android и Windows приложений.
- `GET /api/app/reports` — закрытый просмотр накопленных журналов ошибок.

---

## 4. Зеркалирование видео: Node.js + nginx

Поскольку прямое проксирование сотен мегабайт видеопотока через процесс Node.js приведёт к деградации производительности Event Loop и утечкам памяти, используется гибридная архитектура:

```
[Клиент (VLC/mpv/BurstProxy)]
           │ HTTP Range Request: /api/file/proxy/...
           ▼
        [nginx] (внешний порт 443 HTTPS, без http2)
           │ proxy_pass
           ▼
     [Node.js (Express)]
           │ 1. Проверка HMAC подписи
           │ 2. Резолв ссылки через AllDebrid API
           │ 3. Ответ: X-Accel-Redirect: /_alld/<https>/<хост>/<путь>
           ▼
        [nginx]
           │ Внутренний location /_alld/ (от корня сервера, даже если сайт под путём)
           │ proxy_pass к файл-хосту AllDebrid (HTTP/1.1)
           ▼
[AllDebrid CDN сервер]
```

### Важные нюансы конфигурации nginx:
- **Отключение HTTP/2 для видео:** в конфигурации виртуального хоста видеопотоков протокол HTTP/2 отключается (используется чистый HTTP/1.1), так как мультиплексирование HTTP/2 плохо сочетается с агрессивными разрывами TCP-соединений при частых перемотках плееров и сосуществованием с Xray VPN на том же порту.
- **Обработка 403 / 410 от CDN:** если прямая ссылка AllDebrid протухла во время просмотра, nginx перехватывает ошибку (`proxy_intercept_errors on`) и перенаправляет запрос обратно в Node.js для прозрачного обновления ссылки.
- В блоке `/_alld/` стоит `proxy_hide_header Content-Disposition`: иначе рядом с нашим `inline; filename=…` приходит `attachment` от файл-хоста, и Firefox при открытии ссылки зеркала в браузере даёт `NS_ERROR_CORRUPTED_CONTENT` (плееры это не замечали).
- Подробные директивы nginx описаны в [`website/NGINX-MIRROR.md`](../website/NGINX-MIRROR.md).

---

## 5. Поиск по трекерам и обход блокировок

Подсистема поиска (`search.js` + `search-ru.js`) поддерживает два уровня провайдеров:
1. **Прямые парсеры трекеров:**
   - **Rutor:** парсинг HTML-выдачи зеркал (`RUTOR_URL`), извлечение magnet без авторизации.
   - **Rutracker.org:** авторизация по логину/паролю или сессионной cookie (`bb_session`), обход Cloudflare через **FlareSolverr** (`FLARESOLVERR_URL`), скачивание `.torrent` через `dl.php`.
   - **Kinozal.tv:** парсинг поисковой таблицы, извлечение info-hash со страницы деталей.
   - **NNM-Club:** поиск по `tracker.php` в гостевом режиме или по cookie.
2. **Агрегаторы индексаторов (Prowlarr / Jackett):**
   - Интеграция через стандартный Torznab API (`PROWLARR_URL` + `PROWLARR_API_KEY`).
   - Автоматическое обновление определений парсеров силами самого Prowlarr.
3. **Классификация раздач (`classify.js`):**
   - Автоматическое определение типа контента по регулярным выражениям: фильм (BDRip, WEB-DL, 1080p, 4K), сериал (Season, Серии, S01E01), либо не-видео (игры, софт, музыка).
   - Покрыто модульными тестами в `test/classify.test.js`.

---

## 6. Хранение данных на сервере

Сервер не требует внешней базы данных (PostgreSQL/MongoDB) и использует плоские JSON-файлы с атомарной записью в каталоге `DATA_DIR` (по умолчанию — сама папка `website/`):
- `sessions.json` — активные пользовательские сессии (30 дней, продлеваются при заходе).
- `users.json` — пользователи Discord: ID, ник, имя, ссылка на аватар, роль, даты. Токенов Discord нет.
- `devices.json` — привязанные устройства: **хеш** токена → пользователь, имя устройства, даты.
- `owners.json` — привязка добавленных раздач к уникальным идентификаторам устройств (`sdev` cookie).
- `library-files-cache.json` — деревья файлов готовых раздач (меньше запросов к AllDebrid).
- `shelf.json` («Мои фильмы»), `favorites.json`, `sync.json` (прогресс по аккаунту), `ai-titles.json`, `markers-cache.json`,
  `audio-tracks.json` (внешние озвучки), `media-metadata-cache.json`, `usage.json`.
- `poster-cache/` — локальные изображения постеров фильмов (и широкие кадры `w1280_…`, логотипы).
- `media-tags.json` — метки Dolby Vision / HDR / DTS по ffprobe (`services/mediatags.js`), до удаления раздачи.
- `updates/` (`UPDATES_DIR`) — сборки (`suslik-media-*.apk`, `Suslik Media Setup-*.exe`), подкаталог `updates/beta/`, changelog и отчёты.

При переезде на другой сервер переносится вся папка данных и `.env` (`docs/MIGRATION.md` §5).

---

## 7. Переменные окружения (`.env`)

Ключевые переменные конфигурации (см. `.env.example`):

| Переменная | Назначение |
|---|---|
| `SITE_PASSWORD` | Мастер-пароль для входа на сайт и в приложения |
| `SESSION_SECRET` | 32-байтный hex-секрет для подписи cookie и ссылок зеркала |
| `ALLDEBRID_API_KEY` | API-ключ аккаунта AllDebrid |
| `UPDATE_TOKEN` | Секретный токен для публикации сборок из GitHub Actions |
| `BETA_CODE` | Секретный код для доступа клиентов к бета-каналу обновлений |
| `TMDB_API_KEY` | (Опционально) API-ключ The Movie Database для постеров |
| `FLARESOLVERR_URL` | URL локального FlareSolverr для обхода Cloudflare трекеров |
| `PROWLARR_URL` / `KEY` | Интеграция с локальным сервером Prowlarr |
| `COOKIE_SECURE` | Устанавливать в `true` при работе за HTTPS-прокси |
| `PASSWORD_AUTH_ENABLED` | `false` — вход только через Discord: новые входы по паролю закрыты, вошедшие по паролю (сессии и привязанные из них устройства) выкидываются при следующем запросе |
| `SITE_PREFIX` | Путь страницы сайта относительно базы, обычно `/media` (ссылки после входа и для устройств). Путь самого сервера сюда не пишут — его сообщает nginx (`X-Forwarded-Prefix`) |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | Приложение Discord (OAuth2); без них вход через Discord выключен |
| `DISCORD_BOT_TOKEN` / `DISCORD_GUILD_ID` | Бот и сервер Discord: проверка участника и ролей. **Без них и без белого списка входит только `DISCORD_OWNER_ID`** |
| `DISCORD_ROLE_ALLOW` / `DISCORD_ROLE_ADMIN` | ID ролей (через запятую): кого пускать / кто админ |
| `DISCORD_ALLOWED_USERS` / `DISCORD_OWNER_ID` | Белый список ID; владелец — всегда админ, бот для него не нужен |
| `DISCORD_REDIRECT_URI` | Жёсткий адрес возврата. Лучше не задавать: тогда он собирается по запросу (`<домен><путь>/api/auth/discord/callback`), и вход работает на старом и новом адресе сразу |
| `TRUST_PROXY` | `1` / `true` за nginx: протокол, адрес клиента и `X-Forwarded-Prefix` берутся из заголовков прокси |
| `MIRROR_ACCEL`, `MIRROR_TTL_HOURS` | Видео через nginx (`NGINX-MIRROR.md`); срок подписи зеркала (12 ч) |
| `GEMINI_API_KEY`, `AI_TITLE_*` | «Определить через ИИ» (без ключа кнопки нет) |
| `AI_DISCOVERY_MODEL`, `AI_DISCOVERY_COOLDOWN_SEC`, `AI_DISCOVERY_DAILY_MAX` | «Подбор по настроению» (`POST /api/search/ai-discovery`; тот же `GEMINI_API_KEY`, постеры — `TMDB_API_KEY`; `docs/AI-DISCOVERY.md`) |
| `THEINTRODB_API_KEY` | Необязательный ключ TheIntroDB для заставок |
| `TV_STREAM`, `TV_STREAM_MAX`, `TV_STREAM_FORMAT`, `FFMPEG_PATH`, `FFPROBE_PATH` | Поток для ТВ и ffprobe |
| `AUTO_CLEAN`, `LIBRARY_IDLE_DAYS`, `SYNC_IDLE_DAYS` | Автоочистка раздач и записей прогресса |
| Трекеры | `RUTOR_URL`, `RUTRACKER_*`, `KINOZAL_*`, `NNMCLUB_*`, `JACKETT_*`, `TORAPI_URL` и др. — см. `.env.example`, `TORAPI.md` |

---

## 8. Проверка и разработка

```powershell
# Установка зависимостей
npm install

# Проверка синтаксиса JS и HTML встроенных скриптов
npm run check

# Все модульные тесты (node --test)
npm test

# Локальный запуск сервера
npm start
```

> [!WARNING]
> Пуш в GitHub **не обновляет сервер автоматически**. Workflow `website.yml` выполняет только синтаксическую проверку (`npm run check` и `npm test`). Выкладка на сервер — вручную, по SSH-ключу: workflow **Website deploy** или `scripts/deploy-website.sh` (настройка и откат — [DEPLOY.md](DEPLOY.md)).

---

## 9. Интерфейс сайта: боковая панель и баннер (24.10)

Файлы: `public/index.html`, `public/redesign.css`, `public/home.js` (подключается после `redesign.js`; оборачивает `renderLibrary` и `setTab`, при отсутствии этих функций ничего не делает).

- **Боковая панель** (шире 900 px): «Главная», «Поиск раздач», «Magnet / торрент»; «КОЛЛЕКЦИЯ» — Фильмы, Сериалы, Аниме, Мультфильмы, Другое со счётчиками (`getItemCategory`); «СЕРВИС» — «Приложения». Выбор категории — `libraryCategory`, повторный клик по «Главной» на странице библиотеки сбрасывает её. Чипы категорий на широком экране скрыты, на телефоне остались вместе с нижней панелью.
- **Баннер «Продолжить просмотр»** (`#continueHero`): до 4 последних начатых фильмов, сменяются каждые 9 с (стоят под курсором). Прогресс — из `/api/sync` (только вход через Discord; приложения и ТВ кладут туда, где остановились). Кадр, логотип, описание, год и рейтинг — из `/api/poster`. «Продолжить» открывает окно выбора плеера на нужной серии с плейлистом. Скрыт при поиске и в категории не «Все»; на телефоне — одной колонкой без постеров.
- **Метки на постерах** (`getItemTags`, `serverTagMap`): ответ `/api/tags`, пока его нет — по названию раздачи.
- **Страницы библиотеки** (`libraryPageSize`, `renderLibraryPager` в `public/index.html`): страница — 3 ряда постеров (на телефоне — Android, iOS, ширина ≤ 600 px — 5 рядов), колонок столько, сколько ставит сетка; переключатель под сеткой, фильтры возвращают на первую страницу.

## 10. Слияние версий и поиск как на ПК (26.10, PR #39 влит в `main`; `website/public/` на сервер не выложен)
- `index.html`: `groupLibraryVersions` (плитка на версии/сезоны, постер из `posterDb`, `fillPosterPaths` докачивает пути в фоне),
  `openVersionPicker`, `numberedEpisodesOf` (серии «Название - 01» — сериал, не кинофраншиза).
- Поиск раздач на `searchcore.js` (копия `tizen/js/searchcore.js`, правим обе): понятное название, метки качества/озвучки,
  пресеты, качество, сортировка («Обычная», «Сначала лёгкие», «По сидам»), «Только с сидами», «Только RU-трекеры».
- Телефон (до 700 px): выдача и фильтры в одну колонку, кнопки на всю ширину.

## 11. «Определить через ИИ» (27.10, PR #45; на сервер не выложен)
- `src/services/aititle.js` (Gemini, проверка ответа, хранилище `ai-titles.json`, кулдаун и дневной лимит) и `src/routes/aititle.js`:
  `POST /api/library/ai-title`, `POST /api/library/:id/ai-title`, `…/:id/ai-title/decision`, пакетный `POST /api/library/ai-title/decision`,
  `GET /api/ai-title/stats` (админ). В `/api/library` у раздачи `aiTitle` и `canAiTitle`, сверху `aiTitleReadyAt`.
- `.env`: `GEMINI_API_KEY` (без него кнопки нет), `AI_TITLE_MODEL`, `AI_TITLE_COOLDOWN_MIN` (15), `AI_TITLE_DAILY_MAX` (200).
- `public/index.html`: блок ИИ в карточке раздачи, «Принять / Отклонить / Принять все», принятое название — в плитке, поиске и слиянии версий.
- Подробно: `docs/AI-TITLE.md`.

## 12. Сервер под путём и переезд (30.10, на сервер не выложено)
- `src/utils/helpers.js`: `basePath(req)` — путь из `X-Forwarded-Prefix` (только при `TRUST_PROXY` и только вида `/слово[/слово]`),
  `publicBase(req)` = `https://<host><путь>`; ими собираются адреса в `routes/mirror.js`, `custom-audio.js`, `tvstream.js`, `auth.js`.
- Сайт (`public/index.html`, `home.js`): `API_ROOT` — путь страницы без последнего `media/`, `apiUrl()` дописывает его к `/api/…`.
- nginx старого адреса без пути: `proxy_set_header X-Forwarded-Prefix "";`. Новый адрес, пример конфигурации и план — `docs/MIGRATION.md`.

## 13. Встроенный браузерный плеер (Artplayer)
- Кнопка «Смотреть в браузере» в шторке фильма открывает `#webPlayerModal`. Сначала плеер спрашивает `/api/file/media-info` (ffprobe, длина, дорожки, внешние озвучки), потом выбирает источник:
  - **как есть по зеркалу** — MP4/WebM (в Chromium и MKV), если звук по умолчанию браузер играет сам (AAC, MP3, Opus, Vorbis, FLAC). Перемотка — Range-запросами;
  - **поток сервера** `/api/file/tv/<имя>.mp4?…&ac=aac` — всё остальное (AC3/DTS/TrueHD, MPEG-TS, другая дорожка, внешняя озвучка): видео копируется, звук в AAC, fMP4. Поток идёт только с места `&t=` и без длины, поэтому позиция = начало потока + время в нём, длина — из media-info, перемотка (своя шкала) — новый поток с нового места. `&s=` — метка плеера: новый поток гасит прошлый ffmpeg (их не больше `TV_STREAM_MAX`).
  - Зеркало не открылось в браузере — один раз переключаемся на поток сервера.
- Прогресс — `/api/sync` каждые 10 с, на паузе и при закрытии; открывается с сохранённого места.
- Субтитры — только внешние .srt/.vtt/.ass из раздачи (не UTF-8 читаются как cp1251; в потоке время сдвигается на его начало). Встроенные в MKV не извлекаются: ffmpeg прочёл бы весь фильм и забрал канал у видео.
- Safari потоки без Range не играет — там остаётся внешний плеер. HEVC браузер показывает только с аппаратным декодером.
- **Библиотека плеера**: `website/public/vendor/artplayer.js` (5.4.0, без CDN: jsdelivr из РФ бывает недоступен).

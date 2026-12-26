(function () {
  "use strict";

  const strings = {
    entry: "Итоги года",
    compact: "Итоги",
    settings: "Настройки",
    privacy: "Статистика итогов года",
    collect: "Собирать статистику просмотров для итогов года",
    delete: "Удалить собранную историю",
    confirmDelete: "Удалить историю просмотров для итогов за все годы?",
    confirm: "Удалить",
    cancel: "Отмена",
    saved: "Настройка сохранена",
    deleted: "История для итогов удалена",
    loading: "Загружаем итоги…",
    empty: "В этом году ты пока мало смотрел — загляни позже",
    unavailable: "Сбор статистики сейчас отключён.",
    loadError: "Не удалось загрузить итоги. Попробуй ещё раз.",
    saveError: "Не удалось сохранить настройку. Попробуй ещё раз.",
    deleteError: "Не удалось удалить историю. Попробуй ещё раз.",
    retry: "Повторить",
    close: "Закрыть",
    previous: "Предыдущий слайд",
    next: "Следующий слайд",
    pause: "Пауза",
    resume: "Продолжить",
    year: "Выбрать год",
    totals: "Главные цифры",
    watched: "За просмотром",
    days: "сут.",
    hour: "ч",
    movies: "Фильмы",
    episodes: "Серии",
    streak: "Дней подряд",
    streakBadge: "Стрик!",
    peak: "Пик",
    months: "Просмотр по месяцам",
    platforms: "Устройства",
    taste: "Вкус и ритм",
    genres: "Любимые жанры",
    noGenres: "Жанры ещё определяются",
    rhythm: "Просмотр по часам",
    quality: "Качество",
    audio: "Озвучки",
    subtitles: "С субтитрами",
    togetherTitle: "Киновечера «Вместе»",
    together: "Вместе",
    peers: "Напарники",
    privatePeer: "Скрытый зритель",
    roulette: "Удача в рулетке",
    polls: "Попаданий в опросах",
    rooms: "Создатель комнат",
    solo: "Соло-кинозал",
    soloText: "В этом году ты смотрел наедине с большим экраном",
    archetype: "Твой киноархетип",
    top: "Тайтлы года",
    favorite: "В избранном",
    rewatch: "Пересмотры",
    download: "Скачать PNG",
    share: "Поделиться в Discord",
    shareVoice: "В чат голосового канала",
    shareChannel: "В канал итогов",
    shareLink: "Отправить карточку в чат / ЛС",
    shareLinkError: "Не удалось отправить карточку через Discord. Можно скачать PNG и прикрепить его в чате.",
    outsideSeason: "Итоги года сейчас недоступны.",
    drawing: "Рисуем карточку…",
    sending: "Отправляем…",
    downloaded: "Карточка готова к скачиванию",
    sent: "Карточка опубликована в Discord",
    pngError: "Не удалось нарисовать карточку. Попробуй ещё раз.",
    shareError: "Не удалось отправить карточку. Попробуй ещё раз.",
    shareLimit: "Итогами можно делиться раз в 5 минут и до 5 раз в сутки.",
    discordError: "Discord не принял карточку. Попробуй позже.",
    shareUnavailable: "Публикация в Discord сейчас недоступна.",
    voiceUnavailable: "Чат голосового канала недоступен. Проверь, что ты в голосовом канале.",
    deviceDesktop: "ПК",
    deviceAndroid: "Android",
    deviceAndroidTv: "Android TV",
    deviceTizen: "Samsung TV",
    deviceWeb: "Браузер",
    deviceDiscord: "Discord",
    qualityHdr: "4K HDR",
    quality4k: "4K",
    quality1080: "1080p",
    quality720: "720p/SD",
    audioOrig: "Оригинал",
    audioDub: "Дубляж",
    audioVoiceover: "Закадровая",
    audioCustom: "Своя озвучка",
    audioOther: "Другая"
  };
  const slideTitles = ["totals", "taste", "togetherTitle", "archetype"];
  const devices = { "desktop-qt": "deviceDesktop", android: "deviceAndroid", "android-tv": "deviceAndroidTv", tizen: "deviceTizen", web: "deviceWeb", discord: "deviceDiscord" };
  const quality = { "4k-hdr": "qualityHdr", "4k": "quality4k", "1080p": "quality1080", "720p-sd": "quality720" };
  const audio = { orig: "audioOrig", dub: "audioDub", voiceover: "audioVoiceover", custom: "audioCustom", other: "audioOther" };
  const defaultText = key => strings[key];
  const number = new Intl.NumberFormat("ru");
  const decimal = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });
  const smallDecimal = new Intl.NumberFormat("ru", { maximumFractionDigits: 2 });
  const percentage = new Intl.NumberFormat("ru", { style: "percent" });
  const monthFormat = new Intl.DateTimeFormat("ru", { month: "short", timeZone: "UTC" });
  const months = Array.from({ length: 12 }, (_, i) => monthFormat.format(new Date(Date.UTC(2020, i, 1))).replace(/\.$/, ""));
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  const slideMs = 9000;
  const pngLimit = 2 * 1024 * 1024;
  const webUrl = path => path;

  function headers(client) {
    return { "X-Suslik-Client": client, ...(timeZone && { "X-Suslik-Tz": timeZone }) };
  }

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function button(text, click, className = "") {
    const el = node("button", `recap-button ${className}`, text);
    el.type = "button";
    el.addEventListener("click", click);
    return el;
  }

  function hours(value) {
    return value < 10 ? decimal.format(value) : number.format(Math.round(value));
  }

  function initials(name) {
    return Array.from(String(name || "S").trim() || "S")[0].toLocaleUpperCase("ru");
  }

  function posterPath(value) {
    const file = String(value || "").replace(/^\//, "");
    return /^[\w-]+\.(?:jpe?g|png|webp)$/i.test(file) ? "/api/poster/img/w342/" + file : "";
  }

  function avatarUrl(value) {
    try {
      const url = new URL(value);
      if (url.origin === "https://cdn.discordapp.com") return url.href;
    } catch { /* Аватар может отсутствовать. */ }
    return "";
  }

  function loadImage(src, anonymous = false) {
    if (!src) return Promise.resolve(null);
    return new Promise(resolve => {
      const image = new Image();
      const timer = setTimeout(() => finish(null), 3000);
      function finish(result) {
        clearTimeout(timer);
        image.onload = image.onerror = null;
        if (!result) image.removeAttribute("src");
        resolve(result);
      }
      if (anonymous) image.crossOrigin = "anonymous";
      image.onload = () => finish(image);
      image.onerror = () => finish(null);
      image.src = src;
    });
  }

  async function loadPoster(path, request = fetch, signal) {
    const src = posterPath(path);
    if (!src) return null;
    let url;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) return null;
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 3500);
    try {
      // В Activity зеркало требует Bearer. Blob URL оставляет картинку доступной Canvas 2D.
      const response = await request(src, { signal: controller.signal, redirect: "error", mode: "same-origin" });
      if (!response.ok || !/^image\/(?:jpeg|png|webp)(?:;|$)/i.test(response.headers.get("Content-Type") || "")) return null;
      url = URL.createObjectURL(await response.blob());
      return await loadImage(url);
    } catch {
      return null;
    } finally {
      if (url) URL.revokeObjectURL(url);
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  function metric(value, label) {
    const el = node("div", "recap-metric");
    el.append(node("strong", "", value), node("span", "", label));
    return el;
  }

  function group(title, content) {
    const el = node("section", "recap-group");
    el.append(node("h3", "", title), content);
    return el;
  }

  function metrics(...items) {
    const el = node("div", "recap-metrics");
    el.append(...items);
    return el;
  }

  function shares(values, labels, t) {
    const list = node("ul", "recap-shares");
    for (const { key, share } of values) {
      const item = node("li");
      const meter = node("meter");
      meter.value = share;
      meter.setAttribute("aria-label", percentage.format(share));
      item.append(node("span", "", labels && Object.hasOwn(labels, key) ? t(labels[key]) : key),
        node("b", "", percentage.format(share)), meter);
      list.append(item);
    }
    return list;
  }

  function chart(values, labels, t, activity) {
    const peak = Math.max(0, ...values);
    const plot = node("div", "recap-chart");
    const bars = node("ul", "recap-bars");
    const monthly = values.length === 12;
    if (activity && monthly && peak > 0) {
      const index = values.indexOf(peak);
      const month = new Date(Date.UTC(2020, index, 1)).toLocaleString("ru", { month: "long", timeZone: "UTC" });
      const badge = node("span", "recap-badge", `${t("peak")} · ${month}`);
      badge.style.left = `clamp(48px, ${(index + .5) / 12 * 100}%, 100% - 48px)`;
      plot.append(badge);
    }
    for (const [i, value] of values.entries()) {
      const hot = activity && !monthly ? value >= peak * .65 : value === peak;
      const bar = node("li", value && hot ? "recap-peak" : "");
      bar.title = `${labels[i]} · ${smallDecimal.format(value / 3600)} ${t("hour")}`;
      bar.setAttribute("aria-label", bar.title);
      const fill = node("span");
      fill.setAttribute("aria-hidden", "true");
      fill.style.height = `${peak ? value / peak * (activity && monthly ? 88 : 100) : 0}%`;
      bar.append(fill);
      bars.append(bar);
    }
    const axis = node("div", "recap-axis");
    axis.setAttribute("aria-hidden", "true");
    const ticks = monthly ? labels : activity
      ? labels.map((label, i) => i % 3 ? "" : label.slice(0, 2))
      : ["00", "06", "12", "18", "23"];
    axis.append(...ticks.map(label => node("span", "", label)));
    plot.append(bars, axis);
    return plot;
  }

  function renderTotals(body, data, t, activity) {
    const hero = node("div", "recap-hero");
    hero.append(node("span", "recap-kicker", t("watched")),
      node("strong", "recap-big", `${hours(data.totalHours)} ${t("hour")}`),
      node("span", "recap-muted", `≈ ${smallDecimal.format(data.totalDays)} ${t("days")}`));
    const cards = metrics(metric(number.format(data.movies), t("movies")),
      metric(number.format(data.episodes), t("episodes")), metric(number.format(data.streak), t("streak")));
    if (activity) cards.prepend(hero);
    else body.append(hero);
    body.append(cards, group(t("months"), chart(data.months, months, t, activity)));
    if (data.devices?.length) body.append(group(t("platforms"), shares(data.devices, devices, t)));
  }

  function renderTaste(body, data, t, activity) {
    const rhythm = group(t("rhythm"), chart(data.hours, data.hours.map((_, i) => `${String(i).padStart(2, "0")}:00`), t, activity));
    if (data.dayBadge) rhythm.prepend(node("span", "recap-badge", data.dayBadge));
    const genres = group(t("genres"), data.genres.length ? shares(data.genres, null, t)
      : node("p", "recap-muted", t("noGenres")));
    body.append(rhythm);
    if (activity) {
      const left = node("div");
      const right = node("div");
      left.append(genres);
      if (data.quality.length) left.append(group(t("quality"), shares(data.quality, quality, t)));
      if (data.audio.length) right.append(group(t("audio"), shares(data.audio, audio, t)));
      right.append(group(t("subtitles"), shares([{ key: "", share: data.subtitleShare }], null, t)));
      body.append(left, right);
      return;
    }
    body.append(genres);
    const preferences = node("div", "recap-preferences");
    if (data.quality.length) preferences.append(group(t("quality"), shares(data.quality, quality, t)));
    if (data.audio.length) preferences.append(group(t("audio"), shares(data.audio, audio, t)));
    body.append(preferences, metric(percentage.format(data.subtitleShare), t("subtitles")));
  }

  function renderTogether(body, data, t, activity) {
    const { togetherSec, rouletteHits, pollMatches, hostedRooms } = data;
    if (!(togetherSec || rouletteHits || pollMatches || hostedRooms)) {
      const solo = node("div", "recap-hero recap-solo");
      solo.append(node("h3", "", t("solo")), node("p", "recap-muted", t("soloText")));
      body.append(solo);
      return;
    }
    const hero = node("div", "recap-hero");
    hero.append(node("span", "recap-kicker", t("together")),
      node("strong", "recap-big", `${hours(data.displayTogetherHours)} ${t("hour")}`));
    if (activity) {
      body.append(metrics(hero, metric(number.format(hostedRooms), t("rooms")),
        metric(number.format(rouletteHits), t("roulette")), metric(number.format(pollMatches), t("polls"))));
    } else body.append(hero);
    if (data.peers.length) {
      const peers = node("ul", "recap-peers");
      for (const peer of data.peers) {
        const name = peer.uid == null ? t("privatePeer") : peer.name;
        const item = node("li");
        const avatar = node("span", "recap-avatar", peer.uid == null ? "◉" : initials(name));
        avatar.setAttribute("aria-hidden", "true");
        const src = peer.uid == null ? "" : avatarUrl(peer.avatar);
        if (src) {
          loadImage(src).then(img => { if (img && avatar.isConnected) avatar.replaceChildren(img); });
        }
        item.append(avatar, node("b", "", name), node("span", "recap-muted", `${hours(peer.watchedSec / 3600)} ${t("hour")}`));
        peers.append(item);
      }
      body.append(group(t("peers"), peers));
    }
    if (!activity) body.append(metrics(metric(number.format(rouletteHits), t("roulette")),
      metric(number.format(pollMatches), t("polls")), metric(number.format(hostedRooms), t("rooms"))));
  }

  function renderFinal(body, data, t, request, signal, activity) {
    const hero = node("div", "recap-hero");
    hero.append(node("h3", "recap-archetype", data.archetype.title), node("p", "recap-muted", data.archetype.caption));
    body.append(hero);
    if (!data.topTitles.length) return;
    const titles = node("ol", "recap-titles");
    for (const [i, title] of data.topTitles.entries()) {
      const item = node("li");
      const art = node("div", "recap-poster", activity ? "" : String(i + 1));
      if (activity) art.append(node("b", "", String(i + 1)));
      art.setAttribute("aria-hidden", "true");
      loadPoster(title.posterPath, request, signal).then(img => {
        if (!img || !art.isConnected) return;
        if (activity) art.append(img);
        else art.replaceChildren(img);
      });
      const details = node("div", "recap-title-meta", activity && title.year ? String(title.year) : `${hours(title.watchedSec / 3600)} ${t("hour")}`);
      if (title.rewatchCount) {
        const badge = node("span", "recap-badge", `×${title.rewatchCount}`);
        badge.title = t("rewatch");
        details.append(badge);
      }
      if (title.isFavoriteYear) {
        const badge = node("span", "recap-badge", "★");
        badge.title = t("favorite");
        details.append(badge);
      }
      item.append(art, node("strong", "", title.title), details);
      titles.append(item);
    }
    body.append(group(t("top"), titles));
  }

  function rounded(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function cover(ctx, img, x, y, w, h) {
    const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    const scale = Math.max(w / iw, h / ih);
    const dw = iw * scale, dh = ih * scale;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }

  function line(ctx, value, x, y, size, width, color = "#f4f6fb", weight = 700) {
    ctx.fillStyle = color;
    ctx.font = `${weight} ${size}px system-ui, sans-serif`;
    const chars = Array.from(String(value));
    while (chars.length > 1 && ctx.measureText(chars.join("")).width > width) {
      chars.splice(chars.at(-1) === "…" ? -2 : -1, 1);
      if (chars.at(-1) !== "…") chars.push("…");
    }
    ctx.fillText(chars.join(""), x, y, width);
  }

  function cardArt(canvas, data, name, avatar, posters, t, client) {
    const activity = client === "discord";
    const background = activity ? "#0d0e14" : "#060911";
    const panel = activity ? "#181922" : "#182032";
    const accent = activity ? "#b69cff" : "#ffb02e";
    const muted = activity ? "#aaaabc" : "#b8c5dc";
    const posterTint = activity ? "#33294c" : "#2c4070";
    const topLight = activity ? "#b69cff37" : "#a864223f";
    const sideLight = activity ? "#6e4aa64a" : "#2563eb42";
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("Canvas 2D");
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const [x, y, radius, color] of [[890, 180, 680, topLight], [80, 1460, 1050, sideLight]]) {
      const light = ctx.createRadialGradient(x, y, 0, x, y, radius);
      light.addColorStop(0, color);
      light.addColorStop(1, background + "00");
      ctx.fillStyle = light;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.fillStyle = panel;
    rounded(ctx, 64, 64, 952, 1792, 44);
    ctx.globalAlpha = 0.62;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "#ffffff29";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.save();
    rounded(ctx, 112, 116, 100, 100, 50);
    ctx.clip();
    ctx.fillStyle = accent;
    ctx.fillRect(112, 116, 100, 100);
    if (avatar) cover(ctx, avatar, 112, 116, 100, 100);
    else {
      ctx.textAlign = "center";
      line(ctx, initials(name), 162, 183, 44, 80, background);
    }
    ctx.restore();
    line(ctx, name, 240, 178, 42, 500);
    ctx.textAlign = "right";
    line(ctx, data.year, 968, 178, 48, 180, accent);
    ctx.textAlign = "left";
    ctx.fillStyle = "#ffffff29";
    ctx.fillRect(112, 255, 856, 2);
    line(ctx, t("entry"), 112, 339, 33, 856, accent);
    line(ctx, data.archetype.title, 112, 446, 78, 856);
    line(ctx, t("archetype"), 112, 497, 29, 856, muted, 500);
    const figures = [[hours(data.totalHours) + " " + t("hour"), t("watched")], [number.format(data.movies), t("movies")],
      [number.format(data.episodes), t("episodes")], [hours(data.displayTogetherHours) + " " + t("hour"), t("together")]];
    for (const [i, [value, label]] of figures.entries()) {
      const x = 112 + i % 2 * 440, y = 565 + Math.floor(i / 2) * 146;
      ctx.fillStyle = background + "9c";
      rounded(ctx, x, y, 416, 122, 24);
      ctx.fill();
      line(ctx, value, x + 24, y + 56, 48, 368);
      line(ctx, label, x + 24, y + 96, 27, 368, muted, 500);
    }
    if (data.genres.length) {
      line(ctx, t("genres"), 112, 922, 27, 856, muted, 500);
      line(ctx, data.genres[0].key, 112, 983, 52, 856, accent);
    }
    if (data.topTitles.length) line(ctx, t("top"), 112, 1104, 38, 856);
    for (const [i, title] of data.topTitles.entries()) {
      const x = 112 + i * 292;
      ctx.save();
      rounded(ctx, x, 1146, 272, 408, 22);
      ctx.clip();
      const grad = ctx.createLinearGradient(x, 1146, x + 272, 1554);
      grad.addColorStop(0, posterTint);
      grad.addColorStop(1, panel);
      ctx.fillStyle = grad;
      ctx.fillRect(x, 1146, 272, 408);
      if (posters[i]) {
        ctx.imageSmoothingEnabled = posters[i].tagName !== "CANVAS";
        cover(ctx, posters[i], x, 1146, 272, 408);
      }
      ctx.fillStyle = background + "d9";
      rounded(ctx, x + 14, 1160, 58, 46, 14);
      ctx.fill();
      line(ctx, i + 1, x + 32, 1194, 28, 35, accent);
      ctx.restore();
      line(ctx, title.title, x, 1612, 28, 272);
      line(ctx, `${hours(title.watchedSec / 3600)} ${t("hour")}`, x, 1656, 25, 272, muted);
    }
    ctx.fillStyle = accent;
    ctx.fillRect(112, 1745, 48, 6);
    line(ctx, "Suslik Media", 112, 1803, 35, 856);
  }

  async function renderRecapPng(data, user, { request = fetch, t = defaultText, client = "web" } = {}) {
    const [avatar, ...posters] = await Promise.all([
      loadImage(avatarUrl(user?.avatar), true),
      ...data.topTitles.map(title => loadPoster(title.posterPath, request))
    ]);
    const canvas = node("canvas");
    const name = user?.name || user?.username || "Suslik Media";
    async function encode(safeAvatar, safePosters) {
      canvas.width = 1080;
      canvas.height = 1920;
      cardArt(canvas, data, name, safeAvatar, safePosters, t, client);
      return new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    }
    let blob;
    try {
      blob = await encode(avatar, posters);
    } catch (err) {
      if (err.name !== "SecurityError") throw err;
      blob = await encode(null, posters);
    }
    if (blob?.size > pngLimit) {
      // Сохраняем размер карточки, снижая детализацию только у постеров.
      const smaller = posters.map(poster => {
        if (!poster) return null;
        const art = node("canvas");
        art.width = 68;
        art.height = 102;
        cover(art.getContext("2d"), poster, 0, 0, art.width, art.height);
        return art;
      });
      blob = await encode(null, smaller);
    }
    if (!blob || blob.size > pngLimit) throw new Error("PNG");
    return blob;
  }

  function download(blob, year) {
    const url = URL.createObjectURL(blob);
    const link = node("a");
    link.href = url;
    link.download = `suslik-recap-${year}.png`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function create({ client, url = webUrl, transport = fetch, translate, icon, shareLink }) {
    const t = key => translate?.(key, strings[key]) || strings[key];
    const activity = client === "discord";
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const entries = [];
    const labelBindings = [];
    let session = {};
    let yearsRequest;
    let years = [];
    let current = null;
    let previousFocus;
    let privacyBusy = false;
    let frame = 0;
    let lastTick;
    let pointer = null;
    let noticeTimer;

    function localize(element, key, attribute) {
      const update = () => {
        if (attribute) element.setAttribute(attribute, t(key));
        else element.textContent = t(key);
      };
      labelBindings.push(update);
      update();
      return element;
    }

    function refreshLabels() {
      for (const update of labelBindings) update();
      updateHeading();
      updatePause();
    }

    const request = (path, opts = {}) => transport(url(path), {
      ...opts, headers: { ...headers(client), ...opts.headers }
    });

    async function recapApi(path, params, opts) {
      const query = new URLSearchParams(params);
      if (timeZone) query.set("fallbackTz", timeZone);
      const suffix = query.toString();
      const response = await request("/api/recap" + path + (suffix ? "?" + suffix : ""), opts);
      if (!response.ok) throw Object.assign(new Error("Recap"), { status: response.status });
      if (response.status !== 204) return response.json();
    }

    function account() {
      return /^u_\d{1,25}$/.test(session.user?.id);
    }

    function available() {
      return account() && session.recap_enabled !== false && session.recap_window_open !== false;
    }

    function updateEntries() {
      for (const { entry, badge } of entries) {
        entry.hidden = !available();
        badge.textContent = years[0] ?? "";
        badge.hidden = activity || !years.length;
      }
    }

    function getYears() {
      if (yearsRequest) return yearsRequest;
      const pending = recapApi("/years").then(data => {
        if (yearsRequest === pending) {
          years = data.years;
          updateEntries();
          if (current?.year != null && dialog.open) yearPicker(current.year);
        }
        return data.years;
      }, error => {
        if (yearsRequest === pending) yearsRequest = null;
        throw error;
      });
      yearsRequest = pending;
      return pending;
    }

    const dialog = node("dialog", "recap-dialog");
    const panel = node("div", "recap-panel");
    const header = node("header", "recap-header");
    const progress = node("div", "recap-progress");
    const segments = slideTitles.map(() => {
      const track = node("span");
      const fill = node("i");
      track.append(fill);
      progress.append(track);
      return fill;
    });
    progress.setAttribute("aria-hidden", "true");
    const top = node("div", "recap-top");
    const heading = node("h2", "recap-heading", t("entry"));
    heading.id = "recap-heading";
    heading.tabIndex = -1;
    heading.setAttribute("aria-live", "polite");
    dialog.setAttribute("aria-labelledby", heading.id);
    const yearMenu = node("details", "recap-year");
    const summary = localize(node("summary", "recap-button"), "year", "aria-label");
    const options = node("div", "recap-year-options");
    yearMenu.append(summary, options);
    yearMenu.addEventListener("toggle", () => { lastTick = undefined; });
    const close = localize(button("×", () => dialog.close(), "recap-icon"), "close", "aria-label");
    const body = node("div", "recap-body");
    const exportBar = node("div", "recap-export");
    const footer = node("footer", "recap-navigation");
    const prev = localize(button("‹", () => move(-1), "recap-icon"), "previous", "aria-label");
    const next = localize(button("›", () => move(1), "recap-icon"), "next", "aria-label");
    const pause = button(t("pause"), togglePause);
    const alert = node("div", "recap-toast");
    alert.setAttribute("role", "status");
    alert.hidden = true;
    if (activity && icon) {
      close.replaceChildren(icon("close"));
      prev.replaceChildren(icon("back"));
      next.replaceChildren(icon("fwd"));
    }
    footer.append(prev, pause, next);
    const kicker = node("span", "recap-badge");
    if (activity) {
      const titles = node("div", "recap-headings");
      titles.append(localize(kicker, "entry"), heading);
      top.append(titles, yearMenu, close);
    } else top.append(heading, yearMenu, close);
    header.append(progress, top);
    panel.append(header, body, exportBar, footer, alert);
    dialog.append(panel);
    document.body.append(dialog);

    function notify(text, error = false, pending = false) {
      clearTimeout(noticeTimer);
      alert.hidden = !text;
      alert.classList.toggle("recap-error", error);
      alert.textContent = text;
      if (text && !pending) noticeTimer = setTimeout(() => { alert.hidden = true; }, error ? 7000 : 4200);
    }

    function togglePause() {
      if (!current?.data || reduced.matches) return;
      current.paused = !current.paused;
      lastTick = undefined;
      updatePause();
    }

    function updatePause() {
      const paused = Boolean(current?.paused);
      pause.textContent = t(paused ? "resume" : "pause");
      pause.setAttribute("aria-pressed", String(paused));
    }

    function updateHeading() {
      heading.textContent = current?.data
        ? activity ? t(slideTitles[current.index]) : `${current.data.year} · ${t(slideTitles[current.index])}`
        : t("entry");
    }

    function drawProgress() {
      if (!current?.data) return;
      for (const [i, fill] of segments.entries()) {
        const ratio = i < current.index ? 1 : i === current.index ? reduced.matches ? 1 : current.elapsed / slideMs : 0;
        fill.style.transform = `scaleX(${ratio})`;
      }
    }

    function tick(now) {
      if (!dialog.open) return;
      if (current?.data && !reduced.matches && !current.paused && !pointer && !yearMenu.open) {
        if (lastTick !== undefined) current.elapsed = Math.min(slideMs, current.elapsed + now - lastTick);
        drawProgress();
        if (current.elapsed >= slideMs && current.index < slideTitles.length - 1) move(1);
        lastTick = now;
      } else {
        lastTick = undefined;
      }
      frame = requestAnimationFrame(tick);
    }

    function yearPicker(year) {
      yearMenu.hidden = years.length < 2 && !(activity && year != null);
      summary.textContent = year == null ? "" : `${year} ▾`;
      options.replaceChildren(...years.map(choice => {
        const item = button(String(choice), () => {
          yearMenu.open = false;
          summary.focus();
          if (choice !== year || !current?.data) void showYear(choice);
        });
        if (choice === year) item.setAttribute("aria-current", "true");
        return item;
      }));
    }

    function message(key, retry) {
      progress.hidden = footer.hidden = exportBar.hidden = true;
      kicker.hidden = true;
      heading.textContent = t("entry");
      const status = node("p", "recap-empty", t(key));
      status.setAttribute("role", "status");
      body.replaceChildren(status);
      if (retry) body.append(button(t("retry"), retry));
    }

    function renderStory() {
      const view = current;
      const { data, index } = view;
      const focused = document.activeElement;
      const leavingExport = exportBar.contains(focused);
      view.slide?.abort();
      view.slide = new AbortController();
      progress.hidden = footer.hidden = false;
      exportBar.hidden = index !== 3;
      exportBar.replaceChildren();
      updateHeading();
      prev.disabled = index === 0;
      next.disabled = index === slideTitles.length - 1;
      pause.hidden = reduced.matches;
      updatePause();
      kicker.hidden = false;
      const content = node("article", "recap-slide");
      if (activity && index < 2) content.classList.add("recap-" + slideTitles[index]);
      if (index === 0) renderTotals(content, data, t, activity);
      if (index === 1) renderTaste(content, data, t, activity);
      if (index === 2) renderTogether(content, data, t, activity);
      if (index === 3) {
        renderFinal(content, data, t, request, view.slide.signal, activity);
        addExportButtons(view);
      }
      if (activity && icon) {
        const icons = index === 0 ? ["clock", "film", "tv", "fire"] : ["users", "chat", "dice", "vote"];
        content.querySelectorAll(".recap-metrics > div").forEach((card, i) => card.append(icon(icons[i])));
        if (index === 0 && data.streak > 0) {
          const streak = content.querySelector(".recap-metric:last-child");
          const badge = node("small", "recap-badge", t("streakBadge"));
          badge.prepend(streak.querySelector(".ico"));
          streak.append(badge);
        }
        content.querySelectorAll(".recap-totals .recap-shares li span").forEach((label, i) => {
          const key = data.devices[i].key;
          label.prepend(icon(key === "web" ? "globe" : key === "discord" ? "users" : "tv"));
        });
      }
      body.replaceChildren(content);
      body.scrollTop = 0;
      if (leavingExport || (focused === prev && prev.disabled) || (focused === next && next.disabled)) {
        heading.focus();
      }
      drawProgress();
    }

    function move(step) {
      if (!current?.data) return;
      const index = current.index + step;
      if (index < 0 || index >= slideTitles.length) return;
      current.index = index;
      current.elapsed = 0;
      lastTick = undefined;
      renderStory();
    }

    function resetView() {
      current?.controller.abort();
      current?.slide?.abort();
      current = null;
      pointer = null;
      lastTick = undefined;
    }

    async function showYear(year) {
      resetView();
      notify("");
      const view = { controller: new AbortController(), year, index: 0, elapsed: 0, paused: false };
      current = view;
      yearPicker(year);
      message(year == null ? "empty" : "loading");
      if (year == null) return;
      try {
        const result = await recapApi("", { year }, { signal: view.controller.signal });
        if (current !== view) return;
        if (result.eligible === false) message("empty");
        else {
          view.data = result;
          renderStory();
        }
      } catch (error) {
        if (current !== view) return;
        if (error.status === 404) message("empty");
        else if (error.status === 503) message("unavailable");
        else message("loadError", () => showYear(year));
      }
    }

    async function loadLatest() {
      resetView();
      const view = { controller: new AbortController() };
      current = view;
      yearMenu.open = false;
      yearMenu.hidden = true;
      message("loading");
      try {
        const list = await getYears();
        if (current === view && dialog.open) await showYear(list[0]);
      } catch (error) {
        if (current !== view) return;
        if (error.status === 503) message("unavailable");
        else message("loadError", loadLatest);
      }
    }

    function openStories(year) {
      if (!account() || dialog.open || (!available() && year == null)) return;
      previousFocus = document.activeElement;
      notify("");
      if (!available()) {
        yearMenu.hidden = true;
        message(session.recap_enabled === false ? "unavailable" : "outsideSeason");
      } else if (year == null) void loadLatest();
      else void showYear(year);
      dialog.showModal();
      heading.focus();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(tick);
    }

    function addEntry(entry, label = activity ? "compact" : "entry") {
      const badge = node("span", "recap-badge");
      entry.classList.add("recap-entry");
      entry.append(localize(node("span", "recap-entry-label"), label), badge);
      entry.setAttribute("aria-haspopup", "dialog");
      entry.addEventListener("click", () => openStories());
      entries.push({ entry, badge });
      updateEntries();
      return entry;
    }

    function addExportButtons(view) {
      const targets = session.recap_share_targets;
      if (shareLink) {
        exportBar.append(button(t("shareLink"), () => exportCard(view, "link"), "recap-primary"));
      }
      if (!activity || shareLink) {
        exportBar.append(button(t("download"), () => exportCard(view, "download"), shareLink ? "" : "recap-primary"));
      }
      if (!activity && (targets ? targets.channel : session.recap_share_enabled)) {
        exportBar.append(button(t("share"), () => exportCard(view, "channel")));
      }
      if (activity && targets?.voice) {
        exportBar.append(button(t("shareVoice"), () => exportCard(view, "voice"), shareLink ? "" : "recap-primary"));
      }
      if (activity && targets?.channel) {
        exportBar.append(button(t("shareChannel"), () => exportCard(view, "channel"),
          shareLink || targets.voice ? "" : "recap-primary"));
      }
      for (const item of exportBar.children) item.disabled = Boolean(view.exporting);
    }

    async function exportCard(view, mode) {
      if (view.exporting) return;
      view.exporting = true;
      for (const item of exportBar.children) item.disabled = true;
      let sending = false;
      try {
        if (mode === "link") {
          const result = await shareLink(view.data.year, view.data);
          if (result?.success && current === view && dialog.open) notify(t("sent"));
          return;
        }
        if (!view.png) {
          notify(t("drawing"), false, true);
          view.png = await renderRecapPng(view.data, session.user, { request, t, client });
        }
        if (current !== view || !dialog.open) return;
        if (mode === "download") {
          download(view.png, view.data.year);
          notify(t("downloaded"));
          return;
        }
        sending = true;
        notify(t("sending"), false, true);
        await recapApi("/share", { year: view.data.year, ...(mode === "voice" && { mode }) },
          { method: "POST", headers: { "Content-Type": "image/png" }, body: view.png, signal: view.controller.signal });
        if (current === view && dialog.open) notify(t("sent"));
      } catch (error) {
        if (current !== view || !dialog.open) return;
        const shareErrors = { 429: "shareLimit", 502: "discordError", 503: mode === "voice" ? "voiceUnavailable" : "shareUnavailable" };
        const key = mode === "link" ? "shareLinkError" : sending ? shareErrors[error.status] || "shareError" : "pngError";
        notify(t(key), true);
      } finally {
        view.exporting = false;
        if (current === view) for (const item of exportBar.children) item.disabled = false;
      }
    }

    const privacy = node("section", "recap-privacy");
    const privacyHeading = localize(node("h3"), "privacy");
    privacyHeading.id = "recap-privacy-heading";
    const toggleLabel = node("label", "recap-collect");
    const toggle = node("input");
    toggle.type = "checkbox";
    toggleLabel.append(toggle, localize(node("span"), "collect"));
    const deleteButton = localize(button("", () => {
      confirmation.hidden = false;
      confirmDelete.focus();
    }), "delete");
    const status = node("p", "recap-privacy-status");
    status.setAttribute("role", "status");
    const confirmation = node("div", "recap-confirm");
    const confirmDelete = localize(button("", deleteHistory, "recap-danger"), "confirm");
    const cancelDelete = localize(button("", () => {
      confirmation.hidden = true;
      deleteButton.focus();
    }), "cancel");
    confirmation.append(localize(node("p"), "confirmDelete"), confirmDelete, cancelDelete);
    confirmation.hidden = true;
    privacy.append(privacyHeading, toggleLabel, deleteButton, confirmation, status);
    let settingsDialog;
    let settingsEntry;

    function mountPrivacy(mount) {
      mount.append(privacy);
    }

    function settingsButton() {
      settingsDialog = node("dialog", "recap-dialog recap-settings-dialog");
      settingsDialog.setAttribute("aria-labelledby", privacyHeading.id);
      const settings = node("div", "recap-panel");
      const dismiss = localize(button("×", () => settingsDialog.close(), "recap-icon recap-settings-close"), "close", "aria-label");
      if (activity && icon) dismiss.replaceChildren(icon("close"));
      settings.append(dismiss);
      mountPrivacy(settings);
      settingsDialog.append(settings);
      settingsDialog.addEventListener("close", () => { confirmation.hidden = true; });
      document.body.append(settingsDialog);
      settingsEntry = button("⚙", () => settingsDialog.showModal(), "recap-settings-entry");
      localize(settingsEntry, "settings", "aria-label");
      localize(settingsEntry, "settings", "title");
      settingsEntry.setAttribute("aria-haspopup", "dialog");
      updatePrivacy();
      return settingsEntry;
    }

    function updatePrivacy() {
      privacy.hidden = !account();
      if (settingsEntry) settingsEntry.hidden = privacy.hidden;
      toggle.checked = !session.user?.recap_opt_out;
      toggle.disabled = privacyBusy;
      confirmDelete.disabled = cancelDelete.disabled = privacyBusy;
      deleteButton.disabled = privacyBusy || session.recap_enabled === false;
    }

    async function savePrivacy() {
      const uid = session.user?.id;
      const enabled = !toggle.checked;
      privacyBusy = true;
      toggle.disabled = deleteButton.disabled = confirmDelete.disabled = cancelDelete.disabled = true;
      try {
        const result = await recapApi("/opt-out", null, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled })
        });
        if (session.user?.id !== uid) return;
        session.user.recap_opt_out = result.enabled;
        status.textContent = t("saved");
      } catch {
        if (session.user?.id === uid) status.textContent = t("saveError");
      } finally {
        privacyBusy = false;
        updatePrivacy();
      }
    }

    async function deleteHistory() {
      const uid = session.user?.id;
      privacyBusy = true;
      updatePrivacy();
      try {
        await recapApi("/history", null, { method: "DELETE" });
        if (session.user?.id !== uid) return;
        years = [];
        yearsRequest = null;
        updateEntries();
        confirmation.hidden = true;
        status.textContent = t("deleted");
        if (available()) {
          if (dialog.open) void showYear();
          void getYears().catch(() => {});
        }
      } catch {
        if (session.user?.id === uid) status.textContent = t("deleteError");
      } finally {
        privacyBusy = false;
        updatePrivacy();
        if (session.user?.id === uid) (confirmation.hidden ? deleteButton : confirmDelete).focus();
      }
    }
    toggle.addEventListener("change", savePrivacy);

    function setSession(value) {
      const changed = value.user?.id !== session.user?.id;
      session = value;
      if (!available() || changed) {
        years = [];
        yearsRequest = null;
        if (dialog.open) dialog.close();
      }
      if (changed) {
        status.textContent = "";
        confirmation.hidden = true;
        if (settingsDialog?.open) settingsDialog.close();
      }
      if (session.recap_enabled === false) status.textContent = t("unavailable");
      updateEntries();
      updatePrivacy();
      if (available()) void getYears().catch(() => {});
    }

    dialog.addEventListener("close", () => {
      if (dialog.open) return;
      cancelAnimationFrame(frame);
      resetView();
      yearMenu.open = false;
      notify("");
      previousFocus?.focus();
    });
    dialog.addEventListener("keydown", event => {
      if (event.key === "Escape" && yearMenu.open) {
        event.preventDefault();
        yearMenu.open = false;
        summary.focus();
        return;
      }
      if (yearMenu.open || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        move(event.key === "ArrowRight" ? 1 : -1);
      } else if (event.code === "Space" && !event.target.closest("button, summary")) {
        event.preventDefault();
        if (!event.repeat) togglePause();
      }
    });
    const clearPointer = () => { pointer = null; lastTick = undefined; };
    body.addEventListener("pointerdown", event => {
      if (!current?.data || !event.isPrimary || event.button !== 0 || event.target.closest("button, a")) return;
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() };
      body.setPointerCapture(event.pointerId);
      lastTick = undefined;
    });
    body.addEventListener("pointerup", event => {
      if (pointer?.id !== event.pointerId) return;
      const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
      const rect = body.getBoundingClientRect();
      const x = event.clientX - rect.left;
      if (Math.abs(dx) >= 38 && Math.abs(dx) > Math.abs(dy)) move(dx < 0 ? 1 : -1);
      else if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && performance.now() - pointer.at < 350) {
        if (x < rect.width * 0.32) move(-1);
        if (x > rect.width * 0.68) move(1);
      }
      clearPointer();
    });
    body.addEventListener("pointercancel", clearPointer);
    body.addEventListener("lostpointercapture", clearPointer);
    document.addEventListener("visibilitychange", () => { lastTick = undefined; });
    reduced.addEventListener("change", () => {
      pause.hidden = reduced.matches;
      drawProgress();
    });
    return { addEntry, mountPrivacy, settingsButton, setSession, refreshLabels, open: openStories };
  }

  window.SMRecap = { headers, renderRecapPng, create };
})();

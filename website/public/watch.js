/* Страница фильма сайта: /watch/<номер раздачи>?s=<сезон>&e=<серия> | ?f=<путь файла>, &t=<секунды>.
 * Сведения о фильме, выбор озвучки, субтитров, качества, версии, сезона и серии, встроенный плеер (hls-player.js).
 * Единственное место просмотра сайта (окон файлов и фильма нет): продолжение с места остановки, «В мою медиатеку»,
 * «В избранное», название от ИИ, прочие видео раздачи.
 * Внешний файл (CSP: только 'self'); модель медиатеки — library-model.js (window.SuslikLibrary).
 * В Node грузится без DOM (module.exports) — чистые функции проверяет website/test/watch.test.js.
 * Устройство и ручная проверка — docs/HLS-CLIENT.md «Страница фильма». */
(function (root, factory) {
  "use strict";
  var mod = factory(root);
  if (typeof module === "object" && module && module.exports) module.exports = mod;
  else root.SuslikWatch = mod;
})(typeof window !== "undefined" ? window : globalThis, function (root) {
  "use strict";

  const NEXT_COUNTDOWN_S = 5;
  const LAST_EP_KEY = "lastEpisodeV1"; // как в index.html: id раздачи -> путь последней открытой серии
  const POSTER_STORE_KEY = "posterCacheV2"; // сохранённые ответы о постерах медиатеки (по ним сливаются версии)

  // ---------- Чистые функции (тесты) ----------

  /** Адрес страницы → номер раздачи, база сайта (/media) и корень API (как API_ROOT в index.html). */
  function sitePaths(pathname) {
    const p = String(pathname || "");
    const i = p.lastIndexOf("/watch/");
    if (i < 0) return { id: null, siteBase: "", apiRoot: "" };
    const siteBase = p.slice(0, i);
    const raw = p.slice(i + 7).split("/")[0];
    let id = null;
    try { id = decodeURIComponent(raw); } catch (e) { id = null; }
    return { id: /^\d{1,15}$/.test(id || "") ? id : null, siteBase, apiRoot: siteBase.replace(/\/media$/, "") };
  }

  /** ?f=<путь>&s=<сезон>&e=<серия>&t=<сек> → {f, s, e, t}; неверное — null. */
  function parseQuery(search) {
    const q = new URLSearchParams(String(search || "").replace(/^\?/, ""));
    const int = (v, max) => (v != null && /^\d{1,6}$/.test(v) && Number(v) <= max ? Number(v) : null);
    const f = q.get("f");
    let t = null;
    const rawT = q.get("t");
    if (rawT != null && /^\d+(?:\.\d+)?$/.test(rawT)) t = Math.floor(Number(rawT));
    return { f: f ? f : null, s: int(q.get("s"), 999), e: int(q.get("e"), 99999), t };
  }

  /** Вид раздачи для страницы: "movie" | "series" | "collection" | "none". */
  function kindOf(pl, isCollection) {
    if (!pl || pl.type === "none" || (pl.type === "movie" && !pl.file)) return "none";
    if (pl.type === "series") return isCollection ? "collection" : "series";
    return "movie";
  }

  /** Все пункты по порядку: у сериала — серии всех сезонов, у фильма — один пункт без сезона. */
  function flatItems(pl) {
    if (!pl) return [];
    if (pl.type === "series") return pl.seasons.flatMap(s => s.items);
    return pl.file ? [{ season: null, episode: null, file: pl.file }] : [];
  }

  /** Путь этого файла или прежний путь его места (обновлённая раздача, docs/HLS.md §21). */
  function samePlace(file, path) { return file.path === path || (Array.isArray(file.was) && file.was.includes(path)); }

  /**
   * Прежний адрес части сериала (/watch/<id 2 сезона>, docs/HLS.md §21.6) → { q, own: её пункты }. Путь и номер сезона
   * там значили её файл, а не одноимённый файл первого сезона.
   */
  function fromOldAddress(pl, others, id, q) {
    const mine = x => Array.isArray(x.file.from) && x.file.from.some(k => k.startsWith(id + "|"));
    const own = flatItems(pl).filter(mine);
    const out = Object.assign({}, q);
    if (q.f) {
      const hit = flatItems(pl).concat(others || []).find(x => Array.isArray(x.file.from) && x.file.from.includes(id + "|" + q.f));
      if (hit) out.f = hit.file.path;
    } else if (own.length && (q.s != null || q.e != null)) {
      const seasons = [...new Set(own.map(x => x.season))];
      if (seasons.length === 1) out.s = seasons[0];
    }
    return { q: out, own };
  }

  /** Что открыть: ?f — по пути, ?s&e — серия, иначе сохранённый путь (savedPath), иначе первый пункт. */
  function pickItem(pl, q, savedPath) {
    const all = flatItems(pl);
    if (!all.length) return null;
    q = q || {};
    if (q.f) {
      const hit = all.find(x => x.file.path === q.f) || all.find(x => samePlace(x.file, q.f));
      if (hit) return hit;
    }
    if (q.s != null || q.e != null) {
      const season = pl.type === "series" ? pl.seasons.find(s => s.season === (q.s != null ? q.s : pl.seasons[0].season)) : null;
      if (season) {
        const hit = q.e != null ? season.items.find(x => x.episode === q.e) : season.items[0];
        if (hit) return hit;
      }
    }
    if (savedPath) {
      const hit = all.find(x => x.file.path === savedPath) || all.find(x => samePlace(x.file, savedPath));
      if (hit) return hit;
    }
    return all[0];
  }

  const VIDEO_FILE = /\.(mkv|mp4|avi|mov|webm|m4v|m2ts|ts|wmv|mpg|mpeg)$/i; // как hls.videoFiles на сервере

  /**
   * Видео раздачи, которых нет в плейлисте (бонусы, .wmv, которого не знает модель медиатеки): больше их открыть негде.
   * files — из /api/library?hls=1, то есть только готовое на CDN. → пункты {season:null, episode:null, file, other:true}.
   */
  function otherFiles(pl, files) {
    const known = new Set(flatItems(pl).map(x => x.file.path));
    return (files || [])
      .filter(f => f && f.type !== "folder" && VIDEO_FILE.test(f.path || "") && !known.has(f.path))
      .map(file => ({ season: null, episode: null, file, other: true }));
  }

  /** С какой секунды продолжить по записи /api/sync {pos, len} (мс); не смотрели или досмотрели — 0. */
  function resumeSec(w) {
    if (!w || !(w.pos >= 5000)) return 0;
    if (w.len > 0 && w.pos >= w.len - 15000) return 0;
    return Math.floor(w.pos / 1000);
  }

  function clockText(sec) {
    const t = Math.max(0, Math.floor(Number(sec) || 0)), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60);
    const pad = n => String(n).padStart(2, "0");
    return h ? h + ":" + pad(m) + ":" + pad(t % 60) : pad(m) + ":" + pad(t % 60);
  }

  /** Следующая серия (через границу сезона) или null. */
  function nextItem(pl, item) {
    const all = flatItems(pl);
    const i = item ? all.findIndex(x => x === item || x.file.path === item.file.path) : -1;
    return i >= 0 && i + 1 < all.length ? all[i + 1] : null;
  }

  /** Строка адреса для пункта: сериал — ?s=&e= (повтор номера в сезоне — ?f=), фильм — пусто. */
  function itemQuery(pl, item) {
    if (item && item.other) return "?f=" + encodeURIComponent(item.file.path);
    if (!pl || pl.type !== "series" || !item) return "";
    const season = pl.seasons.find(s => s.season === item.season);
    const same = season ? season.items.filter(x => x.episode === item.episode).length : 0;
    if (same === 1) return "?s=" + item.season + "&e=" + item.episode;
    return "?f=" + encodeURIComponent(item.file.path);
  }

  const basename = p => String(p || "").replace(/\\/g, "/").split("/").pop();

  /** Коротко о файле серии: имя без расширения и точек, не длиннее max. */
  function shortName(path, max) {
    max = max || 40;
    const s = basename(path).replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
    return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
  }

  function seasonName(n) { return n === 0 ? "Спецматериалы" : "Сезон " + n; }

  /** Заголовок блока просмотра: «Название 2 сезон 5 серия», у сборника — «Название — фильм», у фильма — название. */
  function headingText(title, item, kind) {
    if (item && item.other) return title + " — " + shortName(item.file.path, 60);
    if (!item || kind === "movie" || kind === "none") return title;
    if (kind === "collection") return title + " — " + (item.title || "Фильм " + item.episode);
    if (item.season === 0) return title + " · спецматериалы, " + item.episode;
    return title + " " + item.season + " сезон " + item.episode + " серия";
  }

  /** Подпись вкладки браузера. */
  function documentTitle(title, item, kind) {
    const t = title || "Фильм";
    if (kind === "series" && item && item.season != null)
      return t + " · S" + String(item.season).padStart(2, "0") + "E" + String(item.episode).padStart(2, "0") + " — Suslik Media";
    return t + " — Suslik Media";
  }

  /** Просмотр серии по /api/sync: {pct 0..100, done}; не смотрели — null. */
  function watchBadge(w) {
    if (!w || !(w.len > 0)) return null;
    const done = w.pos >= w.len - 15000;
    if (!done && !(w.pos >= 5000)) return null;
    return { done, pct: done ? 100 : Math.max(1, Math.min(99, Math.round((w.pos / w.len) * 100))) };
  }

  /** Озвучка: «Русский (rus)», без имени — «Дорожка N». */
  function trackLabel(t, i, word) {
    const name = t && typeof t.name === "string" ? t.name.trim() : "";
    const lang = t && typeof t.lang === "string" ? t.lang.trim() : "";
    if (name && lang && !name.toLowerCase().includes(lang.toLowerCase())) return name + " (" + lang + ")";
    return name || lang || (word || "Дорожка") + " " + (i + 1);
  }

  /** Пункты «Качество»: Авто (сейчас …) и уровни сверху вниз; уровней меньше двух — пусто (поле скрыто). */
  function qualityOptions(state) {
    const levels = state && Array.isArray(state.levels) ? state.levels : [];
    if (levels.length <= 1) return [];
    const label = l => (l && l.label) || (l && l.height ? l.height + "p" : "?");
    // levelNow — уровень, который играет сейчас; qualityLabel при «Авто» — готовая подпись плеера
    const nowIdx = typeof state.levelNow === "number" ? state.levelNow : typeof state.currentLevel === "number" ? state.currentLevel : -1;
    const now = levels.find(l => l.index === nowIdx);
    const auto = !(state.level >= 0) && typeof state.qualityLabel === "string" && /^Авто/.test(state.qualityLabel) ? state.qualityLabel : "";
    const out = [{ value: -1, text: auto || (now ? "Авто (сейчас " + label(now) + ")" : "Авто") }];
    for (const l of levels.slice().sort((a, b) => (b.height || 0) - (a.height || 0))) out.push({ value: l.index, text: label(l) });
    return out;
  }

  /** Пункты «Субтитры»: выкл и дорожки; дорожек нет — пусто (поле скрыто). */
  function subtitleOptions(state) {
    const subs = state && Array.isArray(state.subtitles) ? state.subtitles : [];
    if (!subs.length) return [];
    return [{ value: -1, text: "Выключены" }].concat(subs.map((s, i) => ({ value: s.index, text: trackLabel(s, i, "Субтитры") })));
  }

  /** Сообщение поверх плеера по его состоянию: null — плеер показывает видео сам. */
  function overlayFor(state) {
    if (!state || state.kind === "hls" || state.kind === "mirror") return null;
    if (state.kind === "preparing") {
      const eta = Number(state.etaMin);
      return { text: "Готовим для браузера" + (eta > 0 ? ", примерно " + Math.ceil(eta) + " мин" : "") + ". Пока можно открыть в приложении.", app: true };
    }
    if (state.kind === "unsupported") return { text: "Этот браузер не показывает такое видео.", app: true };
    return { text: state.message || "Не удалось открыть фильм.", app: true };
  }

  /** Внешний плеер для адреса зеркала (как playerHref в index.html): Android — intent, iOS — VLC, компьютер — PotPlayer. */
  function playerHref(url, ua) {
    ua = String(ua || "");
    if (/Android/i.test(ua)) {
      const u = new URL(url);
      return "intent://" + u.host + u.pathname + u.search + "#Intent;scheme=" + u.protocol.replace(":", "") +
        ";action=android.intent.action.VIEW;type=video/*;S.browser_fallback_url=" + encodeURIComponent(url) + ";end";
    }
    if (/iPhone|iPad|iPod/i.test(ua)) return "vlc-x-callback://x-callback-url/stream?url=" + encodeURIComponent(url);
    return "potplayer://" + url;
  }

  /** Качество раздачи для строки «В качестве» и подписи версии: 4K / 1080p / 720p. */
  function qualityOf(m) {
    const text = ((m && m.name) || "") + " " + ((m && m.files) || []).map(f => f.path || "").join(" ");
    if (/\b(?:2160p|4k|uhd)\b/i.test(text)) return "4K";
    if (/\b1080[pi]\b/i.test(text)) return "1080p";
    if (/\b720p\b/i.test(text)) return "720p";
    return "";
  }

  function formatBytes(value) {
    if (!value) return "";
    const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
    let n = Number(value), i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (i === 0 ? String(Math.round(n)) : n.toFixed(1).replace(".", ",")) + " " + units[i];
  }

  /** Подпись версии: «4K» (без веса и меток звука); одинаковые различает номер. */
  function versionLabel(m, tags, n) {
    const q = qualityOf(m);
    return (q || "Версия") + (n ? " " + n : "");
  }

  const groupDigits = n => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

  function runtimeText(min, series) {
    const n = Number(min);
    if (!(n > 0)) return "";
    const h = Math.floor(n / 60), m = n % 60;
    const clock = (h ? h + " ч " : "") + (m || !h ? m + " мин" : "");
    return series ? clock + " (серия)" : n >= 60 ? n + " мин / " + clock : clock;
  }

  function dateText(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return "";
    const months = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
    return Number(m[3]) + " " + months[Number(m[2]) - 1] + " " + m[1] + " г.";
  }

  /**
   * Строки «подпись: значение» карточки фильма; пустые не попадают.
   * d — ответ /api/title (или {}), own — наше: {year, quality, sizeText, kind}.
   */
  function factRows(d, own) {
    d = d || {};
    own = own || {};
    const tv = d.type === "tv" || own.kind === "series";
    const rows = [];
    const add = (label, value) => { if (value) rows.push([label, value]); };
    if (d.rating) add("Рейтинг", d.rating.toFixed(1).replace(".", ",") + " TMDB" + (d.votes ? " (" + groupDigits(d.votes) + " голосов)" : ""));
    if (d.tagline) add("Слоган", "«" + d.tagline.replace(/^[«"]+|[»"]+$/g, "") + "»");
    add("Дата выхода", dateText(d.release_date) || (d.year || own.year ? String(d.year || own.year) + " г." : ""));
    add("Страна", (d.countries || []).join(", "));
    add(tv ? "Создатели" : "Режиссёр", (d.directors || []).join(", "));
    add("Жанр", (d.genres || []).join(", "));
    add("В качестве", own.quality);
    add("Возраст", d.age || "");
    add("Время", runtimeText(d.runtime_min, tv));
    const cast = d.cast || [];
    add("В ролях", cast.length ? cast.join(", ") + (d.cast_more ? " и другие" : "") : "");
    add("Размер", own.sizeText);
    return rows;
  }

  /** «Про что фильм «…»:» / «Про что сериал «…»:» */
  function aboutTitle(title, kind) {
    return (kind === "series" ? "Про что сериал «" : kind === "collection" ? "Про что «" : "Про что фильм «") + title + "»:";
  }

  // ---------- Страница ----------

  const hasDom = typeof document !== "undefined" && typeof window !== "undefined";
  const S = { ctl: null, item: null, pl: null, kind: "none", m: null, watch: new Map(), others: [], aiReadyAt: 0, state: null, tags: [], next: null, mirror: new Map() };
  let P = { id: null, siteBase: "", apiRoot: "" };

  const $ = id => document.getElementById(id);
  const apiUrl = p => (typeof p === "string" && p.startsWith("/api/") ? P.apiRoot + p : p);
  async function api(path, options) {
    options = options || {};
    const response = await fetch(apiUrl(path), Object.assign({ credentials: "same-origin" }, options, {
      headers: Object.assign({ "Content-Type": "application/json" }, options.headers || {})
    }));
    const data = await response.json().catch(() => ({ error: "Некорректный ответ сервера" }));
    if (!response.ok) throw new Error(data.error || "Не удалось выполнить запрос (" + response.status + ")");
    return data;
  }
  const show = (el, on) => { if (el) el.classList.toggle("hidden", !on); };
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function readJson(key) { try { return JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch (e) { return {}; } }
  function saveLastEpisode(id, path) {
    try { const c = readJson(LAST_EP_KEY); c[id] = path; localStorage.setItem(LAST_EP_KEY, JSON.stringify(c)); } catch (e) { /* нет хранилища */ }
  }

  function only(sectionId) {
    for (const id of ["wpLoading", "wpLogin", "wpMissing", "wpPage"]) show($(id), id === sectionId);
  }
  function showMissing(text) {
    if (text) $("wpMissingText").textContent = text;
    document.title = "Не найдено — Suslik Media";
    only("wpMissing");
  }

  async function boot() {
    P = sitePaths(location.pathname);
    const home = P.siteBase + "/";
    for (const id of ["wpBack", "wpMissingBack", "wpLoginSite", "wpRelatedAll"]) $(id).href = home;
    if (!P.id) return showMissing("Неверный адрес страницы фильма.");
    let sess = null;
    try { sess = await api("/api/session"); } catch (e) { sess = null; }
    if (!sess || !sess.authenticated) {
      // Вход через Discord возвращает на эту страницу (return); вход по паролю — на главной, потом ссылка снова
      if (sess && sess.discord_enabled) {
        const a = $("wpLoginDiscord");
        a.href = P.apiRoot + "/api/auth/discord/start?return=" + encodeURIComponent(location.pathname + location.search);
        show(a, true);
      }
      document.title = "Вход — Suslik Media";
      return only("wpLogin");
    }
    let lib;
    try { lib = await api("/api/library?hls=1"); } catch (e) { return showMissing(e.message); } // только то, что есть на CDN
    const L = root.SuslikLibrary;
    const list = (lib.magnets || []).filter(m => !L.isVoiceOverOnly(m));
    L.setPosterDb(readJson(POSTER_STORE_KEY));
    // запись могла слиться с другой: прежние адреса /watch/<id> открывают её же
    const m = list.find(x => String(x.id) === P.id) || list.find(x => Array.isArray(x.aliases) && x.aliases.includes(P.id));
    if (!m) return showMissing();
    if (Number(m.statusCode) !== 4) return showMissing("Раздача ещё не готова: " + (m.status || "скачивается") + ". Загляните позже.");
    let pl;
    try { pl = L.buildPlaylist(m); } catch (e) { pl = null; }
    let others = otherFiles(pl, m.files);
    if (!flatItems(pl).length && others.length) {
      const main = others.reduce((a, b) => ((Number(b.file.size) || 0) > (Number(a.file.size) || 0) ? b : a));
      pl = { type: "movie", file: main.file };
      others = otherFiles(pl, m.files);
    }
    let q = parseQuery(location.search);
    let part = [];
    if (String(m.id) !== P.id) {
      const old = fromOldAddress(pl, others, P.id, q);
      q = old.q;
      part = old.own;
      const keep = new URLSearchParams();
      for (const k of ["f", "s", "e", "t"]) if (q[k] != null) keep.set(k, String(q[k]));
      const search = keep.toString();
      history.replaceState(history.state, "", P.siteBase + "/watch/" + encodeURIComponent(m.id) + (search ? "?" + search : ""));
    }
    const kind = kindOf(pl, pl && L.isCollection(pl, m));
    if (kind === "none") return showMissing("В раздаче нет видео, которое можно открыть.");
    Object.assign(S, { m, pl, others, kind, list, L, title: L.tileTitle(m), aiReadyAt: Number(lib.aiTitleReadyAt) || 0 });

    only("wpPage");
    renderHead({});
    renderVersions();
    renderShelf();
    renderAi();
    loadTags();
    loadDetails();

    // Где остановились — до выбора серии (без ?s&e/?f): не дольше 3 с
    let watchLate = false;
    const watchReady = loadWatch();
    await Promise.race([watchReady, new Promise(r => setTimeout(() => { watchLate = true; r(); }, 3000))]);
    let saved = null;
    if (kind !== "movie") {
      let best = null;
      // прежний адрес сезона открывает этот сезон, адрес сериала — где остановились
      const scope = part.length ? part : flatItems(pl);
      for (const it of scope) { const w = S.watch.get(m.id + "|" + it.file.path); if (w && (!best || w.at > best.at)) best = { at: w.at, path: it.file.path }; }
      saved = best ? best.path : part.length ? part[0].file.path : readJson(LAST_EP_KEY)[m.id] || null;
    }
    const item = pickAny(q, saved);
    if (kind !== "movie" && !location.search.match(/[?&](?:s|e|f)=/)) {
      const t = q.t != null ? "&t=" + q.t : "";
      const qs = itemQuery(pl, item);
      history.replaceState({ path: item.file.path }, "", location.pathname + (qs ? qs + t : t ? "?" + t.slice(1) : ""));
    }
    renderSeasons(item.other ? (pl.type === "series" ? pl.seasons[0].season : null) : item.season);
    select(item, { push: false, startAt: q.t, autoplay: false });
    // прогресс пришёл позже 3 с: иначе фильм начался бы с нуля и затёр место остановки
    if (watchLate && q.t == null) watchReady.then(() => {
      const at = resumeSec(watchEntry(item));
      if (S.item !== item || S.pos > 5 || !at) return;
      if (S.ctl) S.ctl.load(String(S.m.id), item.file.path, at);
      renderResume(at);
    });

    window.addEventListener("popstate", () => {
      const it = pickAny(parseQuery(location.search), null);
      if (it && it !== S.item) select(it, { push: false });
    });
    $("wpCopy").addEventListener("click", copyLink);
    $("wpPlayNow").addEventListener("click", () => {
      $("wpWatch").scrollIntoView({ behavior: "smooth", block: "start" });
      if (S.ctl && typeof S.ctl.play === "function") S.ctl.play();
      else { const w = $("wpOverlayWatch"); if (w && !w.classList.contains("hidden")) w.click(); }
    });
    renderRelated();
    setupComments();
    $("wpNextCancel").addEventListener("click", cancelNext);
    $("wpNextNow").addEventListener("click", () => { const n = S.next && S.next.item; cancelNext(); if (n) select(n, { push: true, autoplay: true }); });
    $("wpQuality").addEventListener("change", e => { if (S.ctl) S.ctl.setQuality(Number(e.target.value)); });
    $("wpSubs").addEventListener("change", e => { if (S.ctl) S.ctl.setSubtitle(Number(e.target.value)); });
  }

  // ---------- Шапка и карточка ----------

  function renderHead(d) {
    S.details = d;
    const title = (d && d.found && d.title) || S.title;
    $("wpTitle").textContent = title;
    const orig = (d && d.original_title) || (S.m.aiTitle && S.m.aiTitle.status === "accepted" && S.m.aiTitle.original) || "";
    $("wpOrig").textContent = orig && orig.toLowerCase() !== title.toLowerCase() ? orig : "";
    show($("wpOrig"), $("wpOrig").textContent !== "");
    S.shownTitle = title;
    const rows = factRows(d && d.found ? d : {}, {
      year: S.L.releaseYear(S.m), kind: S.kind
    });
    const tb = $("wpFacts");
    tb.replaceChildren();
    for (const [label, value] of rows) {
      const tr = el("tr");
      tr.append(el("th", null, label), el("td", null, value));
      tb.append(tr);
    }
    const badges = $("wpBadges");
    badges.replaceChildren();
    show(badges, false); // качество и метки звука на странице не показываем
    if (d && d.overview) {
      $("wpAboutTitle").textContent = aboutTitle(title, S.kind);
      $("wpOverview").textContent = d.overview;
      show($("wpAbout"), true);
    }
    renderNow();
  }

  // «Смотрите также»: готовые раздачи той же категории (если мало — любые), до 6 штук
  // ---- Комментарии (services/comments.js): к записи фильма, новые сверху ----
  function agoText(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return "только что";
    const m = Math.round(s / 60);
    if (m < 60) return m + " мин назад";
    const h = Math.round(m / 60);
    if (h < 24) return h + " ч назад";
    const d = new Date(ms);
    return d.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  }

  // открыта форма ответа: id ветки и комментария, на который отвечают
  let replyTo = null;

  /** Форма ответа под веткой: textarea, «Спойлер», «Ответить» / «Отмена». */
  function replyForm(rootId, target) {
    const form = el("form", "wp-cform wp-creply");
    const ta = el("textarea");
    ta.rows = 2;
    ta.maxLength = 1000;
    ta.placeholder = target.name ? "Ответ для " + target.name : "Ваш ответ";
    ta.setAttribute("aria-label", "Ответ");
    const row = el("div", "wp-cform-row");
    const sp = el("label", "wp-check");
    const box = el("input");
    box.type = "checkbox";
    sp.append(box, " Спойлер");
    const err = el("span", "wp-muted wp-small wp-cerr");
    const cancel = el("button", "wp-btn", "Отмена");
    cancel.type = "button";
    cancel.addEventListener("click", () => { replyTo = null; loadComments(); });
    const send = el("button", "wp-btn primary", "Ответить");
    send.type = "submit";
    row.append(sp, err, cancel, send);
    form.append(ta, row);
    ta.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) form.requestSubmit(); });
    form.addEventListener("submit", async e => {
      e.preventDefault();
      const text = ta.value.trim();
      if (!text) return;
      send.disabled = true;
      err.textContent = "";
      try {
        await api("/api/comments/" + encodeURIComponent(S.m.id), { method: "POST", body: JSON.stringify({ text, spoiler: box.checked, parent: target.id }) });
        replyTo = null;
        await loadComments();
      } catch (x) { err.textContent = x.message; send.disabled = false; }
    });
    setTimeout(() => ta.focus(), 0);
    return form;
  }

  function commentRow(c, rootId, canPost) {
    const row = el("div", "wp-c" + (rootId ? " wp-c-reply" : ""));
    if (c.deleted) {
      row.append(el("div", "wp-c-ava"), el("p", "wp-c-text wp-muted", "Комментарий удалён"));
      return row;
    }
    const ava = el("div", "wp-c-ava");
    if (c.avatar) { const img = el("img"); img.alt = ""; img.decoding = "async"; img.referrerPolicy = "no-referrer"; img.src = c.avatar; ava.append(img); }
    else ava.textContent = (String(c.name || "?").trim()[0] || "?").toUpperCase();
    const body = el("div");
    const head = el("div", "wp-c-head");
    head.append(el("span", "wp-c-name", c.name || "Без имени"));
    if (c.to) head.append(el("span", "wp-c-time", "→ " + c.to));
    const time = el("span", "wp-c-time", agoText(c.at));
    time.title = new Date(c.at).toLocaleString("ru-RU");
    head.append(time);
    if (c.spoiler) head.append(el("span", "wp-c-tag", "спойлер"));
    if (canPost) {
      const rep = el("button", "wp-c-act", "Ответить");
      rep.type = "button";
      rep.addEventListener("click", () => { replyTo = { root: rootId || c.id, id: c.id, name: c.name }; loadComments(); });
      head.append(rep);
    }
    if (c.can_delete) {
      const del = el("button", "wp-c-del", "Удалить");
      del.type = "button";
      del.addEventListener("click", async () => {
        if (!confirm("Удалить комментарий?")) return;
        try {
          await api("/api/comments/" + encodeURIComponent(S.m.id) + "/" + encodeURIComponent(c.id), { method: "DELETE" });
          loadComments();
        } catch (e) { alert(e.message); }
      });
      head.append(del);
    }
    const text = el("p", "wp-c-text" + (c.spoiler ? " spoiler" : ""), c.text);
    if (c.spoiler) {
      text.title = "Спойлер — нажмите, чтобы прочитать";
      text.addEventListener("click", () => { text.classList.remove("spoiler"); text.title = ""; }, { once: true });
    }
    body.append(head, text);
    row.append(ava, body);
    return row;
  }

  async function loadComments() {
    let r;
    try { r = await api("/api/comments/" + encodeURIComponent(S.m.id)); } catch (e) { show($("wpComments"), false); return; }
    show($("wpComments"), true);
    show($("wpCommentForm"), Boolean(r.can_post));
    show($("wpCommentReadOnly"), !r.can_post);
    const list = r.comments || [];
    $("wpCommentsCount").textContent = r.total ? String(r.total) : "";
    const box = $("wpCommentList");
    box.replaceChildren();
    if (!list.length) box.append(el("p", "wp-muted wp-small wp-cempty", r.can_post ? "Пока никто не написал — будьте первым." : "Пока комментариев нет."));
    if (replyTo && !list.some(c => c.id === replyTo.root)) replyTo = null; // ветку удалили
    for (const c of list) {
      const thread = el("div", "wp-cthread");
      thread.append(commentRow(c, null, r.can_post));
      const reps = c.replies || [];
      if (reps.length || (replyTo && replyTo.root === c.id)) {
        const sub = el("div", "wp-creplies");
        for (const x of reps) sub.append(commentRow(x, c.id, r.can_post));
        if (replyTo && replyTo.root === c.id) sub.append(replyForm(c.id, replyTo));
        thread.append(sub);
      }
      box.append(thread);
    }
  }

  function setupComments() {
    const form = $("wpCommentForm"), ta = $("wpCommentText"), left = $("wpCommentLeft"), err = $("wpCommentError"), send = $("wpCommentSend");
    const count = () => { const n = 1000 - ta.value.length; left.textContent = n < 200 ? "осталось " + n : ""; };
    ta.addEventListener("input", count);
    ta.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) form.requestSubmit(); });
    form.addEventListener("submit", async e => {
      e.preventDefault();
      const text = ta.value.trim();
      if (!text) return;
      send.disabled = true;
      err.textContent = "";
      try {
        await api("/api/comments/" + encodeURIComponent(S.m.id), { method: "POST", body: JSON.stringify({ text, spoiler: $("wpCommentSpoiler").checked }) });
        ta.value = "";
        $("wpCommentSpoiler").checked = false;
        count();
        await loadComments();
      } catch (x) { err.textContent = x.message; }
      finally { send.disabled = false; }
    });
    loadComments();
  }

  function renderRelated() {
    const L = S.L, cat = L.getItemCategory ? L.getItemCategory(S.m) : null;
    const ready = S.list.filter(x => x.id !== S.m.id && Number(x.statusCode) === 4);
    const same = cat ? ready.filter(x => L.getItemCategory(x) === cat) : [];
    const picked = same.concat(ready.filter(x => same.indexOf(x) < 0)).slice(0, 6);
    if (!picked.length) return;
    const grid = $("wpRelatedGrid");
    for (const x of picked) {
      const a = el("a", "wp-rel");
      a.href = P.siteBase + "/watch/" + encodeURIComponent(x.id);
      const art = el("span", "wp-rel-art");
      art.append(el("span", "wp-rel-ph", L.tileTitle(x)));
      const img = el("img"); img.alt = ""; img.decoding = "async"; img.loading = "lazy";
      img.onload = () => img.classList.add("loaded");
      const known = L.posterPathOf(x);
      if (known) img.src = apiUrl(known);
      else {
        const q = L.getPosterQueries(x)[0];
        if (q) api("/api/poster?q=" + encodeURIComponent(q)).then(r => { if (r && typeof r.poster === "string" && r.poster.startsWith("/api/poster/img/")) img.src = apiUrl(r.poster); }).catch(() => {});
      }
      art.append(img);
      const year = L.releaseYear ? L.releaseYear(x) : null;
      a.append(art, el("span", "wp-rel-title", L.tileTitle(x)), el("span", "wp-rel-sub", year ? String(year) : ""));
      grid.append(a);
    }
    show($("wpRelated"), true);
  }

  function setPoster(url) {
    if (!url) return;
    const img = $("wpPosterImg");
    img.onload = () => { show(img, true); show($("wpPosterPh"), false); };
    img.src = apiUrl(url);
    img.alt = S.shownTitle || "";
  }

  async function loadDetails() {
    const pq = S.L.getPosterQueries(S.m)[0];
    const cachedPoster = S.L.posterPathOf(S.m);
    if (cachedPoster) setPoster(cachedPoster);
    let d = null;
    try { d = await api("/api/title/" + encodeURIComponent(S.m.id)); } catch (e) { d = null; }
    if (d && d.found) {
      renderHead(d);
      if (!cachedPoster && d.poster) setPoster(d.poster);
      return;
    }
    // Сведений TMDB нет (нет ключа, не нашлось, старый сервер) — то, что знает поиск постера: постер, описание, год, рейтинг
    if (!pq) return;
    try {
      const info = await api("/api/poster?hero=1&q=" + encodeURIComponent(pq));
      if (!cachedPoster && info.poster) setPoster(info.poster);
      const year = Number(info.year) || null;
      renderHead({ found: true, title: null, overview: info.overview || null, rating: Number(info.rating) || null, year, genres: info.genres || [], type: info.type });
      $("wpFactsNote").textContent = "Подробности о фильме сервер пока не нашёл.";
      show($("wpFactsNote"), !info.overview);
    } catch (e) { /* без описания */ }
  }

  function loadTags() {
    api("/api/tags").then(r => {
      if (!r || !r.tags) return;
      S.L.setServerTags(r.tags); // метки сервера по самому файлу (ffprobe) точнее, чем по названию
      renderHead(S.details || {});
      renderVersions();
    }).catch(() => {});
  }

  function loadWatch() {
    return api("/api/sync?since=0").then(d => {
      const map = new Map();
      for (const w of (d && d.watch) || []) map.set(String(w.key), w);
      S.watch = map;
      if (S.item) renderEpisodes();
    }).catch(() => {}); // вход по паролю — прогресса по аккаунту нет
  }

  // ---------- Медиатека, избранное, название от ИИ ----------

  function renderShelf() {
    const paint = (b, on, yes, no) => { b.textContent = on ? yes : no; b.setAttribute("aria-pressed", String(on)); };
    const wire = (b, key, path, yes, no) => {
      paint(b, Boolean(S.m[key]), yes, no);
      show(b, true);
      b.addEventListener("click", async () => {
        const next = !S.m[key];
        b.disabled = true;
        try {
          await api(path, { method: "POST", body: JSON.stringify({ id: S.m.id, [key]: next }) });
          S.m[key] = next;
          paint(b, next, yes, no);
        } catch (e) { setStatus(e.message, true); }
        b.disabled = false;
      });
    };
    wire($("wpMine"), "mine", "/api/shelf", "Из моей медиатеки", "В мою медиатеку");
    wire($("wpFav"), "favorite", "/api/favorites", "Из избранного", "В избранное");
  }

  // «Определить через ИИ» (services/aititle.js): спрашивает и решает только тот, кому можно (canAiTitle)
  function renderAi(message) {
    const box = $("wpAi"), a = S.m.aiTitle;
    box.replaceChildren();
    show(box, Boolean(S.m.canAiTitle));
    if (!S.m.canAiTitle) return;
    const note = text => box.append(el("span", "wp-ai-text", text));
    const button = (text, run) => {
      const b = el("button", "wp-btn wp-small-btn", text);
      b.type = "button";
      b.addEventListener("click", () => { b.disabled = true; run(); });
      box.append(b);
      return b;
    };
    if (a && (a.status === "suggested" || a.status === "accepted")) {
      const extra = [a.original !== a.base ? a.original : "", a.year].filter(Boolean).join(", ");
      const kind = { movie: "фильм", series: "сериал", collection: "сборник" }[a.kind];
      note((a.status === "accepted" ? "Название от ИИ: «" : "ИИ предлагает: «") + a.base + "»" + (extra ? " (" + extra + ")" : "")
        + (kind ? " · " + kind : "") + (a.season != null ? ", сезон " + a.season : ""));
      if (a.status === "suggested") {
        button("Принять", () => decideAi(true));
        button("Отклонить", () => decideAi(false));
      } else button("Отменить", () => decideAi(false));
    } else if (a && a.status === "none" && !a.stale) note("ИИ не смог определить эту раздачу.");
    const canAsk = !a || a.stale || (a.status === "none" && Date.now() - a.at > 3600000);
    if (canAsk) {
      const left = S.aiReadyAt - Date.now();
      const b = button(left > 0 ? "ИИ — через " + Math.ceil(left / 60000) + " мин" : "Определить название через ИИ", askAi);
      b.disabled = left > 0;
    }
    if (message) note(message);
  }

  async function askAi() {
    try {
      const r = await fetch(apiUrl("/api/library/ai-title"), {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: [S.m.id] })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (d.reason === "cooldown" && d.retryAfterSec) { S.aiReadyAt = Date.now() + d.retryAfterSec * 1000; return renderAi(); }
        return renderAi(d.error || "Не удалось спросить ИИ.");
      }
      S.aiReadyAt = Number(d.aiTitleReadyAt) || 0;
      const hit = (Array.isArray(d.results) ? d.results : []).find(x => String(x.id) === String(S.m.id));
      if (hit) S.m.aiTitle = hit.aiTitle;
      renderAi();
    } catch (e) { renderAi("Не удалось спросить ИИ."); }
  }

  async function decideAi(accept) {
    try {
      await api("/api/library/" + encodeURIComponent(S.m.id) + "/ai-title/decision", { method: "POST", body: JSON.stringify({ accept }) });
      location.reload(); // от ответа зависят название, вид (фильм или сериал) и список серий
    } catch (e) { renderAi(e.message); }
  }

  // ---------- Версии, сезоны, серии ----------

  function renderVersions() {
    const { versions } = S.L.groupLibraryVersions(S.list);
    let group = null;
    for (const g of versions.values()) if (g.some(x => x.id === S.m.id)) group = g;
    const box = $("wpVersions");
    box.replaceChildren();
    show($("wpVersionsBox"), Boolean(group && group.length > 1));
    if (!group || group.length < 2) return;
    const seen = new Map();
    const sameQ = new Map();
    for (const v of group) sameQ.set(qualityOf(v), (sameQ.get(qualityOf(v)) || 0) + 1);
    for (const v of group) {
      const q = qualityOf(v);
      const n = sameQ.get(q) > 1 ? (seen.set(q, (seen.get(q) || 0) + 1), seen.get(q)) : 0;
      const a = el("a", "wp-chip" + (v.id === S.m.id ? " on" : ""), versionLabel(v, null, n));
      a.href = "./" + encodeURIComponent(v.id);
      a.title = v.name || "";
      if (v.id === S.m.id) a.setAttribute("aria-current", "page");
      box.append(a);
    }
  }

  function renderSeasons(active) {
    const box = $("wpSeasons");
    box.replaceChildren();
    if (S.kind === "movie") { show($("wpSeasonsBox"), false); return; }
    show($("wpSeasonsBox"), true);
    S.seasonShown = active;
    if (S.kind === "series" && S.pl.seasons.length > 1) {
      for (const s of S.pl.seasons) {
        const b = el("button", "wp-tab" + (s.season === active ? " on" : ""), seasonName(s.season));
        b.type = "button";
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(s.season === active));
        b.addEventListener("click", () => { S.seasonShown = s.season; renderSeasons(s.season); });
        box.append(b);
      }
    }
    show(box, box.childElementCount > 0);
    renderEpisodes();
  }

  function renderEpisodes() {
    const box = $("wpEpisodes");
    box.replaceChildren();
    if (S.kind === "movie") return;
    const season = S.kind === "series" ? S.pl.seasons.find(s => s.season === S.seasonShown) || S.pl.seasons[0] : null;
    const items = season ? season.items : flatItems(S.pl);
    items.forEach((it, i) => {
      const on = S.item && it.file.path === S.item.file.path;
      const b = el("button", "wp-ep" + (on ? " on" : ""));
      b.type = "button";
      if (on) b.setAttribute("aria-current", "true");
      const label = S.kind === "collection" ? (it.title || "Фильм " + (i + 1)) : it.episode + " серия";
      b.append(el("b", null, label));
      if (S.kind !== "collection") b.append(el("small", null, shortName(it.file.path, 34)));
      b.title = basename(it.file.path);
      const wb = watchBadge(S.watch.get(S.m.id + "|" + it.file.path));
      if (wb) {
        b.append(el("span", "wp-ep-mark" + (wb.done ? " done" : ""), wb.done ? "✓" : wb.pct + "%"));
        if (!wb.done) { const bar = el("i", "wp-ep-bar"); bar.style.width = wb.pct + "%"; b.append(bar); }
      }
      b.addEventListener("click", () => { if (!on) select(it, { push: true, autoplay: true }); });
      box.append(b);
    });
  }

  function renderNow() {
    const h = headingText(S.shownTitle || S.title, S.item, S.kind);
    $("wpNow").textContent = h;
    document.title = documentTitle(S.shownTitle || S.title, S.item, S.kind);
  }

  // ---------- Плеер ----------

  function pickAny(q, saved) {
    const exact = q.f && flatItems(S.pl).concat(S.others).find(x => x.file.path === q.f);
    return exact || (q.f && S.others.find(x => samePlace(x.file, q.f))) || pickItem(S.pl, q, saved);
  }
  function watchEntry(item) { return S.watch.get(S.m.id + "|" + item.file.path) || null; }

  function renderResume(sec) {
    $("wpPlayNow").querySelector("span").textContent = sec ? "Продолжить с " + clockText(sec) : "Смотреть";
  }

  function renderOthers() {
    const box = $("wpOthers");
    box.replaceChildren();
    show($("wpOthersBox"), S.others.length > 0);
    if (!S.others.length) return;
    // у фильма основной файл — тоже пункт: иначе с бонуса к нему не вернуться
    const list = (S.kind === "movie" ? flatItems(S.pl) : []).concat(S.others);
    for (const it of list) {
      const on = Boolean(S.item && it.file.path === S.item.file.path);
      const b = el("button", "wp-chip" + (on ? " on" : ""), shortName(it.file.path, 60));
      b.type = "button";
      b.title = basename(it.file.path);
      b.addEventListener("click", () => { if (!on) select(it, { push: true, autoplay: true }); });
      box.append(b);
    }
  }

  function select(item, opts) {
    opts = opts || {};
    cancelNext();
    S.item = item;
    S.state = null;
    renderControls(null);
    showOverlay(null);
    if (opts.push) history.pushState({ path: item.file.path }, "", location.pathname + itemQuery(S.pl, item));
    if (S.kind !== "movie" && !item.other) saveLastEpisode(S.m.id, item.file.path);
    if (S.kind === "series" && !item.other && item.season !== S.seasonShown) renderSeasons(item.season);
    else renderEpisodes();
    renderNow();
    const startAt = opts.startAt != null ? opts.startAt : resumeSec(watchEntry(item));
    S.pos = 0;
    renderOthers();
    renderResume(startAt);
    mountPlayer(item, startAt || undefined, Boolean(opts.autoplay));
  }

  function mountPlayer(item, startAt, autoplay) {
    const H = root.SuslikHls;
    if (S.ctl) { S.ctl.load(String(S.m.id), item.file.path, startAt); return; }
    // В приложении Android фильм играет его плеер (как «Смотреть» в окне фильма), а не встроенный
    if (H && typeof H.mount === "function" && !nativeApp()) {
      S.ownScreens = true; // «Готовим…», «не показывает», ошибки и «Открыть в приложении» рисует сам плеер (onOpenApp)
      $("wpScreen").replaceChildren();
      S.ctl = H.mount($("wpScreen"), {
        adId: String(S.m.id), path: item.file.path, title: headingText(S.shownTitle || S.title, item, S.kind),
        startAt, autoplay, api, controls: false,
        onState, onEnded, onTime, onOpenApp: openApp
      });
      return;
    }
    legacyPlayer(item, nativeApp() ? "Фильм откроется в плеере приложения." : null);
  }

  // Плеер ещё старый (нет SuslikHls.mount): заглушка, «Смотреть в браузере» из окна фильма (attach) и внешний плеер
  function legacyPlayer(item, text) {
    const scr = $("wpScreen");
    const card = el("div", "wp-legacy ps-card");
    card.append(el("p", null, text || "Плеер обновляется. Пока можно смотреть так:"));
    const a = el("a", "wp-btn primary sheet-btn disabled", "▶ Смотреть");
    a.dataset.act = "player";
    a.rel = "noopener noreferrer";
    card.append(a);
    scr.replaceChildren(card);
    const token = (S.legacyToken = (S.legacyToken || 0) + 1);
    const live = () => S.legacyToken === token;
    mirrorUrl(item).then(url => {
      if (!live()) return;
      a.href = playerHref(url, navigator.userAgent);
      a.classList.remove("disabled");
      if (root.SuslikHls && typeof root.SuslikHls.attach === "function") {
        root.SuslikHls.attach({ sheet: card, file: item.file, magnet: S.m, mirrorUrl: url, live, api, watch: S.watch.get(S.m.id + "|" + item.file.path) || null });
      }
    }).catch(e => { if (live()) setStatus(e.message, true); });
  }

  function nativeApp() { return Number(root.__suslikApp || 0) >= 2 && !!root.SuslikNative; }

  // «Открыть в приложении» из плеера: тот же внешний плеер, что у кнопки «Смотреть» (PotPlayer, VLC, Android)
  function openApp() {
    const item = S.item;
    if (!item) return;
    mirrorUrl(item).then(url => { if (S.item === item) location.href = playerHref(url, navigator.userAgent); })
      .catch(e => setStatus(e.message, true));
  }

  // Адрес зеркала (подписанный, 12 ч) для внешнего плеера — один раз на файл
  function mirrorUrl(item) {
    const f = item.file;
    if (!f.sourceLink) {
      return Promise.reject(new Error(Array.isArray(f.at) || S.m.gone
        ? "Файла больше нет в облаке: его можно смотреть только на сайте."
        : "Ссылка на файл ещё не готова — обновите медиатеку."));
    }
    if (!S.mirror.has(f.path)) {
      const name = f.name || basename(f.path) || "video";
      const job = api("/api/file/mirror-url?link=" + encodeURIComponent(f.sourceLink) + "&name=" + encodeURIComponent(name))
        .then(r => { if (!r || !r.url) throw new Error("Сервер не подготовил фильм к просмотру."); return r.url; });
      job.catch(() => S.mirror.delete(f.path));
      S.mirror.set(f.path, job);
    }
    return S.mirror.get(f.path);
  }

  function onState(state) {
    S.state = state || null;
    renderControls(S.state);
    showOverlay(S.ownScreens ? null : overlayFor(S.state));
    setStatus(S.state && S.state.kind === "mirror" ? "Файл без подготовки для браузера: перемотка может быть медленнее."
      : S.state && S.state.fromArchive ? "Из архива: старт и перемотка медленнее." : "", false);
  }

  function showOverlay(o) {
    show($("wpOverlay"), Boolean(o));
    if (!o) return;
    $("wpOverlayText").textContent = o.text;
    const app = $("wpOverlayApp");
    show(app, Boolean(o.app));
    if (o.app && S.item) {
      app.removeAttribute("href");
      app.classList.add("disabled");
      const item = S.item;
      mirrorUrl(item).then(url => {
        if (S.item !== item) return;
        app.href = playerHref(url, navigator.userAgent);
        app.classList.remove("disabled");
      }).catch(() => {});
    }
  }

  function fillSelect(sel, options, value) {
    sel.replaceChildren();
    for (const o of options) { const op = el("option", null, o.text); op.value = String(o.value); sel.append(op); }
    if (value != null) sel.value = String(value);
  }

  function renderControls(state) {
    const audio = state && Array.isArray(state.audio) ? state.audio : [];
    const box = $("wpAudio");
    box.replaceChildren();
    show($("wpAudioBox"), audio.length > 1);
    if (audio.length > 1) {
      audio.forEach((t, i) => {
        const on = t.index === state.audioIndex;
        // название — уже готовое от сервера (master.m3u8, services/track-name.js)
        const b = el("button", "wp-choice" + (on ? " on" : ""), (t && typeof t.name === "string" && t.name.trim()) || trackLabel(t, i));
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(on));
        b.addEventListener("click", () => { if (S.ctl && !on) S.ctl.setAudio(t.index); });
        box.append(b);
      });
    }
    const subs = subtitleOptions(state);
    show($("wpSubsBox"), subs.length > 0);
    if (subs.length) fillSelect($("wpSubs"), subs, typeof state.subtitleIndex === "number" ? state.subtitleIndex : -1);
    const q = qualityOptions(state);
    show($("wpQualityBox"), q.length > 0);
    if (q.length) fillSelect($("wpQuality"), q, typeof state.level === "number" ? state.level : -1);
    show($("wpCompact"), subs.length > 0 || q.length > 0);
  }

  // ---------- Следующая серия ----------

  // место — и здесь, а не только в /api/sync (его пишет плеер): вернулись к серии — она продолжится с него
  function onTime(sec) {
    S.pos = sec;
    if (!S.item || !(sec >= 5)) return;
    const w = watchEntry(S.item) || { len: 0 };
    S.watch.set(S.m.id + "|" + S.item.file.path, Object.assign({}, w, { pos: Math.round(sec * 1000), at: Date.now() }));
  }

  function onEnded() {
    if (S.item) {
      const w = watchEntry(S.item);
      if (w) S.watch.set(S.m.id + "|" + S.item.file.path, Object.assign({}, w, { len: w.pos })); // досмотрели: снова — с начала
    }
    const n = nextItem(S.pl, S.item);
    if (!n) return;
    let left = NEXT_COUNTDOWN_S;
    const label = () => {
      const what = S.kind === "collection" ? (n.title || "следующий фильм") : (n.season !== S.item.season ? n.season + " сезон, " : "") + n.episode + " серия";
      $("wpNextText").textContent = "Дальше: " + what + " через " + left + " с";
    };
    cancelNext();
    S.next = { item: n, timer: setInterval(() => {
      left -= 1;
      if (left <= 0) { cancelNext(); select(n, { push: true, autoplay: true }); return; }
      label();
    }, 1000) };
    label();
    show($("wpNext"), true);
  }
  function cancelNext() {
    if (S.next) clearInterval(S.next.timer);
    S.next = null;
    if (hasDom && $("wpNext")) show($("wpNext"), false);
  }

  function setStatus(text, err) {
    const s = $("wpStatus");
    s.textContent = text || "";
    s.classList.toggle("wp-err", Boolean(err));
  }

  function copyLink() {
    const url = location.href;
    const done = () => setStatus("Ссылка скопирована", false);
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, () => window.prompt("Ссылка на фильм:", url));
    else window.prompt("Ссылка на фильм:", url);
  }

  if (hasDom && document.getElementById("wp")) {
    const start = () => boot().catch(e => showMissing(e && e.message));
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
  }

  return {
    sitePaths, parseQuery, kindOf, flatItems, otherFiles, fromOldAddress, resumeSec, clockText, pickItem, nextItem, itemQuery, shortName, headingText, documentTitle,
    watchBadge, trackLabel, qualityOptions, subtitleOptions, overlayFor, playerHref, qualityOf, versionLabel,
    formatBytes, runtimeText, dateText, factRows, aboutTitle
  };
});

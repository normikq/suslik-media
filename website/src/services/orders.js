"use strict";

// ---- Заказ фильмов (docs/AI-ORDER.md §2–§4, этап 1) ------------------------------------------------------------
// Запрос → разбор (order-ai, без ИИ — order-parse) → фильм TMDB (order-tmdb) → есть ли готовое (tmdb-index + HLS) →
// поиск раздач (order-search) → предложение → «Заказать» → [одобрение] → AllDebrid → файлы → (проверка озвучек — этап 3)
// → очередь HLS → готово. Состояния и переходы — §3. Данные — DATA_DIR/orders.json (makeJsonWriter).
// Зависимости подменяются в тестах через _setDeps({ orderAi, orderSearch, tmdb, tmdbIndex, alldebrid, hls, hlsStore,
// eta, resolveLazy, now }). Модули соседних задач (order-ai, order-parse, order-search) подключаются лениво:
// нет модуля — понятная ошибка (поиск — search_failed «Поиск по трекерам ещё не подключён»).
// Время в записях — unix-секунды; now() зависимостей — мс.

const fs = require("fs");
const crypto = require("crypto");
const config = require("../config");
const { makeJsonWriter } = require("../utils/json-writer");

const ACTIVE = new Set(["awaiting_approval", "approved", "downloading", "checking_audio", "awaiting_user", "encoding"]);
const PROTECTED = new Set(["downloading", "checking_audio", "awaiting_user", "encoding"]);
const MERGEABLE = new Set([...ACTIVE, "waiting_release"]);
const FINAL = new Set(["ready", "failed", "rejected", "cancelled"]);
const DROP_ON_CANCEL = new Set(["approved", "downloading", "checking_audio", "awaiting_user"]);

const MIN = 60;
const HOUR = 3600;
const DAY = 24 * HOUR;
const PROPOSED_TTL = 30 * MIN; // обычное предложение: не заказали за 30 мин — удаляется
const RELEASE_PROPOSED_TTL = 7 * DAY; // раздача нашлась после waiting_release — 7 дней
const WAIT_RELEASE_EVERY = DAY;
const WAIT_RELEASE_TTL = 30 * DAY;
const KEEP_FINAL = 30 * DAY; // готовые, отменённые, отклонённые, неудачные
const SEARCH_RETRY_MIN = [10, 30, 60]; // трекеры недоступны: повторы
const DL_STALL = 30 * MIN; // нет прогресса скачивания
const DL_PACK_STALL = 2 * HOUR; // AllDebrid упаковывает или выгружает (статус 2–3): байты не растут, но раздача жива
const DL_MAX = 3 * HOUR; // не готово за 3 ч — если и при нынешней скорости не успеет ещё за столько же
const DL_HARD = 24 * HOUR; // не готово за сутки — в любом случае
const DL_GONE_GRACE = 5 * MIN; // только что добавленной раздачи может ещё не быть в списке
const DL_GONE_POLLS = 3; // нет в стольких свежих списках подряд — пропала
const MAX_SWITCHES = 2; // следующий кандидат — не больше 2 раз
const MAX_CANDIDATES = 4; // лучший + 3 запасных
const TICK_MS = 60 * 1000;

class OrderError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---- Зависимости ----

function lazy(path, what) {
  try {
    return require(path);
  } catch (err) {
    if (err && err.code === "MODULE_NOT_FOUND" && String(err.message).includes(path.replace(/^\.\//, ""))) {
      throw new OrderError(503, "module_missing", `${what} ещё не подключён (${path}).`);
    }
    throw err;
  }
}

const defaultDeps = () => ({
  orderAi: null,
  orderSearch: null,
  tmdb: null,
  tmdbIndex: null,
  alldebrid: null,
  hls: null,
  hlsStore: null,
  eta: null,
  resolveLazy: null,
  now: () => Date.now()
});
let deps = defaultDeps();

const D = {
  // Разбор запроса: order-ai (ИИ с запасным разбором без ИИ); нет order-ai — order-parse; нет и его — простейший
  orderAi() {
    if (deps.orderAi) return deps.orderAi;
    try {
      return lazy("./order-ai", "Разбор запроса ИИ");
    } catch (err) {
      if (err.code !== "module_missing") throw err;
      return {
        async parseQuery(text) {
          let parse = null;
          try {
            parse = lazy("./order-parse", "Разбор запроса").parseQuery;
          } catch (e) {
            if (e.code !== "module_missing") throw e;
          }
          return { parsed: parse ? parse(text) : simpleParse(text), via: "rules" };
        },
        async nameFilm() {
          return null;
        }
      };
    }
  },
  orderSearch: () => deps.orderSearch || lazy("./order-search", "Поиск по трекерам"),
  tmdb: () => deps.tmdb || require("./order-tmdb"),
  tmdbIndex: () => deps.tmdbIndex || require("./tmdb-index"),
  eta: () => deps.eta || require("./order-eta"),
  hls: () => deps.hls || require("./hls"),
  hlsStore: () => deps.hlsStore || require("./hls-store"),
  alldebrid() {
    if (deps.alldebrid) return deps.alldebrid;
    return {
      upload: async magnet => {
        const item = await require("./alldebrid").adUploadMagnet(magnet);
        // список облака помнится 20 с: без сброса опрос заказа не нашёл бы в нём только что добавленную раздачу
        require("./library").libraryChanged();
        return item;
      },
      files: id => require("./alldebrid").getMagnetFileList(Number(id)),
      remove: id => require("./cleanup").deleteMagnet(id),
      magnets: async () => (await require("./library").getLibrary()).data.magnets,
      // для опроса загрузки: устаревший список (облако не ответило) — не ответ, по нему раздача «пропала» бы
      freshMagnets: async () => {
        const r = await require("./library").getLibrary();
        if (r.stale) throw new Error("список облака устарел");
        return r.data.magnets;
      }
    };
  },
  // Кандидат без magnet (страница раздачи трекера): как в order-search.find — search.resolveLazy по result_id
  async resolveLazy(cand) {
    const x = deps.resolveLazy
      ? await deps.resolveLazy(cand)
      : await (() => {
        const search = require("../../search");
        return search.resolveLazy(search.getResult(cand.result_id) || {});
      })();
    const magnet = typeof x === "string" ? x : x && x.magnet;
    return typeof magnet === "string" && magnet.startsWith("magnet:") ? magnet : null;
  },
  nowMs: () => (deps.now ? deps.now() : Date.now())
};
const nowS = () => Math.floor(D.nowMs() / 1000);
// Постоянные записи каталога (docs/HLS.md §21); HLS выключен — их нет
const catalogue = () => (config.HLS_ENABLED ? require("./cards") : null);

// Простейший разбор без модулей соседей: год из текста, остальное — название
function simpleParse(text) {
  const t = String(text || "");
  const ym = t.match(/\b(19|20)\d{2}\b/);
  const title = t.replace(/\b(19|20)\d{2}\b/, " ").replace(/\s+/g, " ").trim();
  return { kind: "unknown", titles: title ? [title] : [], year: ym ? Number(ym[0]) : null, season: null, episodes: null, audio: [], edition: null, hints: null, confidence: 0.3 };
}

// ---- Хранилище ----

const orders = new Map();

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(config.ORDERS_FILE, "utf8"));
    for (const o of Array.isArray(raw && raw.orders) ? raw.orders : []) {
      if (!o || typeof o.id !== "string" || typeof o.status !== "string") continue;
      // поиск прервал перезапуск — повтор как при недоступных трекерах
      if (o.status === "searching") {
        o.status = "search_failed";
        o.retry_at = Math.floor(Date.now() / 1000) + SEARCH_RETRY_MIN[0] * MIN;
      }
      orders.set(o.id, o);
    }
  } catch {
    /* файла ещё нет */
  }
}
load();
const persist = makeJsonWriter(config.ORDERS_FILE, () => ({ orders: [...orders.values()] }), 1000);

function save(o) {
  o.updated_at = nowS();
  o.status_text = statusText(o);
  persist();
}

const newId = () => "o_" + crypto.randomBytes(4).toString("hex");

// ---- Пользователи и роли (§2.10) ----

const uidOf = user => String((user && user.id) ?? "");
const isAdmin = user => Boolean(user && user.role === "admin" && user.id !== "shared");

/** Владелец: OWNER_USER_ID (u_<discord id> или discord id); не задан — любой админ. */
function isOwner(user) {
  if (!isAdmin(user)) return false;
  const owner = String(config.OWNER_USER_ID || "").trim();
  if (!owner) return true;
  const id = uidOf(user);
  return id === owner || id === `u_${owner}` || String(user.discord_id || "") === owner || `u_${String(user.discord_id || "")}` === owner;
}

function roleOf(user) {
  if (isAdmin(user)) return "admin";
  const id = uidOf(user);
  const list = config.ORDER_TRUSTED || [];
  if (list.includes(id) || (user && user.discord_id && list.includes(String(user.discord_id)))) return "trusted";
  return "user";
}

// Этап 1: одобрение у всех, кроме владельца
const needsApproval = user => !isOwner(user);

function limitsFor(user) {
  const role = roleOf(user);
  const uid = uidOf(user);
  const t = nowS();
  const dayMax = role === "admin" ? null : role === "trusted" ? config.ORDER_TRUSTED_DAY_MAX : config.ORDER_DAY_MAX;
  const activeMax = role === "admin" ? null : role === "trusted" ? config.ORDER_TRUSTED_ACTIVE_MAX : config.ORDER_ACTIVE_MAX;
  let dayUsed = 0;
  let active = 0;
  let q = 0;
  for (const o of orders.values()) {
    const isActive = ACTIVE.has(o.status);
    if (isActive) q++;
    if (o.user_id !== uid) continue;
    if (o.submitted_at && t - o.submitted_at < DAY) dayUsed++;
    if (isActive) active++;
  }
  let reason = null;
  if (role !== "admin" && q >= config.ORDER_QUEUE_MAX) reason = "Очередь заполнена, попробуйте позже.";
  else if (dayMax !== null && dayUsed >= dayMax) reason = `Не больше ${dayMax} заказов в сутки.`;
  else if (activeMax !== null && active >= activeMax) reason = activeMax === 1 ? "Сначала дождитесь готовности прошлого заказа." : `Не больше ${activeMax} заказов одновременно.`;
  return { can_order: !reason, reason, day_used: dayUsed, day_max: dayMax, active, active_max: activeMax };
}

function queueLength() {
  let n = 0;
  for (const o of orders.values()) if (ACTIVE.has(o.status)) n++;
  return n;
}

// ---- Ключи и сравнение заказов (§2.4) ----

const normAudio = list => [...new Set((Array.isArray(list) ? list : []).map(a => String(a || "").trim().toLowerCase().replace(/ё/g, "е")).filter(Boolean))].sort();

function normEpisodes(list) {
  if (!Array.isArray(list)) return null;
  const out = [...new Set(list.map(Number).filter(n => Number.isInteger(n) && n > 0 && n < 5000))].sort((a, b) => a - b);
  return out.length ? out.slice(0, 500) : null;
}

function sameKey(o, tmdb, want, wantAudioKey = normAudio(want.audio).join(",")) {
  if (!o.tmdb || o.tmdb.type !== tmdb.type || Number(o.tmdb.id) !== Number(tmdb.id)) return false;
  if (tmdb.type === "tv" && (o.want.season || 1) !== (want.season || 1)) return false;
  // режиссёрская версия — не тот же заказ, что обычная
  if (!!o.want.edition !== !!want.edition || (want.edition && !editionOk(want.edition, o.want.edition))) return false;
  return normAudio(o.want.audio).join(",") === wantAudioKey;
}

/** Заказы в работе (и ждущие раздачу) того же фильма, сезона и озвучки. */
function findSame(tmdb, want, exceptId = null) {
  const wantAudioKey = normAudio(want.audio).join(",");
  const out = [];
  for (const o of orders.values()) {
    if (o.id !== exceptId && MERGEABLE.has(o.status) && sameKey(o, tmdb, want, wantAudioKey)) out.push(o);
  }
  return out;
}

/** Какие серии уже покрыты заказами: { all: bool, episodes: Set, orders }. */
/** Серии, которые даст заказ: выбрана часть из облака — только она. */
function episodesOf(o) {
  const cand = (o.candidates || [])[o.chosen || 0];
  return normEpisodes(cand && cand.partial ? cand.episodes : o.want.episodes);
}
function coveredBy(list) {
  const eps = new Set();
  let all = false;
  for (const o of list) {
    const e = episodesOf(o);
    if (!e) all = true;
    else for (const n of e) eps.add(n);
  }
  return { all, episodes: eps };
}

function addWatcher(o, user) {
  const uid = uidOf(user);
  if (o.user_id === uid) return false;
  o.watchers = Array.isArray(o.watchers) ? o.watchers : [];
  if (o.watchers.some(w => w.id === uid)) return false;
  o.watchers.push({ id: uid, name: (user && user.name) || null, at: nowS() });
  save(o);
  return true;
}

// ---- Готовое (§2.4) ----

function parseEp(code) {
  const m = /^S(\d+)E(\d+)$/i.exec(String(code || ""));
  return m ? { season: Number(m[1]), episode: Number(m[2]) } : null;
}

const filmNames = film => [...new Set([film.title, film.original, ...(Array.isArray(film.titles) ? film.titles : [])]
  .filter(Boolean).map(require("./order-parse").normTitle).filter(Boolean))];

/**
 * Серия файла для заказа → { season, episode } | null. Сначала hls.episodeOf; он не знает названия сериала и не
 * понимает «Cyberpunk Edgerunners 2 - 03 [WEB-DL].mkv», где сезон — номер после названия. Здесь название известно:
 * «<название> <season> - <серия>». Общий episodeOf так не расширить: «2» бывает частью названия, а от его ответа
 * зависят ключи переиспользования и замена ассетов на CDN. Дальше — «Season 1/09», «Show - 09», «9 серия», «Ep 09»
 * (episode-name.js); names — названия раздачи, из них берётся сезон.
 */
function episodeIn(film, path, season, names = []) {
  const known = parseEp(D.hls().episodeOf(path));
  if (known || !film) return known;
  const layout = require("./card-layout");
  if (layout.isExtra(path)) return null;
  const byFolder = layout.explicitOf(path);
  if (byFolder) return { season: byFolder.s, episode: byFolder.e };
  return sequelIn(film, path, season) || require("./episode-name").episodeByName(film, path, names);
}

const sequelReCache = new WeakMap(); // film → Map(season → RegExp[])
function sequelRegexes(film, season) {
  let bySeason = sequelReCache.get(film);
  if (!bySeason) {
    bySeason = new Map();
    sequelReCache.set(film, bySeason);
  }
  let list = bySeason.get(season);
  if (!list) {
    list = filmNames(film).map(name => {
      const words = name.split(" ").join("[^\\p{L}\\p{N}]+");
      return new RegExp(`^${words}[^\\p{L}\\p{N}]+${season}[\\s._]*[-–—][\\s._]*(\\d{1,3})(?![\\p{L}\\p{N}]|\\s*[-–—]\\s*\\d)`, "u");
    });
    bySeason.set(season, list);
  }
  return list;
}

/** «<название> <season> - <серия>» при заказе второго и следующих сезонов. */
function sequelIn(film, path, season) {
  if (!(season > 1)) return null;
  const base = String(path).split(/[\\/]/).pop().replace(/^(?:\s*\[[^\]]*\])+[\s._]*/, "").toLowerCase().replace(/ё/g, "е");
  for (const re of sequelRegexes(film, season)) {
    const m = re.exec(base);
    if (m && Number(m[1]) > 0) return { season, episode: Number(m[1]) };
  }
  return null;
}

/** Сезон из «Название N» без слова «сезон» («cyberpunk edgerunners 2»); само название с числом — не сезон. → N | null. */
function seasonFromTitle(film, titles) {
  const { normTitle } = require("./order-parse");
  const own = [film.title, film.original].filter(Boolean).map(normTitle);
  const names = filmNames(film);
  for (const t of (Array.isArray(titles) ? titles : []).map(normTitle)) {
    const m = /^(.+) (\d{1,2})$/.exec(t);
    if (!m || own.includes(t) || !names.includes(m[1])) continue;
    const n = Number(m[2]);
    if (n > 1 && n <= Number(film.seasons)) return n;
  }
  return null;
}

/** [1,2,3,4,7] → «1–4, 7». */
function episodeRanges(list) {
  const runs = [];
  for (const e of [...list].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1];
    if (last && e === last[1] + 1) last[1] = e;
    else runs.push([e, e]);
  }
  return runs.map(([a, b]) => (a === b ? String(a) : `${a}–${b}`)).join(", ");
}

function makeLookupCtx() {
  return { magnets: undefined, byId: null, filesByAdId: new Map(), matchedLibIds: null };
}

async function getMagnets(ctx) {
  if (ctx && ctx.magnets !== undefined) return ctx.magnets;
  let list = [];
  try {
    const res = await D.alldebrid().magnets();
    list = Array.isArray(res) ? res : [];
  } catch {
    list = [];
  }
  if (ctx) {
    ctx.magnets = list;
    ctx.byId = new Map();
    for (const m of list) if (m) ctx.byId.set(String(m.id), m);
  }
  return list;
}

async function getFiles(adId, ctx) {
  const key = String(adId);
  if (ctx && ctx.filesByAdId.has(key)) return ctx.filesByAdId.get(key);
  let res;
  try {
    res = { ok: true, files: await D.alldebrid().files(key) };
  } catch {
    res = { ok: false, files: null };
  }
  if (ctx) ctx.filesByAdId.set(key, res);
  return res;
}

/** Готовое и кодирующееся по фильму: [{ episode|null, ad_id, path, hls_id, status: "ready"|"encoding", eta_s }]. */
async function availableFor(film, want, ctx = null) {
  const hls = D.hls();
  const index = D.tmdbIndex();
  const out = [];
  const byEp = film.type === "tv" ? new Map() : null;
  const known = (index.lookup(film.type, film.id) || []).map(String);
  const knownSet = new Set(known);
  const cards = catalogue();
  // сначала записи каталога: готовое есть и тогда, когда раздачу из облака удалили
  const covered = cards ? readyInCatalogue(film, want, knownSet, out, byEp) : new Set();
  // раздачи без записи в индексе (фоновое сопоставление не нашло фильм по имени: «Киберпанк Бегущие по краю. Сезон 2»,
  // а у сериала в TMDB только английское название) — по имени раздачи и всем названиям фильма
  for (const adId of await libraryByName(film, knownSet, ctx)) {
    known.push(adId);
    knownSet.add(adId);
    try {
      index.add(film.type, film.id, adId);
    } catch {}
  }
  const releaseName = new Map(); // id → имя раздачи: в нём бывает сезон
  if ((film.type === "tv" || want.edition) && known.length) {
    for (const m of await getMagnets(ctx)) if (m) releaseName.set(String(m.id), String(m.name || m.filename || ""));
  }
  const toFetch = [];
  for (const adId of known) {
    if (cards && cards.isPresent(adId) === false) continue; // в облаке её нет, готовое уже взято из записи
    if (film.type === "movie" && covered.has(adId)) continue;
    toFetch.push(adId);
  }
  const fetched = await Promise.all(toFetch.map(adId => getFiles(adId, ctx)));
  for (let i = 0; i < toFetch.length; i++) {
    const adId = toFetch[i];
    const res = fetched[i];
    if (!res.ok) continue; // сеть — в следующий раз
    const files = res.files;
    if (!files) {
      if (!cards?.retains(adId)) index.remove(adId); // раздачи больше нет в AllDebrid
      continue;
    }
    const vids = hls.videoFiles(files);
    const statusOf = f => {
      const st = hls.statusFor(adId, f.path);
      if (st.status === "ready" || st.status === "cold" || st.status === "restoring") return { status: "ready", hls_id: st.hls_id, eta_s: null };
      if (st.status === "encoding") return { status: "encoding", hls_id: st.hls_id, eta_s: st.eta ?? null };
      return null;
    };
    if (film.type === "movie") {
      const f = vids.slice().sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))[0];
      if (want.edition && !editionOk(want.edition, editionIn([releaseName.get(String(adId)), f && f.path]))) continue;
      const st = f && statusOf(f);
      if (st) out.push({ episode: null, ad_id: String(adId), path: f.path, ...st });
      continue;
    }
    const season = want.season || 1;
    const relNames = [releaseName.get(String(adId))];
    for (const f of vids) {
      const ep = episodeIn(film, f.path, season, relNames);
      if (!ep || ep.season !== season) continue;
      const st = statusOf(f);
      if (!st) continue;
      const prev = byEp.get(ep.episode);
      if (prev && (prev.status === "ready" || st.status !== "ready")) continue;
      byEp.set(ep.episode, { episode: ep.episode, ad_id: String(adId), path: f.path, ...st });
    }
  }
  if (byEp) out.push(...byEp.values());
  out.sort((a, b) => (a.episode || 0) - (b.episode || 0) || (a.status === "ready" ? -1 : 1));
  return out;
}

/**
 * Готовое по фильму из записей каталога: запись известна индексу под любым своим id либо называется как фильм
 * (правила libraryByName). Дописывает out (или byEp для сериалов). → id записей, давших готовое.
 */
function readyInCatalogue(film, want, known, out, byEp = null) {
  const view = require("./card-view");
  const named = nameMatcher(film);
  const covered = new Set();
  for (const card of view.readyCards()) {
    if (!card.ids.some(id => known.has(id)) && !(named && card.names.some(named))) continue;
    const { movie, files } = view.readyFiles(card.id);
    if (want.edition && !editionOk(want.edition, editionIn([...card.names, ...files.flatMap(f => f.paths)]))) continue;
    const add = (episode, f) => {
      const entry = { episode, ad_id: card.id, path: f.path, hls_id: f.hls_id, status: "ready", eta_s: null };
      if (byEp && episode !== null) byEp.set(episode, entry);
      else out.push(entry);
      for (const id of card.ids) covered.add(id);
    };
    if (film.type === "movie") {
      if (movie) add(null, movie);
      continue;
    }
    const season = want.season || 1;
    for (const f of files) {
      const placed = card.show && f.at && f.at.sure && Number.isFinite(f.at.e) ? { season: f.at.s, episode: f.at.e } : null;
      // у записи сериала сезон файла знает запись: по именам всех её раздач «Show - 05» стал бы чужим сезоном
      const ep = (f.ep && { season: f.ep[0], episode: f.ep[1] }) || placed || f.paths.map(p => episodeIn(film, p, season, card.names)).find(Boolean) ||
        (f.at && f.at.sure && Number.isFinite(f.at.e) ? { season: f.at.s, episode: f.at.e } : null);
      if (!ep || ep.season !== season || (byEp ? byEp.has(ep.episode) : out.some(x => x.episode === ep.episode))) continue;
      add(ep.episode, f);
    }
  }
  return covered;
}

/** Версия подходит к запрошенной (правило order-search.editionFits). Модуля поиска нет — только без версии. */
function editionOk(wanted, found) {
  if (!wanted) return true;
  const search = safe(() => D.orderSearch());
  return search && typeof search.editionFits === "function" ? search.editionFits(wanted, found) : false;
}

/** Версия раздачи по её имени и именам видео; нашлось несколько разных — первая. */
function editionIn(names) {
  const search = safe(() => D.orderSearch());
  if (!search || typeof search.editionOfName !== "function") return null;
  for (const n of names) {
    const e = search.editionOfName(n);
    if (e) return e;
  }
  return null;
}

/** «Dune.2021.2160p.UHD.BluRay» → «Dune (2021)», «Cyberpunk.Edgerunners.S02.1080p» → «Cyberpunk Edgerunners»; с пробелами — как есть. */
function sceneName(raw) {
  if (/\s/.test(raw)) return raw;
  const sp = raw.replace(/[._]+/g, " ").trim();
  const m = /\s((?:19|20)\d{2})(?=\s|$)|\sS\d{1,2}(?:E\d{1,3})?(?=\s|$)|\s\d{3,4}p(?=\s|$)/i.exec(sp);
  return m ? sp.slice(0, m.index) + (m[1] ? ` (${m[1]})` : "") : sp;
}

/**
 * Раздачи медиатеки, чьё имя — одно из названий фильма (film.title, original, film.titles из TMDB), кроме known.
 * Только точное совпадение названия (order-search.matchFilm); у фильма в имени раздачи нужен год — без него
 * «Дюна» подошла бы к любой «Дюне». → [ad_id].
 */
async function libraryByName(film, known, ctx = null) {
  if (ctx && ctx.matchedLibIds !== null) {
    return ctx.matchedLibIds.filter(id => !known.has(id));
  }
  const named = nameMatcher(film);
  if (!named) {
    if (ctx) ctx.matchedLibIds = [];
    return [];
  }
  const magnets = await getMagnets(ctx);
  if (ctx) {
    const matched = [];
    for (const m of magnets) {
      if (!m || m.statusCode !== 4) continue;
      if (named(String(m.name || m.filename || ""))) matched.push(String(m.id));
    }
    ctx.matchedLibIds = matched;
    return matched.filter(id => !known.has(id));
  }
  const out = [];
  for (const m of magnets) {
    if (!m || m.statusCode !== 4 || known.has(String(m.id))) continue;
    if (named(String(m.name || m.filename || ""))) out.push(String(m.id));
  }
  return out;
}

/** Имя раздачи — это название фильма? Модуля поиска нет → null. */
function nameMatcher(film) {
  const search = safe(() => D.orderSearch());
  if (!search || typeof search.parseReleaseTitle !== "function" || typeof search.matchFilm !== "function") return null;
  return raw => {
    if (!raw) return false;
    const name = sceneName(raw);
    const parsed = safe(() => search.parseReleaseTitle(name));
    if (!parsed || (film.type === "movie" && !parsed.year)) return false;
    const r = safe(() => search.matchFilm(parsed, film));
    return !!(r && r.ok && /^название совпало/.test(r.why));
  };
}

/**
 * Раздачи медиатеки, в которых уже есть всё нужное заказу (§2.4): для сериала — все серии want.episodes сезона
 * (или весь сезон), для фильма — видеофайл. Тогда ничего не скачивается: заказ берёт эту раздачу и докодирует
 * то, чего нет на CDN (готовые серии hls.enqueue пропускает). → кандидаты в формате order-search (in_library, ad_id).
 * Серии не названы пользователем, а в облаке лишь часть недостающих (вышло 9 из 12) — кандидат с partial: true и
 * episodes — что из него можно подготовить сейчас.
 */
async function libraryCandidates(o, ctx = null) {
  const film = { ...(o.film || {}), type: o.tmdb.type, id: o.tmdb.id, title: o.tmdb.title, original: o.tmdb.original, year: o.tmdb.year };
  const index = safe(() => D.tmdbIndex());
  const ids = new Set(((index && safe(() => index.lookup(film.type, film.id))) || []).map(String));
  for (const id of await libraryByName(film, ids, ctx)) ids.add(id);
  if (!ids.size) return [];
  const magnets = await getMagnets(ctx);
  const byId = (ctx && ctx.byId) || new Map(magnets.filter(Boolean).map(m => [String(m.id), m]));
  const hls = D.hls();
  const season = o.want.season || 1;
  const wanted = normEpisodes(o.want.episodes) ||
    (o.film && o.film.season_episodes ? Array.from({ length: o.film.season_episodes }, (_, i) => i + 1) : null);
  const out = [];
  const cards = catalogue();
  const done = new Set((o.available || []).map(a => a.episode));
  const toFetch = [];
  for (const adId of ids) {
    if (cards && cards.isPresent(adId) === false) continue; // докодировать можно только то, что есть в облаке
    toFetch.push(adId);
  }
  const fetched = await Promise.all(toFetch.map(adId => getFiles(adId, ctx)));
  for (let i = 0; i < toFetch.length; i++) {
    const adId = toFetch[i];
    const res = fetched[i];
    if (!res.ok || !res.files) continue;
    const vids = hls.videoFiles(res.files);
    if (!vids.length) continue;
    const m = byId.get(adId) || {};
    if (o.want.edition && !editionOk(o.want.edition, editionIn([m.name || m.filename, ...vids.map(f => f.path)]))) continue;
    let have = null;
    let fresh = null;
    let partial = false;
    const started = new Set(); // серии этой раздачи, которые уже на CDN или кодируются
    if (film.type === "tv") {
      have = new Set();
      const relNames = [m.name || m.filename];
      for (const f of vids) {
        const e = episodeIn(film, f.path, season, relNames);
        if (!e || e.season !== season) continue;
        have.add(e.episode);
        if (["ready", "cold", "restoring", "encoding"].includes(hls.statusFor(adId, f.path).status)) started.add(e.episode);
      }
      if (!have.size) continue;
      fresh = (wanted || [...have]).filter(e => have.has(e) && !started.has(e) && !done.has(e)).sort((a, b) => a - b);
      if (wanted && !wanted.every(e => have.has(e))) {
        if (o.explicit_episodes || !fresh.length) continue;
        partial = true;
      }
    }
    const size = vids.reduce((a, f) => a + (Number(f.size) || 0), 0);
    const name = String(m.name || m.filename || `Раздача ${adId}`);
    const why = [];
    if (film.type === "tv") {
      if (started.size) why.push(`в этой раздаче уже готовы или кодируются серии ${episodeRanges(started)}`);
      why.push(`подготовить серии ${episodeRanges(partial ? fresh : (wanted || [...have]).filter(e => !started.has(e)))}`);
    } else why.push("уже в медиатеке");
    out.push({
      key: `library:${adId}`, ad_id: adId, infoHash: m.hash ? String(m.hash).toLowerCase() : null,
      magnet: m.hash ? `magnet:?xt=urn:btih:${String(m.hash).toLowerCase()}` : null, lazy: null, result_id: null,
      tracker: "library", sources: ["library"], title: name, size, started: started.size,
      seeders: 0, parsed: null, in_library: true, cached: false, score: 1e9,
      reasons: why,
      confidence: 1, label: `Уже в медиатеке · ${name}`, eta_s: null,
      ...(fresh ? { fresh_episodes: fresh } : {}),
      ...(partial ? { partial: true, episodes: fresh } : {})
    });
  }
  // раздач сезона бывает несколько: продолжать ту, где он уже начат, а не первую попавшуюся (иначе «вторая версия»)
  return out.sort((a, b) => Number(!!a.partial) - Number(!!b.partial) || (a.partial ? b.episodes.length - a.episodes.length : 0) || b.started - a.started);
}

/** Серии сезона, которые лежат в облаке, а на сайте их нет и в заказах тоже. */
async function waitingInCloud(film, want, available, covered, ctx = null) {
  const probe = { film: { ...film, season_episodes: null }, tmdb: film, want: { ...want, episodes: null }, available };
  const list = await libraryCandidates(probe, ctx).catch(() => []);
  const eps = new Set();
  for (const c of list) for (const e of c.fresh_episodes || []) if (!covered.has(e)) eps.add(e);
  return [...eps].sort((a, b) => a - b);
}

/**
 * Часть недостающего из облака и найденное трекерами. Найденная раздача главнее (§2.4), часть — вторым вариантом; первая
 * она, только если трекер не нашёл ничего, нашёл её же или прямо называет не больше серий, чем уже есть в облаке.
 */
/**
 * Раздачи медиатеки по тем же правилам, что раздачи трекеров (качество, битрейт, версия, размер): отклонённые отпадают,
 * у остальных — баллы и причины. Модуль поиска без scoreCandidate — как есть, в конец.
 */
function scoreLibrary(list, film, want, search) {
  if (!list.length) return [];
  if (!search || typeof search.scoreCandidate !== "function") return list.map(c => ({ ...c, score: -1e9 }));
  const out = [];
  for (const c of list) {
    let s = null;
    try {
      s = search.scoreCandidate({ title: c.title, size: c.size, seeders: 0, in_library: true }, film, want || {}, undefined, { known: true });
    } catch {}
    if (!s || s.rejected) continue;
    out.push({ ...c, score: s.score, reasons: [...c.reasons, ...(s.reasons || []).filter(x => x !== "уже в AllDebrid")] });
  }
  return out;
}

/** Раздачи медиатеки и трекеров одним списком по баллам; та же раздача (infohash) с трекера — уже есть в медиатеке. */
function mergeLibrary(lib, found) {
  if (!lib.length) return found;
  const hashes = new Set(lib.map(c => c.infoHash).filter(Boolean));
  const rest = found.filter(c => !hashes.has(String(c.infoHash || "").toLowerCase()));
  return [...lib, ...rest].sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
}

function withPartial(o, partial, found) {
  if (!partial.length) return found;
  const hashes = new Set(partial.map(c => c.infoHash).filter(Boolean));
  const others = found.filter(c => !hashes.has(String(c.infoHash || "").toLowerCase()));
  if (!others.length || others[0] !== found[0]) return [...partial, ...others];
  const range = others[0].parsed && others[0].parsed.episodes;
  const wanted = normEpisodes(o.want.episodes);
  const noMore = range && wanted && wanted.filter(e => e >= range.from && e <= range.to).length <= partial[0].episodes.length;
  return noMore ? [...partial, ...others] : [others[0], ...partial, ...others.slice(1)];
}

async function libraryHashes(ctx = null) {
  const magnets = await getMagnets(ctx);
  return new Set(magnets.map(m => m && m.hash).filter(Boolean).map(h => String(h).toLowerCase()));
}

const hashFromMagnet = m => {
  const x = /xt=urn:btih:([0-9a-f]{40})/i.exec(String(m || ""));
  return x ? x[1].toLowerCase() : null;
};

// ---- Прогноз (§2.8) ----

function filmDurationS(o) {
  const min = Number(o.tmdb && o.tmdb.runtime_min) || 0;
  return min > 0 ? min * 60 : 0;
}

function guessProfile(cand) {
  const p = cand && cand.parsed;
  if (p && /hevc|h\.?265|x265/i.test(String(p.codec || "")) && !p.hdr && !p.dv && !p.bit10) return "v1-copy";
  return "v1";
}

function snapshotQueue() {
  let store;
  try {
    store = D.hlsStore();
  } catch {
    return null;
  }
  const jobs = store && typeof store.allJobs === "function" ? [...store.allJobs().values()] : [];
  const eta = D.eta();
  const entries = [];
  for (const j of jobs) {
    if (!j || j.type === "audio" || (store.isAudioJob && store.isAudioJob(j)) || j.state === "failed") continue;
    let secs;
    if (j.state === "running" && Number.isFinite(j.eta_s) && j.eta_s > 0) {
      secs = j.eta_s;
    } else {
      const asset = typeof store.getAsset === "function" ? store.getAsset(j.hls_id) : null;
      secs = eta.fileSeconds({ duration_s: asset && asset.duration_ms ? asset.duration_ms / 1000 : 0, size: j.size, profile: j.profile || "v1", progress: j.progress || 0 });
    }
    entries.push({ key: `${j.ad_id}|${j.path}`, priority: Number(j.priority), seq: Number(j.seq) || 0, secs });
  }
  return entries;
}

/** Задания HLS впереди: приоритет меньше или тот же и раньше. → [секунды]. */
function queueAhead(priority, seq = Infinity, exclude = new Set(), snap = null) {
  const entries = snap || snapshotQueue();
  if (!entries) return [];
  const out = [];
  for (const e of entries) {
    if (exclude.has(e.key)) continue;
    if (!(e.priority < priority || (e.priority === priority && e.seq < seq))) continue;
    out.push(e.secs);
  }
  return out;
}

function ownPriority(o) {
  return Number.isInteger(o.priority_base) ? o.priority_base : 1;
}

/** Прогноз заказа в секундах (округлён до 5 мин) или null. */
function etaOf(o, snap = null) {
  try {
    const eta = D.eta();
    const cand = o.candidates && o.candidates[o.chosen || 0];
    const profile = guessProfile(cand);
    const dur = filmDurationS(o);
    const count = o.tmdb && o.tmdb.type === "tv"
      ? (normEpisodes(o.want.episodes) || []).length || Number(o.film && o.film.season_episodes) || 1
      : 1;
    if (o.status === "encoding") {
      const files = (o.files || []).filter(f => f.status !== "ready");
      if (!files.length) return null;
      const store = D.hlsStore();
      const own = [];
      let minPrio = 4;
      let minSeq = Infinity;
      const exclude = new Set((o.files || []).map(f => `${o.ad_id}|${f.path}`));
      for (const f of files) {
        const j = store && store.jobForFile ? store.jobForFile(o.ad_id, f.path) : null;
        if (j) {
          if (j.priority < minPrio || (j.priority === minPrio && j.seq < minSeq)) { minPrio = j.priority; minSeq = j.seq; }
          if (j.state === "running" && Number.isFinite(j.eta_s) && j.eta_s > 0) { own.push(j.eta_s); continue; }
        }
        own.push({ duration_s: dur, size: f.size, profile: (j && j.profile) || profile, progress: f.progress || 0 });
      }
      return eta.estimate({ ahead: queueAhead(minPrio, minSeq, exclude, snap), own });
    }
    if (!cand) return null;
    const size = Number(cand.size) || 0;
    let left = cand.in_library || cand.cached ? 0 : size;
    if (o.status === "downloading" && o.download) left = Math.max(0, (Number(o.download.size) || size) - (Number(o.download.downloaded) || 0));
    if (o.status === "checking_audio" || o.status === "awaiting_user") left = 0;
    const perFile = count > 1 ? size / count : size;
    const own = [];
    for (let i = 0; i < count; i++) own.push({ duration_s: dur, size: perFile, profile, download_left: i === 0 ? left : 0 });
    return eta.estimate({ ahead: queueAhead(ownPriority(o), Infinity, new Set(), snap), own });
  } catch (err) {
    console.warn("[orders] прогноз:", err.message);
    return null;
  }
}

function updateEta(o, snap = null) {
  const s = etaOf(o, snap);
  const changed = o.eta_s !== s || (s !== null && o.eta_at === null);
  o.eta_s = s;
  if (s === null) o.eta_at = null;
  else if (changed) o.eta_at = nowS() + s;
  return changed;
}

function queueInfo(length = queueLength()) {
  let s = null;
  try {
    const list = queueAhead(4, Infinity);
    s = list.length ? D.eta().estimate({ ahead: list }) : 0;
  } catch {
    s = null;
  }
  return { length, full: length >= config.ORDER_QUEUE_MAX, eta_at: s === null ? null : nowS() + s };
}

// ---- Текст состояния ----

function statusText(o) {
  const pct = v => `${Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100)} %`;
  switch (o.status) {
    case "searching": return "Ищем раздачи";
    case "proposed": return o.from_release ? "Нашлась раздача — можно заказать" : "Можно заказать";
    case "not_found": return "Раздач пока нет";
    case "waiting_release": return "Ждём раздачу, проверяем раз в сутки";
    case "search_failed": return "Трекеры недоступны, повторим позже";
    case "awaiting_approval": return "Ждёт одобрения";
    case "approved": return "Одобрен, добавляется в облако";
    case "downloading": return o.progress ? `Качается раздача ${pct(o.progress)}` : "Качается раздача";
    case "checking_audio": return "Проверяем озвучки";
    case "awaiting_user": return "Нужен ваш ответ";
    case "encoding": {
      const files = o.files || [];
      if (files.length > 1) return `Кодируется ${files.filter(f => f.status === "ready").length} из ${files.length} серий`;
      const f = files[0];
      if (f && f.status === "encoding" && f.progress) return `Кодируется ${pct(f.progress)}`;
      return f && f.status === "encoding" ? "Кодируется" : "В очереди на кодирование";
    }
    case "ready": return "Готово";
    case "failed": return `Не удалось: ${(o.error && o.error.reason) || "ошибка"}`;
    case "rejected": return o.error && o.error.reason ? `Отклонён: ${o.error.reason}` : "Отклонён";
    case "cancelled": return o.error && o.error.reason ? `Отменён: ${o.error.reason}` : "Отменён";
    default: return o.status;
  }
}

// ---- Наружу ----

function publicCandidate(c) {
  if (!c) return null;
  const { magnet, lazy: lz, parsed, ...rest } = c;
  return { ...rest, tracker: c.tracker || (lz && lz.tracker) || null };
}

function readyList(o) {
  return (o.files || []).filter(f => f.status === "ready").map(f => ({ episode: f.episode ?? null, ad_id: o.ad_id, path: f.path, hls_id: f.hls_id || null }));
}

function publicOrder(o, user, { admin = false } = {}) {
  const uid = uidOf(user);
  const cands = (o.candidates || []).map(publicCandidate);
  const out = {
    id: o.id,
    status: o.status,
    status_text: o.status_text || statusText(o),
    query: o.query || null,
    film: o.film || null,
    want: o.want,
    candidates: cands,
    chosen: o.chosen || 0,
    // порядок держится: proposal = candidates[0], alternatives[i] = candidates[i+1] (номер в submit/choose — индекс candidates)
    proposal: cands[0] || null,
    alternatives: cands.slice(1),
    // awaiting_user (этап 3): { text, choices: [{ id, label }] }; ответ — POST /api/order/:id/answer { choice: id }
    question: o.status === "awaiting_user" && o.question ? o.question : null,
    reason_text: o.reason_text || null,
    providers: o.providers || [],
    progress: typeof o.progress === "number" ? o.progress : null,
    eta_at: o.eta_at ?? null,
    eta_s: o.eta_s ?? null,
    error: o.error ? { stage: o.error.stage, reason: o.error.reason } : null,
    created_at: o.created_at,
    updated_at: o.updated_at,
    mine: o.user_id === uid,
    watcher: (o.watchers || []).some(w => w.id === uid),
    notify: o.user_id === uid ? o.notify?.site !== false : !(o.muted || []).includes(uid),
    seen: (o.seen_by || []).includes(uid),
    ready: readyList(o),
    approved_by: o.approved_by || null
  };
  if (admin) {
    out.user = { id: o.user_id, name: o.user_name || null };
    out.watchers = (o.watchers || []).map(w => ({ id: w.id, name: w.name || null }));
    out.ad_id = o.ad_id || null;
    out.files = (o.files || []).map(f => ({ path: f.path, size: f.size, episode: f.episode ?? null, hls_id: f.hls_id || null, status: f.status || null }));
  }
  return out;
}

function canSee(o, user) {
  const uid = uidOf(user);
  return isAdmin(user) || o.user_id === uid || (o.watchers || []).some(w => w.id === uid);
}

function getOrder(id) {
  const o = orders.get(String(id || ""));
  if (!o) throw new OrderError(404, "unknown_order", "Заказ не найден.");
  return o;
}

function lookupStatusOf(o, available) {
  switch (o.status) {
    case "searching": return "searching";
    case "proposed": return available && available.length ? "partial" : "proposed";
    case "not_found": return "not_found";
    case "waiting_release": return "waiting_release";
    case "search_failed": return "search_failed";
    case "failed": return o.error && o.error.stage === "search" ? "search_failed" : "proposed";
    default: return "proposed";
  }
}

function lookupResponse(user, fields) {
  return {
    status: fields.status,
    film: fields.film || null,
    available: fields.available || [],
    missing_episodes: fields.missing_episodes ?? null,
    proposal: fields.proposal || null,
    alternatives: fields.alternatives || [],
    choices: fields.choices || [],
    eta_s: fields.eta_s ?? null,
    order_id: fields.order_id || null,
    existing: Boolean(fields.existing),
    // уже оформленный заказ того же фильма: что готовится и можно ли сменить версию (автор, админ)
    order: fields.order || null,
    reason_text: fields.reason_text || null,
    providers: (fields.providers || []).map(p => ({ name: p.name, ok: Boolean(p.ok), count: Number(p.count) || 0, error: p.error || null })),
    via: fields.via || null,
    limits: limitsFor(user),
    queue: queueInfo()
  };
}

function responseFromOrder(o, user, extra = {}) {
  const pub = publicOrder(o, user);
  return lookupResponse(user, {
    status: lookupStatusOf(o, extra.available),
    film: o.film,
    available: extra.available || o.available || [],
    missing_episodes: o.tmdb && o.tmdb.type === "tv" ? episodesOf(o) : null,
    proposal: o.status === "proposed" || MERGEABLE.has(o.status) ? pub.proposal : null,
    alternatives: o.status === "proposed" || MERGEABLE.has(o.status) ? pub.alternatives : [],
    eta_s: o.eta_s ?? null,
    order_id: o.id,
    existing: extra.existing,
    order: ACTIVE.has(o.status)
      ? { id: o.id, status: o.status, status_text: pub.status_text, chosen: o.chosen || 0, progress: pub.progress, eta_at: pub.eta_at ?? null,
          mine: o.user_id === uidOf(user), can_switch: o.user_id === uidOf(user) || isAdmin(user) }
      : null,
    reason_text: o.reason_text,
    providers: o.providers,
    via: o.via
  });
}

// ---- Поиск раздач ----

const inflightSearch = new Map(); // id → Promise

function searchFailed(o, reason) {
  if (o.recheck) {
    // повторная проверка waiting_release не удалась — снова через сутки
    o.status = "waiting_release";
    o.next_check_at = nowS() + WAIT_RELEASE_EVERY;
    return;
  }
  const n = Number(o.search_retries) || 0;
  if (n < SEARCH_RETRY_MIN.length) {
    o.status = "search_failed";
    o.retry_at = nowS() + SEARCH_RETRY_MIN[n] * MIN;
    o.search_retries = n + 1;
    o.error = { stage: "search", reason: reason || "Трекеры недоступны", at: nowS() };
  } else {
    o.status = "failed";
    o.error = { stage: "search", reason: "Трекеры недоступны", at: nowS() };
  }
}

function runSearch(o, ctx = null) {
  if (inflightSearch.has(o.id)) return inflightSearch.get(o.id);
  const job = (async () => {
    const lctx = ctx || makeLookupCtx();
    o.status = "searching";
    o.providers = [];
    save(o);
    let partial = []; // часть недостающего, которая уже в облаке
    const proposeFromCloud = list => {
      o.candidates = list.slice(0, MAX_CANDIDATES);
      o.chosen = 0;
      o.status = "proposed";
      o.error = null;
      o.from_library = true;
      o.reason_text = list[0].partial
        ? `В облаке уже есть серии ${episodeRanges(list[0].episodes)} — подготовим их, ничего не скачивая`
        : "Уже есть в медиатеке — ничего не скачиваем, только подготовим к просмотру";
      o.expires_at = nowS() + PROPOSED_TTL;
      if (o.recheck) {
        o.from_release = true;
        o.recheck = false;
        o.seen_by = [];
        o.expires_at = nowS() + RELEASE_PROPOSED_TTL;
      }
      updateEta(o);
    };
    try {
      // раздача медиатеки, из которой сезон уже начат, — продолжаем её без трекеров (одна версия сезона, §2.4);
      // остальные раздачи медиатеки — наравне с трекерами: решают качество и прочее, а не то, что она уже в облаке
      const lib = await libraryCandidates(o, lctx).catch(() => []);
      if (!orders.has(o.id) || o.status !== "searching") return;
      partial = lib.filter(c => c.partial);
      const full = lib.filter(c => !c.partial);
      const going = full.filter(c => c.started > 0);
      if (going.length) return proposeFromCloud(going);
      const search = D.orderSearch();
      const libHashes = await libraryHashes(lctx);
      const film = {
        type: o.tmdb.type,
        id: o.tmdb.id,
        title: o.tmdb.title,
        original: o.tmdb.original,
        year: o.tmdb.year,
        runtime_min: o.tmdb.runtime_min,
        directors: (o.film && o.film.directors) || (o.film && o.film.director ? [o.film.director] : []),
        season_episodes: (o.film && o.film.season_episodes) || null
      };
      const r = await search.find(film, { ...o.want }, {
        libraryHashes: libHashes,
        deadlineMs: config.ORDER_SEARCH_DEADLINE_MS,
        onProvider: row => {
          if (o.status !== "searching" || !row) return;
          o.providers = [...(o.providers || []).filter(p => p.name !== row.name), row];
          persist();
        }
      });
      if (!orders.has(o.id) || o.status !== "searching") return; // отменили во время поиска
      o.providers = Array.isArray(r && r.providers) ? r.providers.map(p => ({ name: p.name, ok: Boolean(p.ok), count: Number(p.count) || 0, error: p.error || null, ms: p.ms ?? null })) : [];
      const found = mergeLibrary(scoreLibrary(full, film, o.want, search), Array.isArray(r && r.candidates) ? r.candidates : []);
      const cands = withPartial(o, partial, found).slice(0, MAX_CANDIDATES);
      if (cands.length && (cands[0].partial || cands[0].tracker === "library")) return proposeFromCloud(cands);
      if (cands.length) {
        o.candidates = cands;
        o.chosen = 0;
        o.status = "proposed";
        o.error = null;
        try {
          o.reason_text = typeof search.reasonText === "function" ? search.reasonText(cands[0], r.rejected || []) : null;
        } catch {
          o.reason_text = null;
        }
        if (o.recheck) {
          // раздача нашлась сама: предложение живёт 7 дней, пользователю — уведомление
          o.from_release = true;
          o.recheck = false;
          o.seen_by = [];
          o.expires_at = nowS() + RELEASE_PROPOSED_TTL;
        } else o.expires_at = nowS() + PROPOSED_TTL;
        updateEta(o);
      } else if (r && r.allFailed) {
        searchFailed(o, "Трекеры недоступны");
      } else if (o.recheck) {
        o.status = "waiting_release";
        o.next_check_at = nowS() + WAIT_RELEASE_EVERY;
      } else {
        o.status = "not_found";
        o.expires_at = nowS() + PROPOSED_TTL;
        o.reason_text = r && Array.isArray(r.rejected) && r.rejected.length && typeof search.reasonText === "function"
          ? safe(() => search.reasonText(null, r.rejected)) : null;
      }
    } catch (err) {
      if (!orders.has(o.id) || o.status !== "searching") return;
      if (partial.length) return proposeFromCloud(partial); // трекеры не нужны тому, что уже в облаке
      searchFailed(o, err && err.code === "module_missing" ? "Поиск по трекерам ещё не подключён" : "Трекеры недоступны");
      if (!(err && err.code === "module_missing")) console.warn(`[orders] поиск ${o.id}:`, err && err.message);
    } finally {
      inflightSearch.delete(o.id);
      if (orders.has(o.id)) save(o);
    }
  })();
  inflightSearch.set(o.id, job);
  return job;
}

const safe = fn => {
  try {
    return fn();
  } catch {
    return null;
  }
};

const sleep = ms => new Promise(resolve => {
  const t = setTimeout(resolve, ms);
  t.unref?.();
});

// ---- lookup (§2.1–§2.4, контракт «HTTP API») ----

async function parseQuery(text, user) {
  const ai = D.orderAi();
  try {
    const r = await ai.parseQuery(text, { lang: "ru", owner: uidOf(user) });
    if (r && r.parsed) return r;
  } catch (err) {
    console.warn("[orders] разбор запроса:", err.message);
  }
  return { parsed: simpleParse(text), via: "rules" };
}

/**
 * lookup({ query } | { tmdb: {type,id}, season?, episodes?, audio? }, user) → ответ «HTTP API» контракта.
 * Создаёт заказ proposed (или searching, если поиск идёт дольше ORDER_LOOKUP_WAIT_MS — дальше в фоне).
 */
async function lookup(input, user) {
  const tmdb = D.tmdb();
  let parsed = null;
  let via = null;
  let film;
  let want;
  const text = typeof input?.query === "string" ? input.query.trim().slice(0, 300) : "";
  if (input && input.tmdb && typeof input.tmdb === "object") {
    const type = input.tmdb.type === "tv" || input.tmdb.type === "series" ? "tv" : "movie";
    const season = type === "tv" ? (Number.isInteger(input.season) && input.season > 0 ? input.season : 1) : null;
    film = await tmdb.filmById(type, input.tmdb.id, { season });
    want = {
      season,
      episodes: type === "tv" ? normEpisodes(input.episodes) : null,
      audio: Array.isArray(input.audio) ? input.audio.map(String).slice(0, 5) : [],
      edition: typeof input.edition === "string" ? input.edition.slice(0, 60) : null
    };
  } else {
    if (!text) throw new OrderError(400, "bad_request", "Напишите, что хотите посмотреть.");
    const r = await parseQuery(text, user);
    parsed = r.parsed;
    via = r.via || null;
    let res = await tmdb.resolveFilm(parsed);
    if (res.status === "none" && parsed.hints) {
      let named = null;
      try {
        named = await D.orderAi().nameFilm(parsed.hints, { owner: uidOf(user) });
      } catch {
        named = null;
      }
      if (named && Array.isArray(named.titles) && named.titles.length) {
        res = await tmdb.resolveFilm({ ...parsed, titles: named.titles, year: named.year ?? parsed.year });
      }
    }
    // ИИ мог исказить название (перевёл, «исправил») — попробовать и названия разбора без ИИ
    if (res.status === "none" && via !== "rules") {
      let alt = null;
      try {
        alt = lazy("./order-parse", "Разбор запроса").parseQuery(text);
      } catch {
        alt = null;
      }
      const seen = new Set((parsed.titles || []).map(t => String(t).toLowerCase().trim()));
      const titles = (alt && Array.isArray(alt.titles) ? alt.titles : []).filter(t => !seen.has(String(t).toLowerCase().trim()));
      if (titles.length) res = await tmdb.resolveFilm({ ...parsed, titles, year: parsed.year ?? alt.year ?? null });
    }
    if (res.status === "many") return lookupResponse(user, { status: "ambiguous", choices: res.choices, via });
    if (res.status !== "one" || !res.film) return lookupResponse(user, { status: "not_found", via });
    film = res.film;
    if (film.type === "tv" && !(parsed.season > 0) && !film.season_from_year) {
      const n = seasonFromTitle(film, parsed.titles);
      if (n) {
        film = await tmdb.filmById("tv", film.id, { season: n }); // число серий — этого сезона
        parsed = { ...parsed, season: n };
      }
    }
    want = {
      season: film.type === "tv" ? (Number.isInteger(parsed.season) && parsed.season > 0 ? parsed.season : film.season_from_year || 1) : null,
      episodes: film.type === "tv" ? normEpisodes(parsed.episodes) : null,
      audio: Array.isArray(parsed.audio) ? parsed.audio.map(String).slice(0, 5) : [],
      edition: parsed.edition || null
    };
  }

  const ctx = makeLookupCtx();
  const available = await availableFor(film, want, ctx);
  const tmdbRef = { type: film.type, id: film.id, title: film.title, original: film.original, year: film.year, runtime_min: film.runtime_min };
  let missing = null;
  let explicit = false; // серии назвал пользователь: их частью не подменяем

  if (film.type === "movie") {
    if (available.length) return lookupResponse(user, { status: "ready", film, available, eta_s: available[0].eta_s ?? null, via });
    const same = findSame(tmdbRef, want)[0];
    if (same) return responseFromOrder(same, user, { existing: true, available });
  } else {
    explicit = Boolean(want.episodes);
    let wanted = want.episodes || (film.season_episodes ? Array.from({ length: film.season_episodes }, (_, i) => i + 1) : null);
    const have = new Set(available.map(a => a.episode));
    const sameList = findSame(tmdbRef, want);
    const cov = coveredBy(sameList);
    // TMDB не знает числа серий или отстал: «всё готово» — только если и в облаке нет новой серии
    if (!explicit && available.length && !cov.all && (!wanted || wanted.every(e => have.has(e)))) {
      const waiting = await waitingInCloud(film, want, available, cov.episodes, ctx);
      if (waiting.length) wanted = waiting;
    }
    if (!wanted) {
      if (available.length) return lookupResponse(user, { status: "ready", film, available, via });
      if (cov.all && sameList[0]) return responseFromOrder(sameList[0], user, { existing: true, available });
    } else {
      missing = wanted.filter(e => !have.has(e) && !cov.all && !cov.episodes.has(e));
      if (!missing.length) {
        if (wanted.every(e => have.has(e))) return lookupResponse(user, { status: "ready", film, available, missing_episodes: [], via });
        const cover = sameList.find(o => {
          const eps = episodesOf(o);
          return !eps || wanted.some(e => !have.has(e) && eps.includes(e));
        });
        if (cover) return responseFromOrder(cover, user, { existing: true, available });
      }
      // заказываются только недостающие серии
      if (missing.length && (available.length || cov.episodes.size || want.episodes)) want = { ...want, episodes: missing };
    }
  }

  const t = nowS();
  const o = {
    id: newId(),
    user_id: uidOf(user),
    user_name: (user && user.name) || null,
    watchers: [],
    source: input && typeof input.source === "string" ? input.source.slice(0, 16) : "site",
    query: text || null,
    parsed,
    via,
    tmdb: tmdbRef,
    film,
    want,
    candidates: [],
    chosen: 0,
    ad_id: null,
    files: [],
    status: "parsed",
    providers: [],
    eta_at: null,
    eta_s: null,
    error: null,
    notify: { site: true },
    seen_by: [],
    muted: [],
    available,
    explicit_episodes: explicit,
    created_at: t,
    updated_at: t,
    approved_by: null
  };
  orders.set(o.id, o);
  save(o);
  const job = runSearch(o, ctx);
  await Promise.race([job, sleep(config.ORDER_LOOKUP_WAIT_MS)]);
  return responseFromOrder(o, user, { available });
}

// ---- Заказ, одобрение, загрузка (§2.6) ----

/** Сменить версию уже оформленного заказа (автор или админ): прежняя загрузка и задания HLS снимаются, качается новая. */
async function switchVersion(o, i, user) {
  const uid = uidOf(user);
  const prev = o.status;
  // раздача прямо сейчас добавляется в AllDebrid — вторая загрузка параллельно не нужна
  if (prev === "approved") throw new OrderError(409, "busy", "Раздача уже добавляется — сменить версию можно через минуту.");
  if (["downloading", "checking_audio", "awaiting_user", "encoding"].includes(prev)) {
    const store = D.hlsStore();
    const hls = D.hls();
    for (const f of o.files || []) {
      if (f.status === "ready") continue; // готовые серии остаются
      const j = store.jobForFile ? safe(() => store.jobForFile(o.ad_id, f.path)) : null;
      if (j && j.job_id) {
        try {
          hls.cancelJob(j.job_id);
        } catch {
          /* уже снято */
        }
      }
    }
    await dropMagnet(o);
  }
  Object.assign(o, { chosen: i, switches: 0, ad_id: null, ad_hash: null, ad_preexisting: false, files: [], download: null, error: null, progress: null, question: null, answer: null });
  if (prev === "awaiting_approval") {
    updateEta(o);
    save(o);
    return { status: o.status, eta_s: o.eta_s ?? null, order_id: o.id, switched: true };
  }
  o.status = "approved";
  if (!o.approved_by) o.approved_by = uid;
  save(o);
  await startDownload(o);
  updateEta(o);
  save(o);
  return { status: o.status, eta_s: o.eta_s ?? null, order_id: o.id, switched: true };
}

async function submit(id, { candidate } = {}, user) {
  const o = getOrder(id);
  const uid = uidOf(user);
  const wantIdx = candidate === undefined || candidate === null ? null : Number(candidate);
  // другая версия у уже оформленного заказа: сменить (автор, админ) или честно отказать (тот, кто ждёт чужой заказ)
  if (wantIdx !== null && ACTIVE.has(o.status) && wantIdx !== (o.chosen || 0)) {
    if (!Number.isInteger(wantIdx) || wantIdx < 0 || wantIdx >= (o.candidates || []).length) throw new OrderError(400, "bad_candidate", "Нет такой версии.");
    if (o.user_id === uid || isAdmin(user)) return switchVersion(o, wantIdx, user);
    throw new OrderError(409, "other_version", "Этот фильм уже готовится в другой версии по заказу другого пользователя. Можно дождаться его и получить уведомление.");
  }
  if (o.user_id !== uid) {
    // тот же фильм уже заказан другим — пользователь в watchers (§2.4)
    if (MERGEABLE.has(o.status) || o.status === "ready") {
      addWatcher(o, user);
      return { status: o.status, eta_s: o.eta_s ?? null, order_id: o.id, watcher: true };
    }
    throw new OrderError(404, "unknown_order", "Заказ не найден.");
  }
  if (o.status === "not_found") {
    // «Сообщить, когда появится»: повторный поиск раз в сутки 30 дней
    o.status = "waiting_release";
    o.waiting_until = nowS() + WAIT_RELEASE_TTL;
    o.next_check_at = nowS() + WAIT_RELEASE_EVERY;
    o.expires_at = null;
    save(o);
    return { status: o.status, eta_s: null, order_id: o.id };
  }
  if (ACTIVE.has(o.status) || o.status === "waiting_release") return { status: o.status, eta_s: o.eta_s ?? null, order_id: o.id };
  // «Попробовать другую версию»: failed (не поиск) + другой кандидат → снова approved / awaiting_approval
  if (o.status === "failed" && (!o.error || o.error.stage !== "search") && (o.candidates || []).length) {
    const i = candidate === undefined || candidate === null ? (o.chosen || 0) + 1 : Number(candidate);
    if (!Number.isInteger(i) || i < 0 || i >= o.candidates.length) throw new OrderError(400, "bad_candidate", "Других версий нет.");
    const lim = limitsFor(user);
    if (lim.active_max !== null && lim.active >= lim.active_max) throw Object.assign(new OrderError(429, "limit", lim.reason || "Слишком много заказов в работе."), { limits: lim });
    await dropMagnet(o);
    Object.assign(o, { chosen: i, switches: 0, ad_id: null, files: [], download: null, error: null, progress: null });
    if (needsApproval(user)) {
      o.status = "awaiting_approval";
      updateEta(o);
      save(o);
      return { status: o.status, eta_s: o.eta_s ?? null, order_id: o.id };
    }
    o.status = "approved";
    o.approved_by = uid;
    save(o);
    await startDownload(o);
    updateEta(o);
    save(o);
    return { status: o.status, eta_s: o.eta_s ?? null, order_id: o.id };
  }
  if (o.status !== "proposed") throw new OrderError(409, "bad_state", o.status === "searching" ? "Поиск ещё идёт." : "Этот заказ уже нельзя оформить.");
  if (candidate !== undefined && candidate !== null) {
    const i = Number(candidate);
    if (!Number.isInteger(i) || i < 0 || i >= (o.candidates || []).length) throw new OrderError(400, "bad_candidate", "Нет такой версии.");
    o.chosen = i;
  }
  const lim = limitsFor(user);
  if (!lim.can_order) throw Object.assign(new OrderError(429, "limit", lim.reason), { limits: lim });

  // за время раздумий тот же фильм заказал другой — присоединиться к его заказу
  const same = findSame(o.tmdb, o.want, o.id).filter(x => ACTIVE.has(x.status) || x.status === "waiting_release");
  const cov = coveredBy(same);
  const eps = normEpisodes(o.want.episodes);
  const fully = o.tmdb.type === "movie" ? same.length > 0 : cov.all || (eps && eps.every(e => cov.episodes.has(e)));
  if (fully && same[0]) {
    addWatcher(same[0], user);
    orders.delete(o.id);
    persist();
    return { status: same[0].status, eta_s: same[0].eta_s ?? null, order_id: same[0].id, watcher: true };
  }
  if (eps && cov.episodes.size) o.want = { ...o.want, episodes: eps.filter(e => !cov.episodes.has(e)) };

  o.submitted_at = nowS();
  o.expires_at = null;
  o.priority_base = isAdmin(user) ? 0 : 1; // §2.8: владелец и админы — 0, пользователь — 1, следующие серии — 2
  if (needsApproval(user)) {
    o.status = "awaiting_approval";
    updateEta(o);
    save(o);
    return { status: o.status, eta_s: o.eta_s ?? null, order_id: o.id };
  }
  o.status = "approved";
  o.approved_by = uid;
  save(o);
  await startDownload(o);
  updateEta(o);
  save(o);
  return { status: o.status, eta_s: o.eta_s ?? null, order_id: o.id };
}

function requireAdminUser(user) {
  if (!isAdmin(user)) throw new OrderError(403, "forbidden", "Недостаточно прав администратора.");
}

async function approve(id, user) {
  requireAdminUser(user);
  const o = getOrder(id);
  if (o.status !== "awaiting_approval") throw new OrderError(409, "bad_state", "Заказ не ждёт одобрения.");
  o.status = "approved";
  o.approved_by = uidOf(user);
  save(o);
  await startDownload(o);
  updateEta(o);
  save(o);
  return publicOrder(o, user, { admin: true });
}

async function reject(id, { reason } = {}, user) {
  requireAdminUser(user);
  const o = getOrder(id);
  if (!["awaiting_approval", "proposed", "approved"].includes(o.status)) throw new OrderError(409, "bad_state", "Этот заказ уже нельзя отклонить.");
  await dropMagnet(o);
  o.status = "rejected";
  o.error = { stage: "approval", reason: typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 200) : null, at: nowS() };
  o.approved_by = uidOf(user);
  save(o);
  return publicOrder(o, user, { admin: true });
}

/** Админ: другая раздача. В proposed/awaiting_approval — только выбор; в downloading и failed — загрузка заново. */
async function choose(id, { candidate } = {}, user) {
  requireAdminUser(user);
  const o = getOrder(id);
  const i = Number(candidate);
  if (!Number.isInteger(i) || i < 0 || i >= (o.candidates || []).length) throw new OrderError(400, "bad_candidate", "Нет такой версии.");
  if (["proposed", "awaiting_approval"].includes(o.status)) {
    o.chosen = i;
  } else if (["downloading", "approved", "failed"].includes(o.status) && (o.status !== "failed" || !o.error || o.error.stage !== "search")) {
    await dropMagnet(o);
    o.chosen = i;
    o.switches = 0;
    o.ad_id = null;
    o.files = [];
    o.error = null;
    o.status = "approved";
    o.approved_by = o.approved_by || uidOf(user);
    save(o);
    await startDownload(o);
  } else throw new OrderError(409, "bad_state", "Сейчас другую раздачу выбрать нельзя.");
  updateEta(o);
  save(o);
  return publicOrder(o, user, { admin: true });
}

function fail(o, stage, reason) {
  o.status = "failed";
  o.error = { stage, reason, at: nowS() };
  o.eta_at = null;
  o.eta_s = null;
  save(o);
}

/** Раздачу держит медиатека (была до заказа) или другой заказ в работе. */
function magnetHeld(adId, o) {
  if (o.ad_preexisting) return true;
  for (const x of orders.values()) if (x !== o && x.ad_id === adId && (ACTIVE.has(x.status) || (x.status === "cancelled" && x.drop_after_encode))) return true;
  return false;
}

/** Удалить раздачу заказа из AllDebrid, если её никто не держит (§2.6). */
async function dropMagnet(o) {
  const adId = o.ad_id;
  if (!adId) return false;
  if (magnetHeld(adId, o)) return false;
  try {
    await D.alldebrid().remove(adId);
    try {
      if (!catalogue()?.retains(adId)) D.tmdbIndex().remove(adId);
    } catch {
      /* индекс не обязателен */
    }
    o.ad_dropped = adId;
    return true;
  } catch (err) {
    console.warn(`[orders] не удалось удалить раздачу ${adId}:`, err.message);
    return false;
  }
}

async function startDownload(o) {
  const cand = (o.candidates || [])[o.chosen || 0];
  if (!cand) return fail(o, "download", "Нет раздачи для загрузки");
  if (cand.ad_id && cand.in_library) {
    // раздача медиатеки: в AllDebrid уже есть и готова — без загрузки, сразу к выбору файлов
    const t = nowS();
    o.ad_id = String(cand.ad_id);
    o.ad_hash = cand.infoHash || null;
    o.ad_preexisting = true;
    o.download = { started_at: t, last_progress_at: t, sample_at: t, downloaded: Number(cand.size) || 0, size: Number(cand.size) || 0 };
    o.progress = 0;
    o.status = "downloading";
    save(o);
    return onFilesReady(o);
  }
  let magnet = cand.magnet || null;
  try {
    if (!magnet && (cand.lazy || cand.result_id)) magnet = await D.resolveLazy(cand);
  } catch (err) {
    magnet = null;
  }
  if (!magnet) return nextCandidate(o, "Не удалось получить magnet-ссылку");
  const hashes = await libraryHashes();
  const infoHash = String(cand.infoHash || hashFromMagnet(magnet) || "").toLowerCase() || null;
  const preexisting = Boolean(cand.in_library) || Boolean(infoHash && hashes.has(infoHash));
  let item;
  try {
    item = await D.alldebrid().upload(magnet);
  } catch (err) {
    return nextCandidate(o, err.message || "AllDebrid не принял раздачу");
  }
  if (!orders.has(o.id) || o.status !== "approved") {
    // отменили во время загрузки: раздача уже в AllDebrid — убрать по тем же правилам, что при отмене (§2.6)
    if (item && item.id != null && !preexisting) {
      o.ad_id = String(item.id);
      o.ad_preexisting = false;
      await dropMagnet(o);
      save(o);
    }
    return;
  }
  const t = nowS();
  o.ad_id = String(item.id);
  o.ad_hash = (item.hash && String(item.hash).toLowerCase()) || infoHash;
  o.ad_preexisting = preexisting;
  o.download = { started_at: t, last_progress_at: t, sample_at: t, downloaded: 0, size: Number(item.size) || Number(cand.size) || 0 };
  o.progress = 0;
  o.status = "downloading";
  save(o);
  if (item.ready) await onFilesReady(o);
}

async function nextCandidate(o, reason) {
  await dropMagnet(o);
  const switches = Number(o.switches) || 0;
  o.ad_id = null;
  o.files = [];
  o.download = null;
  if (switches < MAX_SWITCHES && (o.chosen || 0) + 1 < (o.candidates || []).length) {
    o.switches = switches + 1;
    o.chosen = (o.chosen || 0) + 1;
    o.status = "approved";
    o.error = { stage: "download", reason, at: nowS() };
    save(o);
    return startDownload(o);
  }
  // настоящая причина: «пропала из облака», ошибка AllDebrid, стоит без движения, не те файлы
  return fail(o, "download", reason || "раздача не качается");
}

/** Раздача готова в AllDebrid: выбрать файлы (§2.6) и поставить в очередь HLS. */
async function onFilesReady(o) {
  let files;
  try {
    files = await D.alldebrid().files(o.ad_id);
  } catch {
    return; // сеть — на следующем проходе
  }
  if (!files || !files.length) return;
  const hls = D.hls();
  const vids = hls.videoFiles(files);
  let chosen = [];
  let recognized = 0;
  if (o.tmdb.type === "movie") {
    const f = vids.slice().sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))[0];
    if (f) chosen = [{ path: f.path, size: Number(f.size) || 0, episode: null }];
  } else {
    const wanted = normEpisodes(o.want.episodes);
    const byEp = new Map();
    const tvFilm = { ...o.film, title: o.tmdb.title, original: o.tmdb.original };
    const season = o.want.season || 1;
    const candNames = [(o.candidates || [])[o.chosen || 0]?.title];
    for (const f of vids) {
      const ep = episodeIn(tvFilm, f.path, season, candNames);
      if (ep) recognized++;
      if (!ep || ep.season !== season || (wanted && !wanted.includes(ep.episode))) continue;
      const prev = byEp.get(ep.episode);
      if (!prev || (Number(f.size) || 0) > prev.size) byEp.set(ep.episode, { path: f.path, size: Number(f.size) || 0, episode: ep.episode });
    }
    chosen = [...byEp.values()].sort((a, b) => a.episode - b.episode);
  }
  if (!chosen.length) {
    return nextCandidate(o, o.tmdb.type === "movie" || !vids.length ? "В раздаче нет видео"
      : recognized ? "В раздаче нет нужных серий" : "Не удалось определить номера серий по именам файлов");
  }
  o.files = chosen.map(f => ({ ...f, hls_id: null, status: "queued", progress: 0 }));
  o.progress = null;
  try {
    D.tmdbIndex().add(o.tmdb.type, o.tmdb.id, o.ad_id);
  } catch (err) {
    console.warn("[orders] индекс TMDB:", err.message);
  }
  catalogueOrder(o, files);
  o.status = "checking_audio";
  save(o);
  // Этап 3: проверка озвучек (§2.7, meta.audioTracks); пока — сразу кодирование
  startEncoding(o);
}

/** Записать раздачу заказа в каталог до очереди: готовое привяжется, номера серий заказ знает точно. */
function catalogueOrder(o, files) {
  const cards = catalogue();
  if (!cards) return;
  try {
    const cand = (o.candidates || [])[o.chosen || 0] || {};
    const ref = cards.learn({ id: o.ad_id, hash: o.ad_hash, name: cand.in_library ? "" : cand.title, files }, { on: true, soft: true });
    if (!ref) return;
    const tv = o.tmdb.type === "tv";
    const titles = [...new Set([o.tmdb.title, o.tmdb.original, ...((o.film && o.film.titles) || [])].filter(Boolean))];
    cards.setSeries(ref, { tmdb: `${o.tmdb.type}:${o.tmdb.id}`, titles, season: tv ? o.want.season || 1 : null, files: o.files });
  } catch (err) {
    console.warn("[orders] каталог:", err.message);
  }
}

function startEncoding(o) {
  const hls = D.hls();
  const base = ownPriority(o);
  o.files.forEach((f, i) => {
    try {
      const r = hls.enqueue({ ad_id: o.ad_id, path: f.path, size: f.size, hash: o.ad_hash || undefined, priority: i === 0 ? base : Math.max(base, 2) });
      f.hls_id = (r && (r.hls_id || (r.job && r.job.hls_id))) || f.hls_id || null;
      if (r && r.skipped === "ready") {
        f.status = "ready";
        f.progress = 1;
      }
    } catch (err) {
      f.status = "failed";
      f.error = err.message;
    }
  });
  o.status = "encoding";
  o.encoding_started_at = nowS();
  refreshEncoding(o, { forceSave: true });
}

function refreshEncoding(o, { snap = null, forceSave = false } = {}) {
  const hls = D.hls();
  let ready = 0;
  let failed = 0;
  let sum = 0;
  let changed = forceSave;
  for (const f of o.files || []) {
    if (f.status === "ready") {
      ready++;
      sum += 1;
      continue;
    }
    if (f.status === "failed" && f.error) {
      failed++;
      continue;
    }
    const prevStatus = f.status;
    const prevProgress = f.progress;
    const prevHlsId = f.hls_id;
    const st = hls.statusFor(o.ad_id, f.path);
    if (st.hls_id) f.hls_id = st.hls_id;
    if (st.status === "ready" || st.status === "cold" || st.status === "restoring") {
      f.status = "ready";
      f.progress = 1;
    } else if (st.status === "encoding") {
      f.status = st.state === "running" ? "encoding" : "queued";
      f.progress = Number(st.progress) || 0;
    } else if (st.state === "failed") {
      f.status = "failed";
    } else if (nowS() - (o.encoding_started_at || 0) > 2 * MIN &&
      !safe(() => D.hlsStore().jobForFile(o.ad_id, f.path))) {
      // задания нет (раздачу забыли, очередь очистили) — поставить снова
      try {
        hls.enqueue({ ad_id: o.ad_id, path: f.path, size: f.size, hash: o.ad_hash || undefined, priority: 2 });
        f.status = "queued";
      } catch {
        f.status = "failed";
      }
    }
    if (f.status !== prevStatus || f.progress !== prevProgress || f.hls_id !== prevHlsId) changed = true;
    if (f.status === "ready") ready++;
    else if (f.status === "failed") failed++;
    sum += f.status === "ready" ? 1 : f.progress || 0;
  }
  const total = (o.files || []).length;
  const nextProgress = total ? Math.round((sum / total) * 1000) / 1000 : null;
  if (o.progress !== nextProgress) {
    o.progress = nextProgress;
    changed = true;
  }
  if (o.status === "encoding") {
    if (total && ready === total) {
      o.status = "ready";
      o.ready_at = nowS();
      o.seen_by = [];
      o.eta_at = null;
      o.eta_s = null;
      changed = true;
    } else if (total && failed && ready + failed === total && (o.files || []).every(f => f.status === "ready" || f.error === REMOVED_REASON)) {
      o.status = "failed";
      o.error = { stage: "encoding", reason: total > 1 && ready ? `кодирование ${failed} из ${total} серий снято в админке` : "кодирование снято в админке", at: nowS() };
      o.eta_at = null;
      o.eta_s = null;
      changed = true;
    } else if (total && failed && ready + failed === total) {
      o.status = "failed";
      o.error = { stage: "encoding", reason: total > 1 ? `не закодировано ${failed} из ${total} серий` : "не удалось закодировать", at: nowS() };
      changed = true;
    } else if (updateEta(o, snap)) {
      changed = true;
    }
  }
  if (changed) save(o);
}

// ---- Пользователь: отмена, ответ, уведомления ----

async function cancel(id, user) {
  const o = getOrder(id);
  const uid = uidOf(user);
  const admin = isAdmin(user);
  if (o.user_id !== uid && !admin) {
    if ((o.watchers || []).some(w => w.id === uid)) throw new OrderError(403, "watcher", "Это заказ другого пользователя: можно только отключить уведомления.");
    throw new OrderError(404, "unknown_order", "Заказ не найден.");
  }
  if (FINAL.has(o.status)) throw new OrderError(409, "bad_state", "Заказ уже завершён.");
  // автор отменил, а тот же фильм ждут другие — заказ переходит первому из них
  if (o.user_id === uid && (o.watchers || []).length && (ACTIVE.has(o.status) || o.status === "waiting_release")) {
    const next = o.watchers.shift();
    o.user_id = next.id;
    o.user_name = next.name || null;
    save(o);
    return { status: o.status, transferred: true };
  }
  const prev = o.status;
  if (DROP_ON_CANCEL.has(prev)) await dropMagnet(o);
  o.status = "cancelled"; // до снятия заданий: событие job-removed не должно помечать файлы этого заказа
  if (prev === "encoding") {
    // готовые серии остаются; задания снимаются — и ждущие, и идущее (воркер бросает его, §19), если файл не нужен
    // другому активному заказу; раздача удаляется после этогонца кодирования
    const store = D.hlsStore();
    const hls = D.hls();
    for (const f of o.files || []) {
      if (f.status === "ready") continue;
      const j = store.jobForFile ? store.jobForFile(o.ad_id, f.path) : null;
      if (j && (j.state === "queued" || j.state === "running") && !neededByOther(o, f.path)) {
        try {
          hls.cancelJob(j.job_id);
        } catch {
          /* уже снято */
        }
      }
    }
    o.drop_after_encode = true;
  }
  o.cancelled_by = uid;
  o.eta_at = null;
  o.eta_s = null;
  save(o);
  if (prev === "encoding") await maybeDropAfterEncode(o);
  return { status: o.status };
}

/** Тот же файл кодируется для другого активного заказа — его задание не снимаем. */
function neededByOther(o, path) {
  for (const x of orders.values()) {
    if (x === o || x.status !== "encoding" || String(x.ad_id) !== String(o.ad_id)) continue;
    if ((x.files || []).some(f => f.path === path && f.status !== "ready")) return true;
  }
  return false;
}

const REMOVED_REASON = "снято в админке";

/**
 * Видео-задание снято (hls "job-removed": кнопка в админке, очистка очереди): файл заказа помечается снятым, и заказ
 * не ставит его снова (раньше считал задание потерянным и возвращал в очередь).
 */
function onJobRemoved(ev) {
  if (!ev || ev.ad_id == null || !ev.path) return;
  for (const o of orders.values()) {
    if (o.status !== "encoding" || String(o.ad_id) !== String(ev.ad_id)) continue;
    let hit = false;
    for (const f of o.files || []) {
      if (f.path !== ev.path || f.status === "ready") continue;
      f.status = "failed";
      f.error = REMOVED_REASON;
      hit = true;
    }
    if (hit) refreshEncoding(o, { forceSave: true });
  }
}

async function maybeDropAfterEncode(o) {
  if (!o.drop_after_encode || !o.ad_id) return;
  const store = D.hlsStore();
  const busy = (o.files || []).some(f => store.jobForFile && store.jobForFile(o.ad_id, f.path));
  if (busy) return;
  o.drop_after_encode = false;
  await dropMagnet(o);
  save(o);
}

async function answer(id, { choice } = {}, user) {
  const o = getOrder(id);
  if (o.user_id !== uidOf(user) && !isAdmin(user)) throw new OrderError(404, "unknown_order", "Заказ не найден.");
  if (o.status !== "awaiting_user") throw new OrderError(409, "bad_state", "Заказ не ждёт ответа.");
  const c = String(choice || "");
  if (c === "cancel") return cancel(id, user);
  const choices = (o.question && Array.isArray(o.question.choices)) ? o.question.choices : [];
  const ok = choices.some(x => (x && typeof x === "object" ? String(x.id) : String(x)) === c);
  if (!ok) throw new OrderError(400, "bad_choice", "Нет такого варианта ответа.");
  o.answer = c.slice(0, 60);
  startEncoding(o);
  return { status: o.status };
}

function notify(id, { on } = {}, user) {
  const o = getOrder(id);
  const uid = uidOf(user);
  if (!canSee(o, user)) throw new OrderError(404, "unknown_order", "Заказ не найден.");
  const enabled = on !== false;
  if (o.user_id === uid) o.notify = { ...(o.notify || {}), site: enabled };
  else {
    o.muted = (o.muted || []).filter(x => x !== uid);
    if (!enabled) o.muted.push(uid);
  }
  save(o);
  return { ok: true, notify: enabled };
}

function seen(id, user) {
  const o = getOrder(id);
  if (!canSee(o, user)) throw new OrderError(404, "unknown_order", "Заказ не найден.");
  const uid = uidOf(user);
  if (!(o.seen_by || []).includes(uid)) {
    o.seen_by = [...(o.seen_by || []), uid];
    persist();
  }
  return { ok: true };
}

function get(id, user) {
  const o = getOrder(id);
  if (!canSee(o, user)) throw new OrderError(404, "unknown_order", "Заказ не найден.");
  return publicOrder(o, user, { admin: isAdmin(user) && o.user_id !== uidOf(user) });
}

/** Мои заказы (и те, где я в watchers), новые сверху; черновики (proposed без заказа) не показываются. */
function list(user) {
  const uid = uidOf(user);
  const mine = [...orders.values()]
    .filter(o => (o.user_id === uid || (o.watchers || []).some(w => w.id === uid)) && !["parsed", "searching", "proposed", "not_found", "search_failed"].includes(o.status) || (o.user_id === uid && o.from_release && o.status === "proposed"))
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
  const visible = o => o.user_id === uid ? o.notify?.site !== false : !(o.muted || []).includes(uid);
  const unseen = mine.filter(o => (o.status === "ready" || (o.status === "proposed" && o.from_release)) && visible(o) && !(o.seen_by || []).includes(uid)).length;
  return { orders: mine.map(o => publicOrder(o, user)), unseen_ready: unseen };
}

const ADMIN_GROUPS = {
  awaiting: new Set(["awaiting_approval"]),
  active: new Set([...ACTIVE, "searching", "waiting_release", "search_failed"]),
  failed: new Set(["failed", "rejected", "search_failed"]),
  done: new Set(["ready", "cancelled"])
};

const ADMIN_HIDDEN = new Set(["parsed", "proposed", "not_found"]);

function adminList({ status } = {}, user) {
  requireAdminUser(user);
  const group = ADMIN_GROUPS[status] || null;
  const items = [];
  const counts = { awaiting: 0, active: 0, failed: 0 };
  let qLen = 0;
  for (const o of orders.values()) {
    const st = o.status;
    if (ACTIVE.has(st)) qLen++;
    if (ADMIN_GROUPS.awaiting.has(st)) counts.awaiting++;
    if (ADMIN_GROUPS.active.has(st)) counts.active++;
    if (ADMIN_GROUPS.failed.has(st)) counts.failed++;
    if (group ? group.has(st) : !ADMIN_HIDDEN.has(st)) items.push(o);
  }
  items.sort((a, b) => b.created_at - a.created_at);
  const q = queueInfo(qLen);
  return {
    orders: items.map(o => publicOrder(o, user, { admin: true })),
    counts,
    limits: { queue_length: q.length, queue_max: config.ORDER_QUEUE_MAX, queue_full: q.full, queue_eta_at: q.eta_at, owner_set: Boolean(config.OWNER_USER_ID) },
    eta: safe(() => D.eta().snapshot())
  };
}

/** Раздачи заказов в работе — автоочистка их не трогает (§2.6). */
function protectedAdIds() {
  const out = new Set();
  for (const o of orders.values()) {
    if (o.ad_id && (PROTECTED.has(o.status) || (o.status === "cancelled" && o.drop_after_encode))) out.add(String(o.ad_id));
  }
  return out;
}

// ---- Фон: опрос AllDebrid, кодирование, сроки ----

async function pollDownloads(list, getSnap = null) {
  if (!list.length) return;
  let magnets;
  try {
    const ad = D.alldebrid();
    magnets = await (ad.freshMagnets || ad.magnets)();
  } catch {
    return; // облако не ответило — ничего не решаем
  }
  if (!Array.isArray(magnets)) return;
  const magnetById = new Map();
  for (const m of magnets) if (m) magnetById.set(String(m.id), m);
  const t = nowS();
  for (const o of list) {
    if (o.status !== "downloading") continue;
    const m = magnetById.get(String(o.ad_id));
    if (!m) {
      const d = o.download || {};
      d.missing = (Number(d.missing) || 0) + 1;
      if (t - (Number(d.started_at) || t) < DL_GONE_GRACE || d.missing < DL_GONE_POLLS) {
        o.download = d;
        save(o);
        continue;
      }
      o.ad_preexisting = true; // её уже нет — удалять нечего
      await nextCandidate(o, "Раздача пропала из облака");
      continue;
    }
    let changed = false;
    if (o.download && o.download.missing) {
      o.download.missing = 0;
      changed = true;
    }
    if (m.statusCode === 4) {
      await onFilesReady(o);
      continue;
    }
    if (m.statusCode > 4) {
      await nextCandidate(o, m.status ? `AllDebrid: ${m.status}` : "раздача не качается");
      continue;
    }
    if (!o.download) changed = true;
    const d = o.download || (o.download = { started_at: t, last_progress_at: t, sample_at: t, downloaded: 0, size: 0 });
    const downloaded = Number(m.downloaded) || 0;
    const code = Number(m.statusCode) || 0;
    const mSize = Number(m.size) || 0;
    if (mSize > 0 && d.size !== mSize) {
      d.size = mSize;
      changed = true;
    }
    if (downloaded > d.downloaded) {
      const dt = t - (d.sample_at || t);
      if (dt > 0 && d.downloaded > 0) {
        const bps = (downloaded - d.downloaded) / dt;
        safe(() => D.eta().recordDownloadBps(bps));
        d.bps = d.bps > 0 ? Math.round(d.bps * 0.6 + bps * 0.4) : Math.round(bps); // скорость сейчас, сглаженная
      }
      d.downloaded = downloaded;
      d.last_progress_at = t;
      changed = true;
    }
    // очередь → загрузка → упаковка → выгрузка у AllDebrid — тоже движение
    if (d.code !== code) {
      d.code = code;
      d.last_progress_at = t;
      changed = true;
    }
    d.sample_at = t;
    const nextProgress = d.size ? Math.min(1, downloaded / d.size) : null;
    if (o.progress !== nextProgress) {
      o.progress = nextProgress;
      changed = true;
    }
    const stallFor = code === 2 || code === 3 ? DL_PACK_STALL : DL_STALL;
    const finishes = d.bps > 0 && d.size > downloaded && (d.size - downloaded) / d.bps <= DL_MAX;
    const why = t - d.last_progress_at > stallFor ? `раздача не качается ${Math.round((t - d.last_progress_at) / MIN)} мин`
      : t - d.started_at > DL_HARD ? "раздача не докачалась за сутки"
      : t - d.started_at > DL_MAX && !finishes ? "раздача качается слишком медленно"
      : null;
    if (why) {
      await nextCandidate(o, why);
      continue;
    }
    if (updateEta(o, getSnap ? getSnap() : null)) changed = true;
    if (changed) save(o);
  }
}

let ticking = false;

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const t = nowS();
    const downloading = [];
    let qSnap = undefined;
    const getSnap = () => (qSnap === undefined ? (qSnap = snapshotQueue()) : qSnap);
    for (const o of [...orders.values()]) {
      switch (o.status) {
        case "proposed":
        case "not_found":
          if (o.expires_at && t > o.expires_at) {
            if (o.from_release) {
              o.status = "cancelled";
              o.error = { stage: "proposed", reason: "не заказали за 7 дней", at: t };
              save(o);
            } else {
              orders.delete(o.id);
              persist();
            }
          }
          break;
        case "waiting_release":
          if (o.waiting_until && t > o.waiting_until) {
            o.status = "cancelled";
            o.error = { stage: "waiting_release", reason: "раздача не появилась за 30 дней", at: t };
            save(o);
          } else if (o.next_check_at && t >= o.next_check_at) {
            o.recheck = true;
            runSearch(o);
          }
          break;
        case "search_failed":
          if (o.retry_at && t >= o.retry_at) runSearch(o);
          break;
        case "downloading":
          downloading.push(o);
          break;
        case "encoding":
          refreshEncoding(o, { snap: getSnap(), forceSave: false });
          break;
        case "parsed":
          if (t - o.created_at > PROPOSED_TTL) {
            orders.delete(o.id);
            persist();
          }
          break;
        default:
          if (FINAL.has(o.status)) {
            if (o.status === "cancelled" && o.drop_after_encode) await maybeDropAfterEncode(o);
            if (t - (o.updated_at || o.created_at) > KEEP_FINAL) {
              orders.delete(o.id);
              persist();
            }
          }
      }
    }
    await pollDownloads(downloading, getSnap);
  } catch (err) {
    console.warn("[orders] фон:", err.message);
  } finally {
    ticking = false;
  }
}

let timer = null;
let removedHooked = false;
function start() {
  if (!removedHooked) {
    removedHooked = true;
    try { require("./hls").events.on("job-removed", ev => { try { onJobRemoved(ev); } catch (e) { console.warn("[orders] job-removed:", e.message); } }); } catch {}
  }
  if (timer || !config.ORDER_TICKER) return;
  timer = setInterval(() => tick(), TICK_MS);
  timer.unref?.();
  try {
    D.tmdbIndex().startBackground();
  } catch (err) {
    console.warn("[orders] индекс TMDB:", err.message);
  }
}
function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  try {
    D.tmdbIndex().stopBackground();
  } catch {
    /* нет */
  }
}

module.exports = {
  OrderError,
  ACTIVE,
  PROTECTED,
  lookup,
  submit,
  answer,
  cancel,
  notify,
  seen,
  get,
  list,
  adminList,
  approve,
  reject,
  choose,
  protectedAdIds,
  limitsFor,
  isOwner,
  roleOf,
  statusText,
  tick,
  start,
  stop,
  _setDeps(d) {
    deps = d ? { ...deps, ...d } : defaultDeps();
  },
  _onJobRemoved: onJobRemoved,
  _reset() {
    orders.clear();
    inflightSearch.clear();
    deps = defaultDeps();
  },
  _orders: orders,
  _wait: id => inflightSearch.get(id) || Promise.resolve()
};

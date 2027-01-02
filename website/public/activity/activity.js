/*
 * Suslik Media в Discord Activity — пульт комнаты голосового канала (docs/DISCORD-ACTIVITY.md).
 * Видео здесь не играет: раздачи тяжёлые (MKV, DTS), их играют приложения. Здесь — что смотрим, кто ведущий,
 * медиатека («Включить в комнате», «Предложить», категории, карточка фильма), голосование и «Рулетка», «Посоветовать фильм» (ИИ),
 * «Следующая серия», «Открыть в приложении», «Пригласить в чат» и статус «Смотрит …» в профиле Discord.
 * Медиатека разбирается тем же model.js, что у ТВ (копия tizen/js/model.js; тест сверяет копии).
 */
(function () {
  'use strict';
  var PART_RETRY_MS = 5000;
  var POSTER_MATCHER_VERSION = 4;
  function parseCustomId(value) {
    if (typeof value !== 'string') return null;
    var match = /^recap:(\d{4})$/.exec(value);
    if (match) return { type: 'recap', year: Number(match[1]) };
    match = /^room:([A-Za-z0-9_-]{4,32})$/.exec(value);
    return match ? { type: 'room', roomId: match[1] } : null;
  }

  // Ключи LibraryPage на ПК: один фильм для всех монтажей, у сериалов учитывается версия.
  var SEASON_NOISE = /(?<![\p{L}\p{N}])(?:\d{1,2}(?:\s*[-–]\s*\d{1,2})?\s*(?:сезон\p{L}*|season\p{L}*)|(?:сезон\p{L}*|season\p{L}*|серии|серия|series|episodes?)\s*\d{1,3}(?:\s*[-–]\s*\d{1,3})?|s\d{1,2}(?:\s*[-–]?\s*[se]\d{1,3})?|complete|полный|полностью|(?:сезон\p{L}*|season\p{L}*|серии|episodes))(?![\p{L}\p{N}])/giu;
  var EDITIONS = [
    ['extended', /(?<![\p{L}\p{N}])(?:extended|ext[\s._-]?cut|расширенн\p{L}*)(?![\p{L}\p{N}])/iu],
    ['directors_cut', /(?<![\p{L}\p{N}])(?:director'?s?[\s._-]?cut|dc|режиссерск\p{L}*)(?![\p{L}\p{N}])/iu],
    ['unrated', /(?<![\p{L}\p{N}])(?:unrated|uncut|без[\s._-]?цензур\p{L}*)(?![\p{L}\p{N}])/iu],
    ['remastered', /(?<![\p{L}\p{N}])(?:remaster(?:ed)?|ремастер\p{L}*)(?![\p{L}\p{N}])/iu],
    ['theatrical', /(?<![\p{L}\p{N}])(?:theatrical|театральн\p{L}*)(?![\p{L}\p{N}])/iu]
  ];
  function acceptedAi(it) {
    var ai = it.m.aiTitle;
    return ai && ai.status === 'accepted' ? ai : null;
  }
  function editionOf(it) {
    var ai = acceptedAi(it);
    var edition = (it.m.meta && it.m.meta.edition) || (ai && ai.edition);
    return EDITIONS.find(function (ed) { return edition ? ed[0] === edition : ed[1].test(it.m.name); });
  }
  function catalogKeys(it, poster) {
    var movie = it.playable.kind === 'movie', collection = model.isCollection(it.playable, it.m);
    var kind = movie ? 'm' : collection ? 'c' : 's';
    var plain = it.baseTitle.toLowerCase().replace(/ё/g, 'е');
    var words = /[^\p{L}\p{N}]+/gu;
    var title = plain.replace(SEASON_NOISE, ' ').replace(words, ' ').trim() || plain.replace(words, ' ').trim();
    if (movie) {
      var ai = acceptedAi(it), year = /(?<!\d)(19\d{2}|20\d{2})(?!\d)/.exec(it.m.name);
      title += '|' + ((it.m.meta && it.m.meta.year) || (ai && ai.base && ai.year) || (year ? year[1] : ''));
    }
    var edition = !movie && editionOf(it), suffix = edition ? '|' + edition[0] : '';
    // Обложка сборника и запасной постер фильма не являются ключами группировки.
    var keys = poster && !collection ? [kind + '|poster|' + poster + suffix] : [];
    keys.push(kind + '|' + title + suffix);
    return keys;
  }
  function catalogTiles(items, posterOf, accept, compare) {
    var list = items.filter(accept);
    list.sort(function (a, b) { return Number(b.m.favorite) - Number(a.m.favorite) || compare(a, b); });
    var byKey = Object.create(null), shown = [];
    for (var idx = 0; idx < list.length; idx++) {
      var it = list[idx];
      if (it.playable.kind === 'none' || !it.m.ready || !it.baseTitle.trim()) { shown.push(it); continue; }
      var poster = posterOf ? posterOf(it) : null;
      var keys = catalogKeys(it, poster);
      var exists = false;
      for (var i = 0; i < keys.length; i++) if (byKey[keys[i]]) { exists = true; break; }
      if (!exists) shown.push(it);
      for (var j = 0; j < keys.length; j++) if (!byKey[keys[j]]) byKey[keys[j]] = true;
    }
    return shown;
  }

  function libraryRoomSig(r) {
    if (!r) return '';
    return [r.id, r.host_id, r.poll ? 1 : 0, r.spin ? 1 : 0,
      (r.candidates || []).map(function (c) { return c.key; }).join('\n')].join('\0');
  }

  // ---- «Мои загрузки»: чистые функции (совпадают с desktop-qt DownloadsModel) ----
  var DOWNLOAD_PLACEHOLDER_RE = /^\s*(?:(?:no[\s._-]*name|unnamed|unknown|magnet(?:\s+\d+)?|torrent|без названия)(?:\.torrent)?|[\da-f]{40}|[\da-f]{64}|[a-z2-7]{32})\s*$/i;
  var DOWNLOAD_RIP_LABELS = { REMUX: 'BDRemux', BLURAY: 'Blu-ray', BDRIP: 'BDRip', WEBDL: 'WEB-DL', WEBRIP: 'WEBRip', HDTV: 'HDTV', DVDRIP: 'DVDRip', CAM: 'CAM / Экранка' };
  var DOWNLOAD_STATE_LABELS = {
    active: 'Загружается',
    searching: 'Поиск сидов',
    queued: 'В очереди',
    finishing: 'Завершение',
    noSeeds: 'Сиды не найдены',
    failed: 'Ошибка загрузки'
  };
  var DOWNLOAD_SUMMARY_ORDER = [
    ['active', 'в загрузке'],
    ['searching', 'в поиске'],
    ['queued', 'в очереди'],
    ['finishing', 'завершается'],
    ['noSeeds', 'без сидов'],
    ['failed', 'с ошибкой']
  ];

  function usableDownloadName(name) {
    if (typeof name !== 'string') return '';
    var trimmed = name.trim();
    return !trimmed || DOWNLOAD_PLACEHOLDER_RE.test(trimmed) ? '' : trimmed;
  }

  function downloadStateOf(d) {
    var code = d && d.statusCode != null && Number.isFinite(Number(d.statusCode)) ? Number(d.statusCode) : -1;
    if (code === 15) return 'noSeeds';
    if (code >= 5) return 'failed';
    if (code === 2 || code === 3) return 'finishing';
    if (code === 1 && d.seeders != null && Number(d.seeders) === 0 && !(Number(d.downloadSpeed) > 0)) return 'searching';
    return code === 1 ? 'active' : 'queued';
  }

  var ruNumFmt = typeof Intl !== 'undefined' && Intl.NumberFormat
    ? new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
    : null;
  function formatDownloadBytes(value) {
    var n = Number(value);
    if (!(n > 0)) return '0';
    var units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'], i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    var text = i === 0 ? String(Math.round(n)) : (ruNumFmt ? ruNumFmt.format(Math.round(n * 10) / 10) : n.toFixed(1));
    return text + ' ' + units[i];
  }

  function downloadsSummary(rows) {
    var parts = [];
    for (var i = 0; i < DOWNLOAD_SUMMARY_ORDER.length; i++) {
      var st = DOWNLOAD_SUMMARY_ORDER[i][0], label = DOWNLOAD_SUMMARY_ORDER[i][1], count = 0;
      for (var j = 0; j < rows.length; j++) if (rows[j].state === st) count++;
      if (count > 0) parts.push(count + ' ' + label);
    }
    return parts.join(' · ');
  }

  function buildDownloadRow(d, opts) {
    opts = opts || {};
    var id = Number(d.id);
    var libItem = opts.libraryItem || null;
    var libName = libItem ? usableDownloadName(libItem.m && libItem.m.name) : '';
    var name = usableDownloadName(d.name) || libName || usableDownloadName(d.submittedName) || usableDownloadName(opts.titleHint) || '';
    if (libName !== name || !name) libItem = null;
    var fallbackItem = !libItem && name && opts.prepareItem ? opts.prepareItem(id, name) : null;
    var item = libItem || fallbackItem;
    var title = item && opts.titleOf ? opts.titleOf(item) : name;
    if (!title) title = name || 'Получаем название…';
    var year = item && opts.yearOf ? String(opts.yearOf(item) || '') : '';
    var release = opts.parseRelease && name ? opts.parseRelease(name) : null;
    var releaseYear = !year && release && release.year ? String(release.year) : year;
    var subParts = [];
    if (releaseYear) subParts.push(releaseYear);
    if (release && release.resolution) subParts.push(release.resolution);
    if (release && release.ripType && DOWNLOAD_RIP_LABELS[release.ripType]) subParts.push(DOWNLOAD_RIP_LABELS[release.ripType]);
    var state = downloadStateOf(d);
    var failed = state === 'failed' || state === 'noSeeds';
    var code = d.statusCode != null && Number.isFinite(Number(d.statusCode)) ? Number(d.statusCode) : -1;
    var size = d.size != null && Number.isFinite(Number(d.size)) ? Number(d.size) : 0;
    var got = d.downloaded != null && Number.isFinite(Number(d.downloaded)) ? Number(d.downloaded) : -1;
    var speed = d.downloadSpeed != null && Number.isFinite(Number(d.downloadSpeed)) ? Number(d.downloadSpeed) : 0;
    var progress = size > 0 && got >= 0 ? Math.max(0, Math.min(1, got / size)) : -1;
    var percent = progress >= 0 ? Math.floor(progress * 100) : -1;
    var minutes = speed > 0 && got >= 0 && size > got ? Math.ceil((size - got) / speed / 60) : 0;
    var bytes = '';
    if (got > 0) bytes = formatDownloadBytes(got);
    if (size > 0) {
      var total = formatDownloadBytes(size);
      bytes = got >= 0 ? (got === 0 ? '0' : bytes) + ' из ' + total : total;
    }
    var canManage = d.canManage !== undefined ? Boolean(d.canManage) : true;
    var ownerKnown = opts.ownerKnown !== undefined ? Boolean(opts.ownerKnown) : true;
    var legacy = Boolean(opts.legacy);
    var busy = Boolean(opts.busy);
    var retrying = Boolean(opts.retrying);
    var stateLabel = DOWNLOAD_STATE_LABELS[retrying ? 'searching' : state] || '';
    var detail = '';
    if (retrying) detail = 'Запрашиваем повторный поиск сидов…';
    else if (state === 'noSeeds') detail = got > 0
      ? 'Передача остановилась. Повторный поиск использует ту же раздачу.'
      : 'У раздачи нет доступных сидов. Можно повторить поиск или выбрать другую раздачу.';
    else if (state === 'failed') detail = typeof d.status === 'string' ? d.status : '';
    else if (state === 'searching') detail = 'Загрузка продолжится, когда появится источник.';
    else if (state === 'active' && speed > 0) {
      detail = formatDownloadBytes(speed) + '/с' + (minutes > 0 ? ' · ≈ ' + minutes + ' мин' : '');
    }
    return {
      id: id,
      item: item,
      title: title,
      name: name,
      year: releaseYear,
      subtitle: subParts.join(' · '),
      state: state,
      stateLabel: stateLabel,
      providerStatus: typeof d.status === 'string' ? d.status : '',
      bytes: bytes,
      progress: progress,
      percent: percent,
      detail: detail,
      failed: failed,
      hasPartial: got > 0,
      canRetry: !legacy && ownerKnown && canManage && failed && code !== 8 && code !== 11,
      canCancel: !legacy,
      canManage: canManage,
      ownerKnown: ownerKnown,
      busy: busy,
      retrying: retrying
    };
  }

  var model;
  if (typeof module !== 'undefined' && module.exports) {
    model = require('./model');
    module.exports = {
      parseCustomId: parseCustomId,
      catalogKeys: catalogKeys,
      catalogTiles: catalogTiles,
      libraryRoomSig: libraryRoomSig,
      usableDownloadName: usableDownloadName,
      downloadStateOf: downloadStateOf,
      formatDownloadBytes: formatDownloadBytes,
      downloadsSummary: downloadsSummary,
      buildDownloadRow: buildDownloadRow,
      fetchCollectionPart: fetchCollectionPart,
      scheduleCollectionPartRetry: scheduleCollectionPartRetry,
      isFreshPosterEntry: isFreshPosterEntry,
      resolveCollectionFallback: resolveCollectionFallback
    };
    return;
  }

  model = window.SM.model;
  var D = window.SMDiscord, SC = window.SM.searchcore;
  var app = document.getElementById('app');
  var CATS = [['all', 'Все'], ['movie', 'Фильмы'], ['series', 'Сериалы'], ['cartoon', 'Мультфильмы'], ['anime', 'Аниме'], ['other', 'Другое']];
  var SORTS = [['new', 'Сначала новые'], ['name', 'По названию (А–Я)'], ['year', 'По году (сначала свежие)'], ['rating', 'По рейтингу']];

  var S = {
    clientId: '', token: '', site: '', me: null, recapLinkId: null, roomLinkId: null,
    room: null, linkedRoom: false, roomVoice: false, rpcVoice: null, offset: 0,
    items: [], shown: [], catalogGroups: {}, playbackGroups: {}, byId: {}, voiceOverIds: {}, legacyDownloads: [],
    libraryRev: 0,
    tab: 'now', query: '', sheet: null, pollMode: 'poll',
    // поиск раздач: mode — 'library' или 'trackers'; server — /api/search, pc — RuTracker и Kinozal с ПК комнаты
    find: { mode: 'library', q: '', asked: '', server: null, serverErr: '', providers: [], pc: {}, busy: 0, notes: {},
      page: 0, filtersOpen: false, f: null },
    stream: null, streamOk: false, pollTimer: 0, retry: 0,
    // приглушение фильма, когда говорят в Discord: настройка аккаунта ({ enabled, level }) и видит ли страница говорящих
    duck: null, duckSaving: false, voiceState: 'off', soundOpen: false,
    // библиотека: категория и сортировка (помнятся в браузере)
    lib: { cat: 'all', sort: 'new' },
    // моя медиатека: категория и сортировка
    mineLib: { cat: 'all', sort: 'new' },
    mineQuery: '',
    // «Посоветовать фильм»: POST /api/search/ai-discovery (Gemini + TMDB, docs/AI-DISCOVERY.md)
    ai: { q: '', asked: '', busy: false, items: null, err: '' }
  };
  try {
    var savedLib = JSON.parse(localStorage.getItem('sm.act.lib') || '{}') || {};
    if (CATS.some(function (c) { return c[0] === savedLib.cat; })) S.lib.cat = savedLib.cat;
    if (SORTS.some(function (c) { return c[0] === savedLib.sort; })) S.lib.sort = savedLib.sort;
  } catch (e) { /* без хранилища */ }
  try {
    var savedMine = JSON.parse(localStorage.getItem('sm.act.mineLib') || '{}') || {};
    if (CATS.some(function (c) { return c[0] === savedMine.cat; })) S.mineLib.cat = savedMine.cat;
    if (SORTS.some(function (c) { return c[0] === savedMine.sort; })) S.mineLib.sort = savedMine.sort;
  } catch (e) { /* без хранилища */ }

  // ---- значки: белые линии, как в приложениях ----
  var ICONS = {
    clock: '<circle cx="12" cy="12" r="9.5"/><path d="M12 6v6l4 2"/>',
    fire: '<path d="M12 2c1 6-4 6-3 11-2-1-2-3-2-4-7 10 5 17 10 10 4-6-2-13-5-17z"/>',
    recap: '<path d="M4 20h16M6 16v-4m6 4V5m6 11V9"/>',
    settings: '<path d="M10 3h4l.6 2.4 2 .9 2.2-1.1 2 3.5-1.7 1.7v2.2l1.7 1.7-2 3.5-2.2-1.1-2 .9L14 20h-4l-.6-2.4-2-.9-2.2 1.1-2-3.5 1.7-1.7v-2.2L3.2 8.7l2-3.5 2.2 1.1 2-.9L10 3z"/><circle cx="12" cy="11.5" r="3"/>',
    play: '<path d="M7 4.5v15l12-7.5z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="6" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/><rect x="14" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/>',
    next: '<path d="M5 5v14l10-7z" fill="currentColor" stroke="none"/><path d="M18.5 5v14"/>',
    devices: '<rect x="2.5" y="4" width="13" height="10" rx="2"/><path d="M6 18h6M9 14v4"/><rect x="17" y="8" width="5" height="11" rx="1.5"/>',
    tv: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>',
    vote: '<rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M8.5 12.2l2.4 2.4 4.8-5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    search: '<circle cx="11" cy="11" r="6.2"/><path d="M20 20l-4.6-4.6"/>',
    crown: '<path d="M4.5 18.5h15"/><path d="M5.5 15.5L4 7.5l4.8 3.6L12 5l3.2 6.1L20 7.5l-1.5 8z"/>',
    users: '<circle cx="9" cy="8" r="3.4"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M15.5 4.8a3.4 3.4 0 010 6.4M17.5 14.3c2 .9 3.5 3 3.5 5.7"/>',
    film: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 4v16M16.5 4v16M3 9h4.5M3 15h4.5M16.5 9H21M16.5 15H21"/>',
    grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
    bookmark: '<path d="M6 3h12v18l-6-4-6 4z"/>',
    download: '<path d="M12 4v11m0 0l-4-4m4 4l4-4"/><path d="M4 17v2a1 1 0 001 1h14a1 1 0 001-1v-2"/>',
    copy: '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.2"/><path d="M15.5 8.5V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7.5a2 2 0 002 2h2.5"/>',
    loading: '<path d="M12 3a9 9 0 109 9"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.6 4 5.8 4 9s-1.4 6.4-4 9c-2.6-2.6-4-5.8-4-9s1.4-6.4 4-9z"/>',
    seeds: '<path d="M12 19V6M6.5 11.5L12 6l5.5 5.5"/>',
    filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    fwd: '<path d="M9 5l7 7-7 7"/>',
    dice: '<rect x="4" y="4" width="16" height="16" rx="3.5"/><circle cx="8.8" cy="8.8" r="1.1" fill="currentColor"/><circle cx="15.2" cy="8.8" r="1.1" fill="currentColor"/><circle cx="12" cy="12" r="1.1" fill="currentColor"/><circle cx="8.8" cy="15.2" r="1.1" fill="currentColor"/><circle cx="15.2" cy="15.2" r="1.1" fill="currentColor"/>',
    sparkles: '<path d="M11 3.5l1.9 5.1 5.1 1.9-5.1 1.9L11 17.5l-1.9-5.1L4 10.5l5.1-1.9z"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
    chat: '<path d="M4.5 5.5h15a1 1 0 011 1v9a1 1 0 01-1 1H10l-4.5 3.5v-3.5h-1a1 1 0 01-1-1v-9a1 1 0 011-1z"/><path d="M8.5 10h7M8.5 13h4.5"/>',
    star: '<path d="M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.6L12 16.7l-5.1 2.7 1-5.6-4.1-4 5.7-.8z" fill="currentColor" stroke="none"/>',
    flag: '<path d="M5.5 21V4.5"/><path d="M5.5 4.5h11.5l-2.4 4 2.4 4H5.5"/>',
    sound: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 010 6M18 6.5a7.5 7.5 0 010 11"/>',
    mute: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>'
  };
  var iconCache = Object.create(null);
  function icon(name) {
    var tpl = iconCache[name];
    if (!tpl) {
      tpl = document.createElement('span');
      tpl.className = 'ico';
      tpl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + ICONS[name] + '</svg>';
      iconCache[name] = tpl;
    }
    return tpl.cloneNode(true);
  }

  var recapLocale = {};
  var recap = SMRecap.create({
    client: 'discord',
    url: function (path) { return path.slice(1); },
    transport: activityFetch,
    icon: icon,
    translate: function (key, fallback) { return recapLocale[key] || fallback; },
    shareLink: function (year, data) {
      var hours = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 }).format(data.totalHours);
      return shareInDiscord({
        message: 'Мой киноархетип ' + year + ' — «' + data.archetype.title + '» (' + hours + ' ч). Посмотри свои итоги!',
        customId: 'recap:' + year,
        linkId: S.recapLinkId
      });
    }
  });

  fetch('activity/ru.json').then(function (res) { return res.ok ? res.json() : {}; })
    .then(function (data) {
      recapLocale = data.recap || {};
      recap.refreshLabels();
    }).catch(function () {});

  var recapEntry = recap.addEntry(h('button', { type: 'button', class: 'tab' }, [icon('recap')]), 'entry');
  var recapSettings = recap.settingsButton();
  recapSettings.replaceChildren(icon('settings'));

  /** Элемент: h('div', { class, text, on: { click } }, [дети]). Текст — только через textContent. */
  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'on') Object.keys(v).forEach(function (ev) { e.addEventListener(ev, v[ev]); });
      else if (k === 'style') e.setAttribute('style', v);
      else e.setAttribute(k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c != null && c !== false) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function btn(cls, iconName, text, onClick, extra) {
    var a = { class: 'btn ' + (cls || ''), type: 'button', on: { click: onClick } };
    if (extra) Object.keys(extra).forEach(function (k) { a[k] = extra[k]; });
    return h('button', a, [iconName ? icon(iconName) : null, text || null]);
  }

  // ---- уведомления ----
  var toastTimer = 0;
  function toast(text, bad) {
    var t = document.getElementById('toast');
    t.textContent = text;
    t.className = 'toast' + (bad ? ' bad' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4200);
  }
  function errText(e) {
    if (!e) return 'Что-то пошло не так.';
    if (typeof e === 'string') return e;
    return e.userMessage || e.message || 'Что-то пошло не так.';
  }

  // ---- сеть: ключ Activity в заголовке (cookie в iframe Discord не живут) ----
  function activityFetch(path, opts = {}, noAuth, retried) {
    var headers = { ...opts.headers };
    if (!noAuth && S.token) headers.Authorization = 'Bearer ' + S.token;
    return fetch(path, { ...opts, headers }).then(function (res) {
      if (res.status === 401 && !noAuth && !retried && !opts.signal?.aborted) {
        return login().then(function () { return activityFetch(path, opts, noAuth, true); });
      }
      return res;
    });
  }
  function api(path, body, noAuth) {
    var opts = { method: body === undefined ? 'GET' : 'POST', headers: SMRecap.headers('discord') };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return activityFetch(path, opts, noAuth).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (!res.ok) { var err = new Error(j.error || ('Ошибка сервера: ' + res.status)); err.userMessage = j.error; err.status = res.status; throw err; }
        return j;
      });
    });
  }

  // Вход просит и rpc.activities.write — статус «Смотрит …» в профиле (presence ниже), и rpc.voice.read — кто говорит
  // в канале (приглушение фильма, voice ниже). Discord не дал (отказ в окне, scope не одобрен) — спрашиваем без
  // rpc.voice.read, потом и без статуса; от чего отказались, больше не просим (помним в браузере).
  var loggingIn = null, PRESENCE_SCOPE = 'rpc.activities.write', VOICE_SCOPE = 'rpc.voice.read';
  function wants(flag) { try { return localStorage.getItem(flag) !== '1'; } catch (e) { return true; } }
  function refuse(flag) { try { localStorage.setItem(flag, '1'); } catch (x) { /* без хранилища */ } }
  function authorize() {
    var tries = [];
    if (D.info.channelId && wants('sm.act.nopresence') && wants('sm.act.novoice')) tries.push({ scopes: ['identify', PRESENCE_SCOPE, VOICE_SCOPE], off: 'sm.act.novoice' });
    if (wants('sm.act.nopresence')) tries.push({ scopes: ['identify', PRESENCE_SCOPE], off: 'sm.act.nopresence' });
    tries.push({ scopes: ['identify'] });
    function attempt(i) {
      return D.authorize(S.clientId, tries[i].scopes).catch(function (e) {
        if (!tries[i].off) throw e;
        // помним только отказ человека в окне (5000); другой сбой (scope не одобрен для приложения) — спросим и в следующий раз
        if (e && e.code === 5000) refuse(tries[i].off);
        return attempt(i + 1);
      });
    }
    return attempt(0);
  }
  // SHARE_LINK ждёт AUTHENTICATE даже при входе только с identify.
  var rpcAuthentication = Promise.resolve();
  function shareInDiscord(opts) {
    return rpcAuthentication.then(function () { return D.shareLink(opts); });
  }
  function authenticateRpc(token, scopes) {
    scopes = scopes || [PRESENCE_SCOPE];
    return D.authenticate(token).then(function () {
      if (scopes.indexOf(PRESENCE_SCOPE) >= 0) presence.ready();
      S.rpcVoice = scopes.indexOf(VOICE_SCOPE) >= 0;
      syncRoomVoice();
    }, function (error) {
      console.warn('Discord отклонил AUTHENTICATE', error.code);
      S.rpcVoice = false;
      syncRoomVoice();
    });
  }
  function syncRoomVoice() {
    if (!S.roomVoice) return;
    if (S.rpcVoice === true) voice.start();
    else if (S.rpcVoice === false) voice.unavailable();
  }
  function login() {
    if (loggingIn) return loggingIn;
    loggingIn = authorize().then(function (a) {
      if (!a || !a.code) throw new Error('Discord не дал войти.');
      return api('api/auth/discord/activity', { code: a.code }, true);
    }, function (e) {
      throw new Error(e && e.code === 5000 ? 'Без разрешения Discord войти нельзя.' : 'Discord не дал войти: ' + errText(e));
    }).then(function (r) {
      S.token = r.token;
      S.site = r.site_url || '';
      S.me = r.user;
      rpcAuthentication = r.discord_token ? authenticateRpc(r.discord_token, r.discord_scopes) : Promise.resolve();
      if (!r.discord_token) { S.rpcVoice = false; syncRoomVoice(); }
      recap.setSession(r);
    }).then(function () { loggingIn = null; }, function (e) { loggingIn = null; throw e; });
    return loggingIn;
  }

  // ---- часы комнаты ----
  function serverNow() { return Date.now() + S.offset; }
  function noteServerTime(t) { if (t > 0) S.offset = t - Date.now(); }
  function roomPos() {
    var st = S.room && S.room.state;
    if (!st) return 0;
    var elapsed = st.playing && !st.waiting ? (serverNow() - st.anchor_server_ms) / 1000 * (st.rate || 1) : 0;
    var duration = S.room.host_duration_ms / 1000;
    var pos = Math.max(0, (st.pos || 0) + elapsed);
    return duration > 0 ? Math.min(pos, duration) : pos;
  }
  function clockText(sec, showHours) {
    sec = Math.floor(sec);
    var hh = Math.floor(sec / 3600), mm = Math.floor(sec % 3600 / 60), ss = sec % 60;
    return (hh || showHours ? hh + ':' : '') + pad2(mm) + ':' + pad2(ss);
  }
  function prettyCode(id) { return /^\d{6}$/.test(id) ? id.slice(0, 3) + '-' + id.slice(3) : id; }
  function isHost() { return !!(S.room && S.me && S.room.host_id === S.me.id); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // ---- медиатека ----
  var libraryInflight = 0, libraryRefreshQueued = false;
  var libraryAppliedRev = 0, libraryRetryTimer = 0;
  function syncOpenSheet() {
    if (pendingSheet && pendingSheet.it && pendingSheet.it.m && !S.byId[pendingSheet.it.m.id]) {
      cancelSheetLoad();
    }
    if (!S.sheet || !S.sheet.it) return;
    var oldId = S.sheet.it.m && S.sheet.it.m.id;
    var fresh = oldId != null ? S.byId[oldId] : null;
    if (fresh) S.sheet.it = fresh;
    else S.sheet = null;
  }
  function renderAfterLibraryRefresh(hadSheet) {
    if (!S.room) return;
    if (hadSheet || S.sheet) {
      render();
      return;
    }
    if (S.tab === 'downloads') return;
    if (S.tab === 'library' && S.find.mode === 'library') {
      var lib = document.getElementById('lib-results');
      if (lib) { replaceGridResults(lib, libResults); return; }
      render();
      return;
    }
    if (S.tab === 'mine') {
      var mine = document.getElementById('mine-results');
      if (mine) { replaceGridResults(mine, mineResults); return; }
      render();
      return;
    }
    var focusId = document.activeElement && document.activeElement.id;
    if (S.tab === 'library' && (focusId === 'q' || focusId === 'aiq')) return;
    if (S.tab === 'poll' && reel && reel.phase === 'spin') return;
    render();
  }
  function flushQueuedLibraryRefresh() {
    if (libraryInflight > 0 || !libraryRefreshQueued) return;
    libraryRefreshQueued = false;
    if (S.room && S.token) refreshLibraryQueued();
  }
  function refreshLibraryQueued() {
    if (!S.room || !S.token) return Promise.resolve();
    if (libraryInflight > 0) {
      libraryRefreshQueued = true;
      return Promise.resolve();
    }
    var hadSheet = Boolean(S.sheet);
    return loadLibrary().then(function () {
      renderAfterLibraryRefresh(hadSheet);
    }, function () {});
  }
  function noteLibraryRev(rev, fromInit) {
    if (typeof rev !== 'number' || !Number.isFinite(rev) || rev <= 0) return;
    if (!fromInit && rev < S.libraryRev) return;
    if (rev === S.libraryRev && (rev === libraryAppliedRev || libraryInflight > 0)) return;
    S.libraryRev = rev;
    refreshLibraryQueued();
  }
  function loadLibrary() {
    // Учитываем ревизию, известную до запроса. Изменения во время запроса требуют повторной загрузки.
    var requestedRev = S.libraryRev;
    clearTimeout(libraryRetryTimer); libraryRetryTimer = 0;
    libraryInflight++;
    function finish() {
      libraryInflight--;
      flushQueuedLibraryRefresh();
      if (libraryInflight > 0 || !S.room || !S.token || S.libraryRev === libraryAppliedRev) return;
      libraryRetryTimer = setTimeout(function () {
        libraryRetryTimer = 0;
        refreshLibraryQueued();
      }, 10000);
    }
    return api('api/library').then(function (j) {
      var parsed = model.parseLibrary(j);
      var vo = {}, legacyDl = [];
      parsed.forEach(function (m) {
        if (model.isVoiceOverOnly(m)) vo[m.id] = true;
        else if (m.mine && !m.ready) legacyDl.push({
          id: m.id, name: m.name, statusCode: m.statusCode, status: m.status, size: m.size, downloaded: m.downloaded
        });
      });
      S.voiceOverIds = vo;
      S.legacyDownloads = legacyDl;
      var list = parsed.filter(function (m) { return m.ready && !vo[m.id]; });
      S.items = model.prepareItems(list);
      S.byId = {};
      S.items.forEach(function (it) {
        if (it.playable.kind !== 'none') S.byId[it.m.id] = it;
        if (it.playable.kind !== 'series' || model.isCollection(it.playable, it.m)) return;
        it.posterType = 'tv';
        var year = model.itemYear(it);
        if (!year) return;
        var qualified = it.posterQueries.map(function (q) {
          return /\(\d{4}\)$/.test(q) ? q : q + ' (' + year + ')';
        });
        it.posterQueries = Array.from(new Set(qualified.concat(it.posterQueries)));
      });
      rebuildLibraryGroups();
      syncOpenSheet();
      syncSearchNotes();
      classifyLibrary();
      downloads.onLibraryUpdated();
      if (!j.stale && requestedRev === S.libraryRev) libraryAppliedRev = requestedRev;
    }).finally(finish);
  }
  function versionsById(groups) {
    var byId = {};
    Object.values(groups).forEach(function (versions) {
      versions.forEach(function (it) { byId[it.m.id] = versions; });
    });
    return byId;
  }
  function rebuildLibraryGroups() {
    var catalog = model.groupVersions(S.items, posters.pathOf, catalogKeys);
    S.shown = catalog.shown;
    S.catalogGroups = versionsById(catalog.versions);
    S.playbackGroups = versionsById(model.groupVersions(S.items, posters.pathOf).versions);
    invalidateLibraryCache();
  }
  function titleOf(it) { return model.tileTitle(it, function (q) { return posters.title(it, q); }); }

  /** Серии и фильмы раздачи по порядку: { file, label (полное), short (S01E05 или название) }. */
  function entriesOf(it) {
    var p = it.playable, name = titleOf(it);
    if (p.kind === 'movie') return [{ file: p.file, label: name, short: '', season: null }];
    if (p.kind !== 'series') return [];
    var out = [];
    p.seasons.forEach(function (s) {
      s.items.forEach(function (e) {
        out.push({
          file: e.file, label: model.episodeLabel(name, s, e), season: s.season, episode: e.episode, title: e.title,
          short: (e.file.meta && e.file.meta.title) || e.title || ((s.season === 0 ? 'Спец.' : 'S' + pad2(s.season)) + 'E' + pad2(e.episode))
        });
      });
    });
    return out;
  }
  function keyOf(it, entry) { return model.watchKey(it.m.id, entry.file); }

  var collectionParts = new Map(), partQueue = [], partRequests = 0, partRender = 0;
  async function fetchCollectionPart(part, request) {
    var match = null, error = null;
    var queries = part.queries.map(function (query) { return { query: query, magnetId: part.magnetId }; });
    if (part.fileQuery) queries.push(part.fileQuery);
    for (var entry of queries) {
      try {
        var data = await request('api/poster?part=1&v=3&q=' + encodeURIComponent(entry.query)
          + (entry.magnetId ? '&magnetId=' + entry.magnetId : ''));
        if (data.poster) {
          if (!match || !data.tid || data.tid !== match.tid) return data;
          var fields = Object.entries(data).filter(function (entry) {
            return entry[1] != null && entry[1] !== '';
          });
          return { ...match, ...Object.fromEntries(fields) };
        }
        if (!match && (data.lookupUnavailable || data.provisional || data.type || data.title || data.title_ru || data.original || data.year || data.runtime)) match = data;
      } catch (e) {
        error = e;
      }
    }
    if (!match && error) throw error;
    return match;
  }
  async function resolveCollectionFallback(item, deps) {
    var candidates = model.collectionFallbackCandidates(item, 3);
    if (!candidates.length) return null;
    for (var i = 0; i < candidates.length; i++) {
      var cached = deps.cachedPart ? deps.cachedPart(candidates[i]) : null;
      if (cached && typeof cached.poster === 'string' && cached.poster.indexOf('/api/poster/img/') === 0) {
        return cached.poster;
      }
    }
    for (var j = 0; j < candidates.length; j++) {
      var data = await deps.loadPart(candidates[j]);
      if (data && typeof data.poster === 'string' && data.poster.indexOf('/api/poster/img/') === 0) {
        return data.poster;
      }
    }
    return null;
  }
  function isFreshPosterEntry(entry, now = Date.now()) {
    if (!entry || !entry.m || (entry.v || 0) < POSTER_MATCHER_VERSION) return false;
    var ttlDays = entry.c ? (entry.p ? 7 : 1) : (entry.p ? 30 : 3);
    return now - entry.at < ttlDays * 864e5;
  }
  function scheduleCollectionPartRetry(part, renderPart, schedule = setTimeout, now = Date.now, delay = PART_RETRY_MS) {
    var retryAt = part.retryAt = now() + delay;
    schedule(function () {
      if (part.provisional && !part.loading && part.retryAt === retryAt) renderPart();
    }, delay);
  }
  function refreshProvisionalParts(magnetId) {
    if (!magnetId) return;
    collectionParts.forEach(function (part) {
      if (part.magnetId === magnetId && part.provisional && !part.loading) {
        part.retryAt = 0;
      }
    });
  }
  function loadCollectionParts() {
    partQueue.splice(0, 3 - partRequests).forEach(function (part) {
      partRequests++;
      part.loading = true;
      fetchCollectionPart(part, api).then(function (data) {
        part.loading = false;
        part.data = data;
        part.provisional = Boolean(data && (data.lookupUnavailable || data.provisional));
        if (part.provisional) scheduleCollectionPartRetry(part, render);
        else part.retryAt = 0;
        if (data && data.poster && !part.provisional && part.magnetId) refreshProvisionalParts(part.magnetId);
        if (!partRender) partRender = setTimeout(function () { partRender = 0; render(); }, 80);
      }).catch(function () {
        part.loading = false;
        collectionParts.delete(part.key);
      }).finally(function () {
        partRequests--;
        loadCollectionParts();
      });
    });
  }
  function collectionPart(it, entry) {
    if (!model.isCollection(it.playable, it.m)) return null;
    var meta = entry.file.meta;
    var isAi = meta && meta.source === 'ai' && meta.posterQueries && meta.posterQueries.length > 0;
    var baseName = entry.file.name || model.basename(entry.file.path);
    var hasLetter = /[a-zа-яё]/i.test(baseName);
    var fileName = hasLetter || !entry.file.path ? baseName : entry.file.path;
    var queries = isAi ? meta.posterQueries : [fileName];
    var magnetId = isAi ? null : it.m.id;
    var fileQuery = isAi ? { query: fileName, magnetId: it.m.id } : null;
    var key = JSON.stringify([it.m.id, magnetId, fileQuery, queries.map(function (query) { return query.toLowerCase(); })]);
    var existing = collectionParts.get(key);
    if (!existing) {
      var part = { key: key, queries: queries, magnetId: magnetId, fileQuery: fileQuery, data: null, provisional: false, retryAt: 0, loading: false };
      collectionParts.set(key, part);
      partQueue.push(part);
      loadCollectionParts();
      return null;
    }
    if (existing.provisional && !existing.loading && Date.now() >= existing.retryAt) {
      existing.retryAt = 0;
      existing.loading = true;
      partQueue.push(existing);
      loadCollectionParts();
    }
    return existing.data;
  }
  function entryTitle(it, entry, part) {
    if (part === undefined) part = collectionPart(it, entry);
    var meta = entry.file.meta;
    if (meta && (meta.source === 'tmdb' || meta.source === 'ai') && meta.title) return meta.title;
    return (part && (part.title_ru || part.original)) || (meta && meta.title) || entry.label;
  }

  function roomMediaName(media) {
    var name = (media && media.name || '').trim();
    return /\.(?:mkv|mp4|m4v|avi|mov|wmv|webm|mpg|mpeg|ts|m2ts|iso|flv|vob)$/i.test(name)
      ? model.cleanTitle(model.basename(name)) : name;
  }

  /** Файл комнаты в медиатеке: раздача, серия, следующая серия. null — такого у нас нет. */
  function resolve(key) {
    if (!key) return null;
    var bar = key.indexOf('|'), it = S.byId[Number(key.slice(0, bar))];
    if (!it) return null;
    var path = key.slice(bar + 1), list = entriesOf(it);
    for (var i = 0; i < list.length; i++) {
      if (list[i].file.path === path) return { it: it, entry: list[i], next: list[i + 1] || null, series: it.playable.kind === 'series' };
    }
    return null;
  }

  // ---- постеры: /api/poster?q= → путь → картинка с ключом (blob) ----
  // Как на ПК (Library::posterPath): запросы плитки по очереди — принятое название ИИ «Original (год)», потом
  // название и имя файла; у первого постера нет — спрашиваем следующий. «Постера нет» помним 3 дня, найденный — 30.
  // Вместе с путём помним сведения TMDB для категорий и сортировки (m): рейтинг, мультфильм ли, язык оригинала, год,
  // оригинальное название, открытый адрес постера (для статуса в Discord) и жанры.
  var posters = (function () {
    // Словари без прототипа: название «constructor» или «toString» иначе находило бы методы Object.prototype
    function dict(o) { var d = Object.create(null); if (o && typeof o === 'object') for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) d[k] = o[k]; return d; }
    var known = dict(), titles = dict(), urls = dict(), waits = dict(), queue = [], active = 0, asking = dict();
    try {
      known = dict(JSON.parse(localStorage.getItem('sm.act.posters') || '{}'));
      titles = dict(JSON.parse(localStorage.getItem('sm.act.titles') || '{}'));
    } catch (e) { /* без хранилища */ }
    // Запись без сведений (m) или от старой версии подбора (v) — спросим заново
    function fresh(q) {
      var k = known[q];
      return isFreshPosterEntry(k) ? k : null;
    }
    var saveTimer = 0;
    function save() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(function () {
        try { localStorage.setItem('sm.act.posters', JSON.stringify(known)); localStorage.setItem('sm.act.titles', JSON.stringify(titles)); } catch (e) { /* без хранилища */ }
      }, 500);
    }
    function queryKey(it, q) {
      var col = model.isCollection(it.playable, it.m);
      var scope = col ? 'col:' + it.m.id + '\0' : '';
      return scope + (it.posterType ? it.posterType + '\0' + q : q);
    }
    function itemKey(it) { return queryKey(it, it.posterQueries.join('\n')); }
    function posterUrl(it, q) {
      var col = model.isCollection(it.playable, it.m);
      return 'api/poster?q=' + encodeURIComponent(q)
        + (col ? '&scope=collection' : (it.posterType ? '&type=' + it.posterType : ''))
        + '&magnetId=' + it.m.id;
    }
    function pathOf(it) {
      // Обложка сборника и запасной постер фильма не участвуют в группировке версий.
      if (model.isCollection(it.playable, it.m)) return null;
      var qs = it.posterQueries;
      for (var i = 0; i < qs.length; i++) { var k = fresh(queryKey(it, qs[i])); if (k && k.p) return k.p; }
      return null;
    }
    function title(it, q) { var key = queryKey(it, q); return fresh(key) ? titles[key] : null; }
    /** Сведения TMDB плитки: {} — постера нет ни по одному запросу, null — ещё не спрашивали. */
    function meta(it) {
      var qs = it.posterQueries || [];
      for (var i = 0; i < qs.length; i++) {
        var k = fresh(queryKey(it, qs[i]));
        if (!k) return null;
        if (k.p) return k.m;
      }
      return {};
    }
    function ask(it, q) {
      var col = model.isCollection(it.playable, it.m);
      var key = queryKey(it, q), k = fresh(key);
      if (k) return Promise.resolve(k.p);
      if (asking[key]) return asking[key];
      asking[key] = api(posterUrl(it, q)).then(function (r) {
        delete asking[key];
        if (!col && it.posterType && r.type && r.type !== it.posterType) return null;
        var p = typeof r.poster === 'string' && r.poster.indexOf('/api/poster/img/') === 0 ? r.poster : null;
        var v = Number(r.matcher_version) || 0;
        if (!r.lookupUnavailable && !r.provisional && v >= POSTER_MATCHER_VERSION) {
          known[key] = { p: p, at: Date.now(), v: v, ...(col ? { c: 1 } : {}), m: p ? {
            r: Number(r.rating) > 0 ? Number(r.rating) : 0, a: r.animation ? 1 : 0, l: typeof r.lang === 'string' ? r.lang : '',
            y: Number(r.year) || 0, o: typeof r.original === 'string' ? r.original : '', t: col ? 'collection' : (r.type === 'tv' ? 'tv' : 'movie'),
            u: typeof r.poster_url === 'string' && r.poster_url.indexOf('https://') === 0 ? r.poster_url : '',
            g: Array.isArray(r.genres) ? r.genres.filter(function (x) { return typeof x === 'string'; }).slice(0, 4) : []
          } : {} };
          titles[key] = p && typeof r.title_ru === 'string' ? r.title_ru.trim() : '';
          save();
        }
        return p;
      }, function (e) { delete asking[key]; throw e; });
      return asking[key];
    }
    // Первый запрос, у которого есть постер; сбой сети — не «постера нет»: в следующий раз спросим снова
    function hitFor(it, i) {
      var qs = it.posterQueries;
      if (i >= qs.length) return Promise.resolve(null);
      return ask(it, qs[i]).then(function (p) { return p ? qs[i] : hitFor(it, i + 1); });
    }
    function blobOf(p) {
      return fetch(p.replace(/^\//, ''), { headers: { Authorization: 'Bearer ' + S.token } }).then(function (res) {
        if (!res.ok) throw new Error('poster');
        return res.blob();
      }).then(function (b) { return URL.createObjectURL(b); });
    }
    function partSpecFor(it, file) {
      var meta = file && file.meta;
      var isAi = meta && meta.source === 'ai' && meta.posterQueries && meta.posterQueries.length > 0;
      var baseName = (file && file.name) || model.basename((file && file.path) || '');
      var hasLetter = /[a-zа-яё]/i.test(baseName);
      var fileName = hasLetter || !(file && file.path) ? baseName : file.path;
      var queries = isAi ? meta.posterQueries : [fileName];
      var magnetId = isAi ? null : it.m.id;
      var fileQuery = isAi ? { query: fileName, magnetId: it.m.id } : null;
      var key = JSON.stringify([it.m.id, magnetId, fileQuery, queries.map(function (query) { return query.toLowerCase(); })]);
      return { key: key, queries: queries, magnetId: magnetId, fileQuery: fileQuery };
    }
    var fallbackInflight = dict();
    function cachedCollectionFallbackPath(it) {
      if (!model.isCollection(it.playable, it.m)) return null;
      var cands = model.collectionFallbackCandidates(it, 3);
      for (var i = 0; i < cands.length; i++) {
        var f = cands[i];
        if (f.meta && typeof f.meta.poster === 'string' && f.meta.poster.indexOf('/api/poster/img/') === 0) return f.meta.poster;
        var existing = collectionParts.get(partSpecFor(it, f).key);
        if (existing && existing.data && typeof existing.data.poster === 'string' && existing.data.poster.indexOf('/api/poster/img/') === 0) {
          return existing.data.poster;
        }
      }
      return null;
    }
    function fetchCollectionFallbackPath(it) {
      var cached = cachedCollectionFallbackPath(it);
      if (cached) return Promise.resolve(cached);
      var fk = 'fb:' + it.m.id;
      if (fallbackInflight[fk]) return fallbackInflight[fk];
      fallbackInflight[fk] = resolveCollectionFallback(it, {
        cachedPart: function (file) {
          var existing = collectionParts.get(partSpecFor(it, file).key);
          return existing ? existing.data : (file.meta && file.meta.poster ? { poster: file.meta.poster } : null);
        },
        loadPart: function (file) {
          var spec = partSpecFor(it, file);
          var existing = collectionParts.get(spec.key);
          if (existing && existing.data && existing.data.poster) return Promise.resolve(existing.data);
          return fetchCollectionPart(spec, api).then(function (data) {
            if (data) {
              var provisional = Boolean(data.lookupUnavailable || data.provisional);
              collectionParts.set(spec.key, Object.assign({}, spec, { data: data, provisional: provisional, retryAt: 0, loading: false }));
            }
            return data;
          }).catch(function () { return null; });
        }
      }).finally(function () { delete fallbackInflight[fk]; });
      return fallbackInflight[fk];
    }
    function load(job) {
      if (job.path) return blobOf(job.path);
      return hitFor(job.it, 0).then(function (q) {
        if (q) return blobOf(known[queryKey(job.it, q)].p);
        if (!model.isCollection(job.it.playable, job.it.m)) return null;
        return fetchCollectionFallbackPath(job.it).then(function (fp) {
          return fp ? blobOf(fp) : null;
        });
      });
    }
    // Не больше 300 картинок в памяти (LRU): давно не использованные освобождаются
    var order = [], LIMIT = 300;
    function touch(key) {
      var idx = order.indexOf(key);
      if (idx >= 0) order.splice(idx, 1);
      order.push(key);
    }
    function remember(key, u) {
      urls[key] = u;
      if (!u) return;
      touch(key);
      while (order.length > LIMIT) { var old = order.shift(); if (urls[old]) URL.revokeObjectURL(urls[old]); delete urls[old]; }
    }
    function done(key, u, failed) {
      if (!failed) remember(key, u);
      (waits[key] || []).forEach(function (w) { if (u && live(w)) w.cb(u); });
      delete waits[key];
      active--;
      pump();
    }
    function pump() {
      while (active < 3 && queue.length) {
        var job = queue.shift();
        active++;
        load(job).then(function (key) { return function (u) { done(key, u, false); }; }(job.key),
          function (key) { return function () { done(key, null, true); }; }(job.key));
      }
    }
    // Ждущий постер: колбэк и элемент, куда он ляжет. Перерисовка снимает старые плитки со страницы — их ожидания
    // выбрасываем при следующем запросе того же постера, а не держим отвязанные элементы до конца загрузки.
    // Элемент только что создан и ещё не вставлен (та же перерисовка) — не трогаем: ему даём секунду
    function live(w) { return !w.el || w.el.isConnected; }
    function stale(w) { return !live(w) && Date.now() - w.at > 1000; }
    function enqueue(job, cb, el) {
      if (urls[job.key] !== undefined) {
        if (urls[job.key]) { touch(job.key); cb(urls[job.key]); }
        return;
      }
      var w = { cb: cb, el: el || null, at: Date.now() };
      if (waits[job.key]) { waits[job.key] = waits[job.key].filter(function (x) { return !stale(x); }); waits[job.key].push(w); return; }
      waits[job.key] = [w];
      queue.push(job);
      pump();
    }
    /** Картинка постера для [it] в [cb] (сразу, если уже есть). */
    function want(it, cb, el) {
      if (it.posterQueries.length) enqueue({ key: itemKey(it), it: it }, cb, el);
    }
    /** Картинка по пути зеркала /api/poster/img/… (постеры подборки ИИ). */
    function img(path, cb, el) {
      if (typeof path === 'string' && path.indexOf('/api/poster/img/') === 0) enqueue({ key: 'img:' + path, path: path }, cb, el);
    }

    // Сведения для всей медиатеки — в фоне, по два запроса (как Library.classifyAnimation на ПК): без них не работают
    // «Мультфильмы», «Аниме» и сортировка по рейтингу. [onChange] — пачкой, не чаще раза в 0,8 с.
    var cq = [], cActive = 0, cSeen = {}, cTimer = 0, cChange = null;
    function classify(list, onChange) {
      cChange = onChange;
      list.forEach(function (it) {
        var key = itemKey(it);
        if (!it.posterQueries.length || cSeen[key] || meta(it) !== null) return;
        cSeen[key] = 1;
        cq.push(it);
      });
      cPump();
    }
    function cDone() {
      cActive--;
      if (!cTimer) cTimer = setTimeout(function () { cTimer = 0; if (cChange) cChange(); }, 800);
      cPump();
    }
    function cPump() {
      while (cActive < 2 && cq.length) {
        var it = cq.shift();
        cActive++;
        hitFor(it, 0).then(cDone, cDone);
      }
    }
    function pendingMeta() { return cq.length + cActive; }

    // Карточка фильма: запрос один на наведение и открытие, результат остаётся в кеше.
    var det = dict();
    function details(it) {
      var key = itemKey(it);
      if (!it.posterQueries.length) return Promise.resolve(null);
      if (!det[key]) {
        det[key] = hitFor(it, 0).then(function (q) {
          if (!q) return null;
          return api(posterUrl(it, q) + '&hero=1').then(function (r) {
            return !it.posterType || r.type === it.posterType ? r : null;
          });
        }).catch(function () { delete det[key]; return null; });
      }
      return det[key];
    }
    return { pathOf: pathOf, want: want, img: img, title: title, meta: meta, classify: classify, pendingMeta: pendingMeta, details: details };
  })();

  var posterObserver = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      var el = entry.target, job = el._posterJob;
      posterObserver.unobserve(el);
      if (!job) return;
      delete el._posterJob;
      applyPoster(el, job.it, job.asBg);
    });
  }, { rootMargin: '320px 320px' }) : null;

  function clearPosterObservers(container) {
    if (!posterObserver) return;
    container.querySelectorAll('.poster').forEach(function (el) {
      if (!el._posterJob) return;
      posterObserver.unobserve(el);
      delete el._posterJob;
    });
  }

  function applyPoster(el, it, asBg) {
    var ownerId = String(it.m.id);
    if (el.dataset.posterOwnerId !== ownerId) {
      el.dataset.posterOwnerId = ownerId;
      el.style.backgroundImage = '';
      if (!asBg) el.classList.remove('has-image');
    }
    posters.want(it, function (u) {
      if (el.dataset.posterOwnerId !== ownerId || !u) return;
      el.style.backgroundImage = 'url("' + u + '")';
      if (!asBg) el.classList.add('has-image');
    }, el);
  }

  function posterInto(el, it, asBg, lazy) {
    if (!it) return;
    if (lazy && posterObserver) {
      el._posterJob = { it: it, asBg: !!asBg };
      posterObserver.observe(el);
      return;
    }
    applyPoster(el, it, asBg);
  }

  // ---- статус в Discord («Смотрит …» в профиле и в голосовом канале): SET_ACTIVITY ----
  // Нужен вход с rpc.activities.write и commands.authenticate токеном Discord (сервер отдаёт его только для этого).
  // Шлём только когда статус изменился, не чаще раза в 1,5 с; живой таймер Discord ведёт сам по timestamps.start.
  // Discord не принял — пробуем без картинки, потом как «Играет» (старые клиенты знают только этот тип).
  var presence = (function () {
    var ready = false, last = '', timer = 0, type = 3, withImage = true;
    function setReady() { ready = true; last = ''; update(); }
    function cut(t) { t = String(t || '').trim(); if (t.length > 128) t = t.slice(0, 127) + '…'; return t.length >= 2 ? t : t + '  '; }
    function build() {
      var r = S.room, f = r.file, info = f ? resolve(f.key) : null, people = (r.watchers || []).length || 1;
      var a = { type: type, instance: true };
      if (!f) {
        a.details = r.spin ? 'Крутят рулетку' : r.poll ? 'Голосуют за фильм' : 'Выбирают фильм';
        a.state = 'В комнате: ' + people + ' чел.';
        return a;
      }
      var part = info && collectionPart(info.it, info.entry);
      var collection = info && model.isCollection(info.it.playable, info.it.m);
      var title = info ? collection ? entryTitle(info.it, info.entry, part) : titleOf(info.it) : roomMediaName(f) || 'Фильм';
      var year = collection ? part && part.year : info ? model.itemYear(info.it) : null;
      var st = r.state || {}, playing = st.playing && !st.waiting, ep = info && info.series && !collection ? info.entry.short : '';
      a.details = cut(title + (year && title.indexOf(String(year)) < 0 ? ' (' + year + ')' : ''));
      if (playing) {
        a.state = cut(ep || 'Смотрим вместе · ' + people + ' чел.');
        // секунды: с какого момента (на часах этого компьютера) фильм шёл бы с нуля
        a.timestamps = { start: Math.floor((st.anchor_server_ms - S.offset - (st.pos || 0) * 1000 / (st.rate || 1)) / 1000) };
      } else {
        a.state = cut((ep ? ep + ' · ' : '') + (st.waiting ? 'Ждём загрузку · ' : 'На паузе · ') + clockText(roomPos()));
      }
      var mt = info ? posters.meta(info.it) : null;
      if (withImage && mt && mt.u) a.assets = { large_image: mt.u, large_text: cut(title) };
      return a;
    }
    function send() {
      timer = 0;
      if (!ready || !S.room) return;
      var a = build(), k = JSON.stringify(a);
      if (k === last) return;
      last = k;
      D.setActivity(a).catch(function () {
        if (withImage && a.assets) withImage = false;
        else if (type !== 0) type = 0;
        else return;
        last = '';
        update();
      });
    }
    function update() { if (ready && !timer) timer = setTimeout(send, 1500); }
    return { ready: setReady, update: update };
  })();

  // ---- приглушение: кто говорит в канале (SPEAKING_START / SPEAKING_STOP) → сервер ----
  // Страница ничего не глушит сама: только сообщает серверу, он сводит пульты канала и рассылает плеерам
  // voice_changed. Пока человек говорит, повторяем «говорит» раз в 5 с: так сервер не держит запись вечно,
  // если пульт закрыли посреди фразы. Кто и когда говорил, страница не хранит.
  // События одного человека уходят строго по очереди: два запроса подряд («говорит», сразу «замолчал») по разным
  // соединениям могли прийти на сервер наоборот — и фильм оставался приглушённым до следующей фразы.
  var voice = (function () {
    var started = false, talking = {}, queue = {}, retryStop = {}, syncedStop = {}; // discord id -> таймер повтора / очередь / повтор stop
    function clearRetry(id) {
      if (retryStop[id]) { clearTimeout(retryStop[id]); delete retryStop[id]; }
    }
    function isServerTalking(id) {
      var list = S.room && S.room.voice && S.room.voice.talking;
      return Array.isArray(list) && list.indexOf('u_' + id) >= 0;
    }
    function scheduleStopRetry(userId, roomId, attempt) {
      if (attempt >= 3 || talking[userId] || !S.room || S.room.id !== roomId || !S.roomVoice || !S.token) return;
      clearRetry(userId);
      retryStop[userId] = setTimeout(function () {
        delete retryStop[userId];
        if (!talking[userId] && S.room && S.room.id === roomId && S.roomVoice && S.token) {
          send(userId, false, attempt + 1);
        }
      }, 1000 * (attempt + 1));
    }
    function send(userId, speaking, attempt) {
      if (!S.room || !S.roomVoice || !S.token) return;
      attempt = attempt || 0;
      if (speaking) { clearRetry(userId); delete syncedStop[userId]; }
      var roomId = S.room.id, body = { user_id: userId, speaking: speaking };
      var prev = queue[userId] || Promise.resolve();
      var next = prev.then(function () {
        return api('api/activity/rooms/' + roomId + '/speaking', body).catch(function (e) {
          if (e && e.status === 403 && S.room && S.room.id === roomId) {
            return refreshRoom().then(function () {
              if (!S.room || S.room.id !== roomId || !S.roomVoice || !S.token) return;
              return api('api/activity/rooms/' + roomId + '/speaking', body).catch(function () {
                if (!speaking) scheduleStopRetry(userId, roomId, attempt);
              });
            }, function () {
              if (!speaking) scheduleStopRetry(userId, roomId, attempt);
            });
          }
          if (!speaking && (!e || (e.status !== 400 && e.status !== 401 && e.status !== 404))) {
            scheduleStopRetry(userId, roomId, attempt);
          }
        });
      });
      queue[userId] = next;
      next.then(function () { if (queue[userId] === next) delete queue[userId]; });
    }
    function idOf(d) {
      var id = d && (d.user_id || (d.user && d.user.id));
      if (!id || !/^\d{5,25}$/.test(String(id))) return null;
      if (d.channel_id && D.info.channelId && String(d.channel_id) !== String(D.info.channelId)) return null;
      return String(id);
    }
    function onStart(d) {
      if (!S.roomVoice) return;
      var id = idOf(d);
      if (!id || talking[id]) return;
      clearRetry(id);
      delete syncedStop[id];
      talking[id] = setInterval(function () { send(id, true); }, 5000);
      send(id, true);
    }
    function onStop(d) {
      var id = idOf(d);
      if (!id) return;
      var wasTalking = Boolean(talking[id]);
      if (wasTalking) {
        clearInterval(talking[id]);
        delete talking[id];
      }
      if (wasTalking || isServerTalking(id)) send(id, false);
    }
    // Если мы единственный пульт в комнате и подписаны на голос, сверяем talking с сервером:
    // зависший говорящий (после обрыва HTTP speaking=false или ухода другого пульта) снимается сам.
    function sync() {
      var list = S.room && S.room.voice && Array.isArray(S.room.voice.talking) ? S.room.voice.talking : [];
      Object.keys(syncedStop).forEach(function (id) {
        if (list.indexOf('u_' + id) < 0) delete syncedStop[id];
      });
      if (!S.room || !S.roomVoice || !S.token || S.voiceState !== 'on' || !S.me) return;
      if (!Array.isArray(S.room.watchers) || S.room.watchers.length !== 1 || S.room.watchers[0].id !== S.me.id) return;
      for (var i = 0; i < list.length; i++) {
        var uid = list[i];
        if (typeof uid !== 'string' || !/^u_\d{5,25}$/.test(uid)) continue;
        var id = uid.slice(2);
        if (!talking[id] && !queue[id] && !retryStop[id] && !syncedStop[id]) {
          syncedStop[id] = true;
          send(id, false);
        }
      }
    }
    function start() {
      if (started || !D.info.channelId) return;
      started = true;
      var args = { channel_id: D.info.channelId };
      Promise.all([D.subscribe('SPEAKING_START', args, onStart), D.subscribe('SPEAKING_STOP', args, onStop)]).then(function () {
        S.voiceState = 'on';
        sync();
        render();
      }, function () {
        started = false;
        S.voiceState = 'failed';
        render();
      });
    }
    function unavailable() { if (!started) { S.voiceState = 'denied'; render(); } }
    function clear() {
      Object.keys(talking).forEach(function (id) { clearInterval(talking[id]); delete talking[id]; });
      Object.keys(retryStop).forEach(function (id) { clearTimeout(retryStop[id]); delete retryStop[id]; });
      syncedStop = {};
    }
    function takeTalking() {
      var ids = Object.keys(talking);
      clear();
      return ids;
    }
    return { start: start, unavailable: unavailable, clear: clear, takeTalking: takeTalking, sync: sync };
  })();

  function loadDuck() {
    return api('api/activity/voice-duck').then(function (r) { S.duck = r.voice_duck || null; }, function () { /* без меню */ });
  }
  function saveDuck(next) {
    var prev = S.duck;
    S.duck = next;
    S.duckSaving = true;
    render();
    api('api/activity/voice-duck', next).then(function (r) { S.duck = r.voice_duck || next; }, function (e) {
      S.duck = prev;
      toast(errText(e), true);
    }).then(function () { S.duckSaving = false; render(); });
  }

  // ---- категории и сортировка медиатеки (как на ПК: LibraryView.itemCategory) ----
  var ANIME_RE = /anime|аниме|anilibria|\[(?:horriblesubs|erai-raws|subsplease|judas)\]/i;
  // То же правило, что у сайта и ПК (website/classify.js): название раздачи, плюс жанр «Анимация» по TMDB
  var CARTOON_RE = /мульт(?!сериал)|анимаци|\bcartoons?\b|\banimation\b|\bPixar\b|\bDreamWorks\b|\bDisney\b/i;
  function categoryOf(it) {
    var text = it.m.name + ' ' + it.baseTitle, mt = posters.meta(it) || {};
    if (mt.a && mt.l === 'ja') return 'anime';
    if (!(mt.a && mt.l) && ANIME_RE.test(text)) return 'anime';
    if (CARTOON_RE.test(text) || mt.a) return 'cartoon';
    if (model.isCollection(it.playable, it.m)) return 'movie';
    return it.playable.kind === 'none' ? 'other' : it.playable.kind;
  }
  var CAT_LABEL = { movie: 'Фильм', series: 'Сериал', cartoon: 'Мультфильм', anime: 'Аниме', other: 'Другое' };
  function typeLabel(it) {
    if (model.isCollection(it.playable, it.m)) return 'Сборник';
    var c = categoryOf(it);
    if (c === 'cartoon' && it.playable.kind === 'series') return 'Мультсериал';
    return CAT_LABEL[c];
  }
  function yearOf(it) { var y = model.itemYear(it); if (y) return y; var mt = posters.meta(it); return mt && mt.y || 0; }
  function ratingOf(it) { var mt = posters.meta(it); return mt && mt.r || 0; }
  function setLib(k, v) {
    S.lib[k] = v;
    try { localStorage.setItem('sm.act.lib', JSON.stringify(S.lib)); } catch (e) { /* без хранилища */ }
    render();
  }
  function setMineLib(k, v) {
    S.mineLib[k] = v;
    try { localStorage.setItem('sm.act.mineLib', JSON.stringify(S.mineLib)); } catch (e) { /* без хранилища */ }
    render();
  }
  var ruCollator = typeof Intl !== 'undefined' && Intl.Collator ? new Intl.Collator('ru') : null;
  var libVersion = 0, libCache = { all: null, mine: null };
  function invalidateLibraryCache() {
    libVersion++;
    libCache.all = null;
    libCache.mine = null;
  }
  /** Плитки библиотеки после поиска, категории и сортировки. */
  function libraryList(mineOnly) {
    var q = (mineOnly ? S.mineQuery : S.query).trim(),
        cat = mineOnly ? S.mineLib.cat : S.lib.cat,
        sort = mineOnly ? S.mineLib.sort : S.lib.sort;
    var slot = mineOnly ? 'mine' : 'all';
    var cached = libCache[slot];
    if (cached && cached.ver === libVersion && cached.q === q && cached.cat === cat && cached.sort === sort) {
      return cached.list;
    }
    var cmp = sort === 'name' ? function (a, b) {
          var ta = titleOf(a), tb = titleOf(b);
          return ruCollator ? ruCollator.compare(ta, tb) : ta.localeCompare(tb, 'ru');
        }
      : sort === 'year' ? function (a, b) { return yearOf(b) - yearOf(a); }
      : sort === 'rating' ? function (a, b) { return ratingOf(b) - ratingOf(a); }
      : function () { return 0; };
    var list = catalogTiles(S.items, posters.pathOf, function (it) {
      return (!mineOnly || it.m.mine) && (!q || model.matchesLibrarySearch(it, titleOf(it), q)) &&
        (cat === 'all' || categoryOf(it) === cat);
    }, cmp);
    libCache[slot] = { ver: libVersion, q: q, cat: cat, sort: sort, list: list };
    return list;
  }
  /** Сведения TMDB нужны всей медиатеке (категории, рейтинг): спрашиваем в фоне, по готовности — перерисовка. */
  function classifyLibrary() {
    posters.classify(S.items, function () {
      rebuildLibraryGroups();
      presence.update();
      // Пришли жанры и рейтинг: перерисовать только плитки, поле поиска и фокус в нём не трогаем
      var mine = document.getElementById('mine-results'), lib = document.getElementById('lib-results');
      if (mine) replaceGridResults(mine, mineResults);
      if (lib) replaceGridResults(lib, libResults);
      var fresh = document.getElementById('library-fresh');
      if (fresh) {
        var updated = viewFresh();
        clearPosterObservers(fresh);
        if (updated) {
          var scroll = fresh.querySelector('.rail').scrollLeft;
          fresh.replaceWith(updated);
          updated.querySelector('.rail').scrollLeft = scroll;
        } else fresh.remove();
      }
    });
  }
  function randomFrom(list, not) {
    var pool = list.length > 1 && not ? list.filter(function (it) { return it !== not; }) : list;
    return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
  }
  /** «Случайный фильм»: из того, что видно в библиотеке или моей медиатеке (поиск и категория). */
  function rollRandom(not, mineOnly) {
    var list = libraryList(mineOnly).filter(function (it) { return it.playable.kind !== 'none'; });
    if (!list.length) {
      toast(mineOnly ? 'В вашей медиатеке нечего выбрать: смените категорию или поиск.' : 'В библиотеке нечего выбрать: смените категорию или поиск.', true);
      return;
    }
    openSheet(randomFrom(list, not), { random: true, mine: !!mineOnly });
  }

  // ---- поток событий комнаты (с переходом на опрос, если прокси Discord держит поток) ----
  function roomPath(id, suffix, query) {
    var qs = [];
    if (S.linkedRoom) qs.push('invite=1');
    if (query) qs.push(query);
    return 'api/activity/rooms/' + encodeURIComponent(id) + (suffix || '') + (qs.length ? '?' + qs.join('&') : '');
  }
  var streamFallbackTimer = 0, streamRetryTimer = 0;
  function startStream() {
    if (S.stream) S.stream.abort();
    clearTimeout(streamFallbackTimer); streamFallbackTimer = 0;
    clearTimeout(streamRetryTimer); streamRetryTimer = 0;
    if (!S.room) { S.stream = null; return; } // комнату закрыли, пока ждали переподключения
    var ctrl = new AbortController(), id = S.room.id, gotData = false;
    S.stream = ctrl;
    streamFallbackTimer = setTimeout(function () { streamFallbackTimer = 0; if (!gotData && S.stream === ctrl && S.room) startPolling(); }, 7000);
    fetch(roomPath(id, '/events'), { headers: { Authorization: 'Bearer ' + S.token }, signal: ctrl.signal })
      .then(function (res) {
        if (res.status === 404) {
          if (S.stream === ctrl) roomClosed();
          return;
        }
        if (res.status === 401) return login().then(function () { throw new Error('relogin'); });
        if (!res.ok || !res.body) throw new Error('stream ' + res.status);
        var reader = res.body.getReader(), dec = new TextDecoder(), buf = '';
        function read() {
          return reader.read().then(function (r) {
            if (r.done) return;
            buf += dec.decode(r.value, { stream: true });
            var i;
            while ((i = buf.indexOf('\n')) >= 0) {
              var line = buf.slice(0, i).trim();
              buf = buf.slice(i + 1);
              if (line.indexOf('data:') !== 0) continue;
              if (!gotData) { gotData = true; S.retry = 0; stopPolling(); }
              try { onEvent(JSON.parse(line.slice(5))); } catch (e) { /* не JSON */ }
            }
            return read();
          });
        }
        return read();
      })
      .catch(function () { /* оборвалось: ниже переподключимся */ })
      .then(function () {
        clearTimeout(streamFallbackTimer); streamFallbackTimer = 0;
        if (S.stream !== ctrl || ctrl.signal.aborted) return;
        startPolling();
        S.retry = Math.min(S.retry + 1, 6);
        streamRetryTimer = setTimeout(function () { streamRetryTimer = 0; if (S.stream === ctrl) startStream(); }, 1000 * Math.pow(2, S.retry - 1));
      });
  }
  function startPolling() {
    if (S.pollTimer) return;
    S.pollTimer = setInterval(refreshRoom, 3000);
    refreshRoom();
  }
  function stopPolling() { clearInterval(S.pollTimer); S.pollTimer = 0; }
  var refreshing = null;
  function refreshRoom() {
    if (!S.room) return Promise.resolve();
    if (refreshing) return refreshing;
    var id = S.room.id;
    var fg = Boolean(S.pollTimer) && typeof document !== 'undefined' && !document.hidden;
    refreshing = api(roomPath(id, '', fg ? 'fg=1' : '')).then(function (r) {
      if (S.room && S.room.id === id) {
        noteServerTime(r.server_time);
        setRoom(r.room);
        noteLibraryRev(r.library_rev, false);
      }
    }, function (e) {
      if (e.status === 404 && S.room && S.room.id === id) roomClosed();
    }).then(function () { refreshing = null; });
    return refreshing;
  }
  function reopenRoom(event) {
    var button = event.currentTarget;
    button.disabled = true;
    openChannelRoom().catch(function (e) {
      toast(errText(e), true);
      button.disabled = false;
    });
  }
  function linkedVoiceButton(label, style) {
    if (!D.info.channelId) return null;
    var button = btn(style, 'play', label, reopenRoom, { hidden: true });
    api('api/activity/voice-context?channel_id=' + encodeURIComponent(D.info.channelId)).then(function (r) {
      button.hidden = r.in_voice === false;
    }, function () { /* Проверка контекста недоступна. */ });
    return button;
  }
  // Комнату закрыл ведущий: поток и опрос стоят, на экране — «Комната закрыта»
  function roomClosed() {
    if (S.stream) S.stream.abort();
    S.stream = null; // запланированное переподключение сверяет S.stream со своим потоком и не запустится
    stopPolling();
    stopRoomTimers();
    downloads.stop();
    S.room = null;
    S.libraryRev = 0;
    libraryAppliedRev = 0;
    S.roomVoice = false;
    S.soundOpen = false;
    voice.clear();
    S.sheet = null;
    cancelSheetLoad();
    S.closed = true;
    S.tab = 'now';
    render();
  }
  function closeRoomNow() {
    S.closeAsk = false;
    api('api/activity/rooms/' + S.room.id + '/close', {}).then(roomClosed, function (e) { toast(errText(e), true); render(); });
  }
  function renderClosed() {
    var linked = S.linkedRoom;
    var create = linked ? linkedVoiceButton('Создать новую комнату', 'lamp small')
      : btn('lamp small', 'play', 'Открыть новую комнату', reopenRoom);
    app.replaceChildren(
      h('div', { class: 'top' }, [h('div', { class: 'brand' }, [h('span', { class: 'brand-mark' }), h('span', { text: 'Вместе' })])]),
      h('div', { class: 'page' }, [h('div', { class: 'panel' }, [
        h('h1', { class: 'h', text: linked ? 'Киновечер уже закончился' : 'Комната закрыта' }),
        linked ? null : h('div', { class: 'muted', text: 'Ведущий закрыл комнату: код больше не работает, список фильмов сброшен.' }),
        create ? h('div', { class: 'row', style: 'margin-top:12px' }, [create]) : null
      ])])
    );
  }

  var memberRefresh = 0;
  function onEvent(msg) {
    switch (msg.event) {
      case 'init':
        noteServerTime(msg.server_time);
        setRoom(msg.room);
        noteLibraryRev(msg.library_rev, true);
        break;
      case 'library_changed':
        noteLibraryRev(msg.rev, false);
        break;
      case 'state_changed': if (msg.data) { noteServerTime(msg.data.state && msg.data.state.server_time); setRoom(msg.data); } break;
      case 'member_joined':
      case 'member_left':
        clearTimeout(memberRefresh);
        memberRefresh = setTimeout(refreshRoom, 300);
        break;
      case 'room_closed':
        roomClosed();
        break;
      case 'spin_cancelled':
        // Ведущий остановил барабан: свой снимок барабана убираем сразу (обычный итог тоже приходит со spin: null,
        // но тогда барабан доигрывает до ends_at сам)
        if (reel) { clearTimeout(reel.timer); reel = null; }
        if (S.room) S.room.spin = null;
        toast('Ведущий остановил рулетку.');
        render();
        break;
      case 'watch_activity':
        if (S.room) {
          S.room.watch_activity = msg.data;
          if ((S.tab !== 'library' && S.tab !== 'mine' && S.tab !== 'downloads') || S.sheet) render();
        }
        break;
      case 'voice_changed':
        if (S.room && msg.data) {
          S.room.voice = msg.data;
          voice.sync();
        }
        break;
      case 'activity_changed': {
        var d = msg.data || {}, wasPoll = !!(S.room && S.room.poll), wasSpin = !!(S.room && S.room.spin);
        ['watchers', 'candidates', 'poll', 'spin', 'host_id', 'host_name', 'host_duration_ms', 'voice'].forEach(function (k) { if (k in d) S.room[k] = d[k]; });
        voice.sync();
        // голосование или рулетка началась — карточка выбора у всех
        if ((!wasPoll && S.room.poll) || (!wasSpin && S.room.spin)) { S.tab = 'poll'; S.sheet = null; }
        render();
        break;
      }
      case 'poll_result': {
        var p = msg.data || {};
        // Барабан уже крутится у нас: победителя он покажет сам, в момент остановки (и потом переведёт на «Сейчас»)
        if (p.roulette && reel && reel.key === p.key) break;
        if (p.key) {
          var info = resolve(p.key);
          toast((p.roulette ? 'Рулетка выбрала «' : 'Победил «') + (info ? entryTitle(info.it, info.entry) : roomMediaName(p) || 'фильм') + '» — включаем в комнате.');
          S.tab = 'now';
        } else toast(p.roulette ? 'Рулетка не выбрала фильм.' : 'Никто не проголосовал: фильм не сменился.');
        render();
        break;
      }
    }
  }

  function setRoom(room) {
    if (!room || !room.id) return;
    var prevRoom = S.room;
    var prevKey = prevRoom && prevRoom.file ? prevRoom.file.key : null;
    if (room.state && room.state.server_time) noteServerTime(room.state.server_time);
    S.room = room;
    voice.sync();
    var key = room.file ? room.file.key : null;
    var switched = false;
    if (key && key !== prevKey && prevKey !== null && (S.tab === 'library' || S.tab === 'mine') && !isHost()) {
      S.tab = 'now';
      switched = true;
    }
    if (!switched && prevRoom && !S.sheet && (S.tab === 'library' || S.tab === 'mine' || S.tab === 'downloads') &&
        libraryRoomSig(prevRoom) === libraryRoomSig(room)) {
      presence.update();
      return;
    }
    render();
  }

  // ---- действия ----
  function action(body) {
    return api('api/rooms/' + S.room.id + '/action', body).then(function (r) { if (r.room) setRoom(r.room); }, function (e) { toast(errText(e), true); });
  }
  function roomFilePayload(it, entry, forSuggest) {
    var name = entryTitle(it, entry);
    var file = { key: keyOf(it, entry), name: name, ad_id: it.m.id };
    var ai = it.m.aiTitle;
    var cid = canonicalOf(it) || (ai && ai.status === 'accepted' && ai.canonicalId ? ai.canonicalId : null);
    if (cid) file.canonical_id = cid;
    if (ai && ai.status === 'accepted' && ai.edition) file.edition = ai.edition;
    if (forSuggest) {
      var y = model.itemYear(it);
      if (y) file.year = y;
      if (ai && ai.status === 'accepted' && ai.original) file.original = ai.original;
    }
    var grp = groupOf(it);
    if (isMovie(it) && (cid || grp.length > 1)) {
      file.variants = grp.map(function (v) {
        var e = entriesOf(v)[0];
        return e ? { key: keyOf(v, e), label: model.versionLine(v) || v.m.name } : null;
      }).filter(Boolean);
    } else if (!isMovie(it) && !model.isCollection(it.playable, it.m) && entry && entry.season != null && entry.episode != null && grp.length > 1) {
      var vars = grp.map(function (v) {
        var e = entriesOf(v).find(function (x) { return x.season === entry.season && x.episode === entry.episode; });
        return e ? { key: keyOf(v, e), label: model.versionLine(v) || v.m.name } : null;
      }).filter(Boolean);
      if (vars.length > 1) file.variants = vars;
    }
    return file;
  }
  function putEntry(it, entry) {
    S.sheet = null;
    S.tab = 'now';
    var file = roomFilePayload(it, entry, false);
    return action({ type: 'change_file', file: file }).then(function () {
      toast('«' + file.name + '» — в комнате. Откройте его в приложении.');
    });
  }
  /** Все раздачи этого фильма (другие релизы, озвучки): одна плитка, один вариант в списке. */
  function groupOf(it) { return S.playbackGroups[it.m.id] || [it]; }
  function catalogGroupOf(it) { return S.catalogGroups[it.m.id] || [it]; }
  function onShelf(it) { return catalogGroupOf(it).some(function (v) { return v.m.mine; }); }
  function isMovie(it) { return it.playable.kind === 'movie'; }
  /** Канонический id фильма/сериала: от ИИ сервера (по всей группе раздач), иначе для фильма m:<название>_<год>:<версия монтажа>. */
  function canonicalOf(it) {
    var grp = groupOf(it), i, ai;
    for (i = 0; i < grp.length; i++) { ai = grp[i].m.aiTitle; if (ai && ai.status === 'accepted' && ai.canonicalId) return ai.canonicalId; }
    if (!isMovie(it)) return null;
    var y = model.itemYear(it);
    if (!y) return null;
    ai = it.m.aiTitle;
    var ed = ai && ai.status === 'accepted' && ai.edition ? ai.edition : 'default';
    return 'm:' + model.titleKey(it.baseTitle).replace(/\s+/g, '_') + '_' + y + ':' + ed;
  }
  /** Этот фильм (любой его релиз) уже в списке предложений? Сериалы — по файлу: у каждой серии свой вариант. */
  function inCandidates(it, key) {
    var cands = S.room.candidates || [];
    if (!cands.length) return false;
    if (!isMovie(it)) return cands.some(function (c) { return c.key === key; });
    var ids = {}, cid = canonicalOf(it);
    groupOf(it).forEach(function (v) { ids[v.m.id] = true; });
    return cands.some(function (c) { return ids[Number(c.key.split('|')[0])] || (cid && c.canonical_id === cid); });
  }
  function suggest(it, entry) {
    var key = keyOf(it, entry);
    if (inCandidates(it, key)) { toast('«' + entryTitle(it, entry) + '» уже в списке.'); return; }
    var file = roomFilePayload(it, entry, true);
    api('api/activity/rooms/' + S.room.id + '/suggest', { file: file })
      .then(function () { toast('Предложено: «' + file.name + '»'); }, function (e) { toast(errText(e), true); });
  }
  function roomCall(path, body) {
    return api('api/activity/rooms/' + S.room.id + '/' + path, body || {}).catch(function (e) { toast(errText(e), true); });
  }
  function openInApp() {
    if (!S.site) { toast('Сервер не знает свой адрес: ведущему нужно задать ACTIVITY_SITE_URL.', true); return; }
    var url = S.site + '/join/' + encodeURIComponent(S.room.id);
    D.openExternal(url).catch(function () { toast('Откройте в браузере: ' + url); });
  }
  // В iframe Discord navigator.clipboard закрыт (нет allow="clipboard-write"), поэтому сначала старый
  // execCommand('copy') — он работает по нажатию и в iframe; не вышло — clipboard; совсем никак — код в подсказке
  function copyText(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    if (ok) return Promise.resolve();
    try { return navigator.clipboard.writeText(text); } catch (e) { return Promise.reject(e); }
  }
  function showInviteLink(customId) {
    var url = 'https://discord.com/activities/' + encodeURIComponent(S.clientId) + '?custom_id=' + encodeURIComponent(customId);
    var field = h('input', { class: 'invite-url', type: 'text', readonly: true, 'aria-label': 'Ссылка на киновечер', value: url });
    var status = h('p', { class: 'muted', role: 'status', text: 'Вставьте ссылку в чат или ЛС Discord.' });
    var dialog = h('dialog', { class: 'sheet invite-dialog', 'aria-labelledby': 'invite-heading' }, [
      h('div', { class: 'sheet-head' }, [
        h('h2', { id: 'invite-heading', text: 'Приглашение в комнату' })
      ]),
      status,
      field,
      h('div', { class: 'row' }, [
        btn('lamp small', 'copy', 'Скопировать ссылку', function () {
          copyText(url).then(function () {
            status.textContent = 'Ссылка скопирована. Вставьте её в чат или ЛС Discord.';
          }, function () {
            field.focus();
            field.select();
            status.textContent = 'Скопируйте выделенную ссылку и вставьте её в чат или ЛС Discord.';
          });
        }),
        btn('small', null, 'Закрыть', function () { dialog.close(); })
      ])
    ]);
    dialog.addEventListener('close', function () { dialog.remove(); });
    document.body.appendChild(dialog);
    dialog.showModal();
  }
  function inviteInChat(event) {
    var button = event.currentTarget;
    var customId = 'room:' + S.room.id;
    var file = S.room.file, info = file && resolve(file.key);
    var film = info ? model.isCollection(info.it.playable, info.it.m) ? entryTitle(info.it, info.entry) : titleOf(info.it) : roomMediaName(file);
    button.disabled = true;
    shareInDiscord({
      message: film ? 'Смотрим «' + film + '» вместе. Присоединяйся!' : 'Присоединяйся к киновечеру в Suslik Media!',
      customId: customId,
      linkId: S.roomLinkId
    }).then(function (r) {
      if (r.success) toast('Приглашение отправлено.');
    }, function () {
      showInviteLink(customId);
    }).finally(function () { button.disabled = false; });
  }
  function copyCode() {
    var code = prettyCode(S.room.id);
    copyText(code).then(function () { toast('Код скопирован: ' + code); },
      function () { toast('Скопировать не дал Discord. Код комнаты: ' + code); });
  }


  // ---- отрисовка ----
  var navigation = {
    now: ['film', 'Смотреть вместе', 'Комната'],
    library: ['search', 'Поиск', 'Поиск'],
    mine: ['bookmark', 'Моя медиатека', 'Мои'],
    downloads: ['download', 'Мои загрузки', 'Загрузки'],
    poll: ['vote', 'Голосование', 'Опрос']
  };

  function render() {
    clearGridObservers();
    syncReel();
    if (!S.room && !S.closed) return;
    clearPosterObservers(app);
    if (!S.room) { renderClosed(); return; }
    downloads.setActive(S.tab === 'downloads');
    var activeTab = app.querySelector('.tabs .tab.on');
    var sectionChanged = activeTab && activeTab.dataset.section !== S.tab;
    if (sectionChanged) S.soundOpen = false;
    var focusedSection = document.activeElement?.dataset.section;
    var title = S.tab === 'now' ? 'Совместный просмотр' : S.tab === 'poll' ? 'Выбор фильма' : navigation[S.tab][1];
    var code = prettyCode(S.room.id);
    var sidebar = h('aside', { class: 'activity-sidebar' }, [
      h('div', { class: 'brand' }, [h('span', { class: 'brand-mark' }), h('span', { text: 'Suslik Media' })]),
      tabs()
    ]);
    var top = h('header', { class: 'workspace-header' }, [
      h('h1', { id: 'workspace-title', text: title }),
      h('div', { class: 'top-room-actions' }, [
        viewSoundControl(),
        recapSettings,
        h('button', { class: 'code-pill', type: 'button', title: 'Скопировать код комнаты',
          'aria-label': 'Скопировать код комнаты ' + code, on: { click: copyCode } },
          [icon('tv'), h('small', { text: 'Код комнаты' }), h('b', { text: code })])
      ])
    ]);
    var page = h('main', { class: 'page', 'aria-labelledby': 'workspace-title' });
    if (S.tab === 'library') page.appendChild(viewLibrary());
    else if (S.tab === 'mine') page.appendChild(viewMine());
    else if (S.tab === 'downloads') page.appendChild(viewDownloads());
    else if (S.tab === 'poll') page.appendChild(viewPoll());
    else page.appendChild(viewNow());
    var focusId = document.activeElement && document.activeElement.id, focusSearch = focusId === 'q' || focusId === 'mine-q' || focusId === 'aiq';
    var caret = focusSearch ? document.activeElement.selectionStart : 0;
    var oldSheet = app.querySelector('.sheet');
    var railScroll = app.querySelector('#library-fresh .rail')?.scrollLeft || 0;
    app.replaceChildren(h('div', { class: 'activity-shell' }, [
      sidebar, h('div', { class: 'activity-workspace' }, [top, page])
    ]));
    var rail = page.querySelector('#library-fresh .rail');
    if (rail && railScroll) rail.scrollLeft = railScroll;
    if (sectionChanged) window.scrollTo(0, 0);
    if (focusedSection) sidebar.querySelector('[data-section="' + focusedSection + '"]')?.focus({ preventScroll: true });
    if (S.sheet) {
      var overlay = viewSheet();
      app.appendChild(overlay);
      if (oldSheet) overlay.querySelector('.sheet').scrollTop = oldSheet.scrollTop;
    }
    if (focusSearch) { var q = document.getElementById(focusId); if (q) { q.focus(); q.setSelectionRange(caret, caret); } }
    presence.update();
    if (reel && reel.phase === 'spin' && !spinning) {
      spinning = true;
      requestAnimationFrame(function f() { if (reelFrame()) requestAnimationFrame(f); else spinning = false; });
    }
  }
  var spinning = false;

  function tabs() {
    var n = S.room.candidates ? S.room.candidates.length : 0;
    function tab(id, badge, stateLabel, stateIcon) {
      var item = navigation[id], label = stateLabel || item[1];
      return h('button', { class: 'tab' + (S.tab === id ? ' on' : ''), type: 'button', 'data-section': id,
        'aria-label': label + (badge && badge !== '!' ? ' · ' + badge : ''), 'aria-pressed': String(S.tab === id),
        on: { click: function () { if (S.tab !== id) { S.tab = id; render(); } } } },
        [
          icon(stateIcon || item[0]),
          h('span', { class: 'tab-long', text: label }),
          h('span', { class: 'tab-short', text: stateLabel || item[2] }),
          badge ? h('span', { class: 'badge', text: String(badge) }) : null
        ]);
    }
    var roulette = S.room.spin || reel;
    var dlCount = downloads.count();
    return h('nav', { class: 'tabs', 'aria-label': 'Разделы Suslik Media' }, [
      tab('now'),
      tab('library'),
      tab('mine'),
      tab('downloads', dlCount || 0),
      tab('poll', S.room.poll || roulette ? '!' : n, roulette ? 'Рулетка' : S.room.poll ? 'Голосуем' : null, roulette ? 'dice' : null),
      recapEntry
    ]);
  }

  function timeline(r, host) {
    var duration = Math.floor(r.host_duration_ms / 1000);
    var showHours = duration >= 3600;
    var clock = h('span', { class: 'clock', id: 'clock', text: clockText(roomPos(), showHours) });
    function seek(pos) { action({ type: 'seek', pos: Math.max(0, pos) }); }
    if (!(duration > 0)) {
      return h('div', { class: 'timeline' }, [
        clock,
        host ? btn('small', null, '−10 с', function () { seek(roomPos() - 10); }) : null,
        host ? btn('small', null, '+10 с', function () { seek(roomPos() + 10); }) : null
      ]);
    }
    var slider = h('input', { id: 'seek', type: 'range', min: 0, max: duration, value: Math.floor(roomPos()),
      disabled: !host, 'aria-label': 'Позиция просмотра в комнате', on: {
        input: function () { clock.textContent = clockText(Number(slider.value), showHours); },
        change: function () { if (host) seek(Number(slider.value)); }
      } });
    return h('div', { class: 'timeline' }, [clock, slider, h('span', { text: clockText(duration) })]);
  }

  function goSearch(mode) {
    S.tab = 'library';
    S.find.mode = mode;
    if (mode === 'trackers' && !S.find.q) S.find.q = S.query;
    render();
  }

  function watchViewers(key, candidate) {
    var activity = S.room && S.room.watch_activity;
    if (!key || !activity) return [];
    var file = candidate ? (activity.candidates || []).find(function (x) { return x.key === key; }) : activity.current;
    return file && file.key === key && Array.isArray(file.viewers) ? file.viewers : [];
  }

  function watchStats(viewer) {
    if (!viewer || (!viewer.watched && !viewer.score)) return null;
    return h('span', { class: 'watch-stats' }, [
      viewer.watched ? h('span', { class: 'watched-mark' }, [icon('check'), 'Уже смотрел(а)']) : null,
      viewer.score ? h('span', { class: 'viewer-score', title: 'Оценка ' + viewer.score + ' из 10' },
        [icon('star'), String(viewer.score)]) : null
    ]);
  }

  function watchNotes(key) {
    var notes = watchViewers(key, true).map(function (viewer) {
      var stats = watchStats(viewer);
      return stats ? h('span', { class: 'watch-note' }, [h('bdi', { text: viewer.name }), stats]) : null;
    }).filter(Boolean);
    return notes.length ? h('span', { class: 'watch-notes' }, notes) : null;
  }

  function viewNow() {
    var r = S.room, f = r.file, info = f ? resolve(f.key) : null, host = isHost();
    var hostName = (r.host_name || '').trim();
    var card = h('section', { class: 'panel room-hero', 'aria-labelledby': 'room-film' });
    if (f) {
      var bg = h('div', { class: 'now-bg' });
      if (info) posterInto(bg, info.it, true);
      var collection = info && model.isCollection(info.it.playable, info.it.m);
      var st = r.state || {};
      var waiting = st.waiting, playing = st.playing && !waiting;
      var loaders = (r.members || []).filter(function (m) { return m.buffering; }).map(function (m) { return m.name; });
      var status = waiting ? 'Ждём: грузится у ' + (loaders.join(', ') || 'кого-то') : playing ? 'Идёт' : 'На паузе';
      card.classList.add('showing');
      var scene = h('div', { class: 'scene' }, [
        bg,
        h('div', { class: 'scene-top' }, [
          h('span', { class: 'status' }, [h('span', { class: 'dot' + (playing ? ' live' : waiting ? ' wait' : '') }), status]),
          host ? btn('small scene-clear', 'close', 'Убрать фильм', function (e) {
            var b = e.currentTarget;
            b.disabled = true;
            action({ type: 'change_file', file: null }).finally(function () { b.disabled = false; });
          }, { title: 'Убрать текущий фильм и закрыть плееры у всех' }) : null
        ]),
        h('div', { class: 'now-label' }, [icon('film'), 'Сейчас в комнате']),
        h('h2', { id: 'room-film', class: 'now-title', text: info ? collection ? entryTitle(info.it, info.entry) : titleOf(info.it) : roomMediaName(f) || 'Фильм' }),
        info && info.series && !collection ? h('div', { class: 'now-sub', text: info.entry.short }) : null,
        !info ? h('div', { class: 'now-sub', text: 'Этого файла нет в медиатеке сервера.' }) : null
      ]);
      var body = h('div', { class: 'controls' }, [
        timeline(r, host),
        h('div', { class: 'row actions' }, [
          host ? btn('lamp', playing || waiting ? 'pause' : 'play', playing || waiting ? 'Пауза у всех' : 'Продолжить у всех', function () {
            action({ type: playing || waiting ? 'pause' : 'play', pos: roomPos() });
          }) : null,
          host && info && info.next ? btn('', 'next', 'Далее · ' + info.next.short, function () { putEntry(info.it, info.next); }, { title: 'Следующая серия' }) : null,
          btn(host ? '' : 'lamp', 'devices', 'Открыть в приложении', openInApp)
        ]),
        h('div', { class: 'small muted', text: host
          ? 'Вы ведущий: фильм, пауза и перемотка — у вас. Видео идёт в приложении Suslik Media.'
          : 'Фильм выбирает ведущий' + (hostName ? ' — ' + hostName : '') + '. Видео идёт в приложении Suslik Media, оно само встанет на место комнаты.' })
      ]);
      card.appendChild(scene);
      card.appendChild(body);
    } else {
      card.classList.add('room-hero-empty');
      card.appendChild(h('div', { class: 'now' }, [
        h('div', { class: 'room-art', 'aria-hidden': 'true' }, [h('span', { class: 'room-art-icon' }, [icon('play')])]),
        h('div', { class: 'now-body' }, [
          h('div', { class: 'now-label' }, [icon('film'), 'Сейчас в комнате']),
          h('h2', { id: 'room-film', class: 'now-title', text: 'Фильм ещё не выбран' }),
          h('div', { class: 'now-sub', text: host
            ? 'Включите фильм из медиатеки или соберите варианты для голосования.'
            : (hostName ? 'Ведущий — ' + hostName + '. ' : '') + 'Предложите фильм из медиатеки для голосования.' }),
          h('div', { class: 'row room-hero-actions' }, [
            btn('lamp', 'grid', host ? 'Выбрать в медиатеке' : 'Предложить фильм', function () { goSearch('library'); }),
            btn('', 'dice', 'Случайный фильм', function () { rollRandom(); }),
            btn('', 'sparkles', 'Посоветовать фильм', function () { goSearch('ai'); }),
            S.linkedRoom ? btn('', 'devices', 'Открыть в приложении', openInApp) : null
          ])
        ])
      ]));
    }
    var main = f ? [] : [card];
    if (f) main.push(h('div', { class: 'row shortcuts' }, [
      btn('small', 'search', 'Поиск', function () { goSearch('library'); }),
      btn('small', 'sparkles', 'Советы ИИ', function () { goSearch('ai'); })
    ]));
    if (r.poll || r.spin) {
      main.push(h('div', { class: 'panel' }, [h('div', { class: 'row' }, [
        icon(r.spin ? 'dice' : 'vote'), h('b', { text: r.spin ? 'Крутится рулетка' : 'Идёт голосование' }),
        r.poll ? h('span', { class: 'timer', id: 'timer', text: pollLeft() }) : null,
        h('div', { class: 'spacer' }),
        host && r.poll ? finishButton(r.poll) : null,
        btn('blue small', null, r.spin ? 'Смотреть' : 'Голосовать', function () { S.tab = 'poll'; render(); })
      ])]));
    }
    if (!f) main.push(viewFresh());
    var content = h('div', { class: 'room-main' }, main);

    var side = h('div', { class: 'panel room-side' }, [
      h('div', { class: 'now-label', text: 'Код комнаты' }),
      h('div', { class: 'row' }, [h('div', { class: 'tv-code', text: prettyCode(r.id) }),
        btn('small', 'copy', null, copyCode, { title: 'Скопировать код', 'aria-label': 'Скопировать код' })]),
      h('div', { class: 'small muted', text: 'Для входа с ТВ, ПК или телефона' }),
      h('div', { class: 'row room-invite' }, [
        btn('small', 'chat', 'Пригласить в чат', inviteInChat)]),
      viewPeople()
    ]);
    var sidebar = h('aside', { class: 'room-sidebar', 'aria-label': 'Комната и участники' }, [side]);
    var choices = (r.candidates || []).map(function (candidate) {
      var entry = resolve(candidate.key), mini = h('span', { class: 'mini' });
      if (entry) posterInto(mini, entry.it, true);
      return h('button', { class: 'cand', type: 'button', on: { click: showPoll } }, [
        mini, h('span', { class: 'cbody' }, [h('b', { text: entry ? entryTitle(entry.it, entry.entry) : roomMediaName(candidate) || 'Фильм' }),
          h('span', { class: 'small muted', text: candidate.by_name }), watchNotes(candidate.key)])
      ]);
    });
    function showPoll() { S.tab = 'poll'; render(); }
    content.appendChild(h('section', { class: 'next-up', 'aria-labelledby': 'next-up-title' }, [
      h('h2', { class: 'h', id: 'next-up-title', text: 'Что смотрим дальше?' }),
      choices.length ? h('div', { class: 'choices' }, choices)
        : btn('', 'plus', 'Предложить фильм', function () { goSearch('library'); })
    ]));
    return f ? h('div', { class: 'grid2 room-playing-layout' }, [card, sidebar, content])
      : h('div', { class: 'grid2' }, [content, sidebar]);
  }

  function viewPeople() {
    var r = S.room, byId = new Map(), list = [];
    var viewers = new Map(watchViewers(r.file?.key).map(function (viewer) { return [viewer.id, viewer]; }));
    function person(id, name, avatar) {
      if (!byId.has(id)) {
        var entry = { id: id, name: name, avatar: avatar, player: false, buffering: false };
        byId.set(id, entry);
        list.push(entry);
      }
      return byId.get(id);
    }
    (r.watchers || []).forEach(function (w) { person(w.id, w.name, w.avatar); });
    (r.members || []).forEach(function (m) {
      var p = person(m.id, m.name, m.avatar);
      p.player = true;
      if (m.buffering) p.buffering = true;
    });
    var host = isHost();
    function giveHost(p) {
      // roomCall при ошибке сам показывает тост и отдаёт undefined
      roomCall('host', { user_id: p.id }).then(function (r) { if (r) toast('Ведущий — ' + p.name + '.'); });
    }
    var rows = list.map(function (p) {
      var avatarUrl = p.avatar && /^https:\/\/cdn\.discordapp\.com\//.test(p.avatar) ? p.avatar : '';
      var av = h('div', { class: 'avatar', 'aria-hidden': 'true', text: avatarUrl ? '' : (p.name || '?').slice(0, 1).toUpperCase() });
      if (avatarUrl) av.style.backgroundImage = 'url("' + avatarUrl + '")';
      // Ведущему — передать комнату любому, кто сейчас в ней (кроме себя)
      var canGive = host && S.me && p.id !== S.me.id && p.id !== r.host_id;
      var role = p.id === r.host_id ? h('span', { class: 'tag lamp' }, [icon('crown'), 'Ведущий']) : null;
      var state = p.buffering ? h('span', { class: 'tag lamp', text: 'Грузится' })
        : p.player ? h('span', { class: 'tag watching', text: 'Смотрит' }) : null;
      return h('div', { class: 'person' }, [
        av,
        h('div', { class: 'person-info' }, [
          h('div', { class: 'person-name', title: p.name || 'Участник' }, [
            h('bdi', { text: p.name || 'Участник' }),
            S.me && p.id === S.me.id ? h('span', { class: 'person-self', text: ' · вы' }) : null
          ]),
          role || state ? h('div', { class: 'person-state' }, [role, state]) : null,
          watchStats(viewers.get(p.id))
        ]),
        canGive ? btn('icon small host-transfer', 'crown', null, function () { giveHost(p); },
          { title: 'Сделать ведущим', 'aria-label': 'Сделать ведущим: ' + p.name }) : null
      ]);
    });
    // «Закрыть комнату» — в два нажатия (диалоги Discord не открывает): первое нажатие просит подтвердить 4 секунды
    var closeBtn = null;
    if (host) {
      closeBtn = S.closeAsk
        ? btn('small', 'close', 'Точно закрыть комнату?', closeRoomNow, { title: 'Код перестанет работать, у всех участников комната закроется' })
        : btn('small', 'close', 'Закрыть комнату', function () {
            S.closeAsk = true;
            render();
            setTimeout(function () { if (S.closeAsk) { S.closeAsk = false; render(); } }, 4000);
          }, { title: 'Код перестанет работать, у всех участников комната закроется' });
    }
    return h('div', { class: 'participants' }, [
      h('div', { class: 'h' }, ['Участники · ' + list.length]),
      rows.length ? h('div', { class: 'people' }, rows) : h('div', { class: 'muted', text: 'Пока никого.' }),
      closeBtn ? h('div', { class: 'row room-close' }, [closeBtn]) : null
    ]);
  }

  // Меню «Приглушение»: своя настройка аккаунта, действует на свои ПК и телефон в комнате канала
  function viewSoundControl() {
    var panel = viewDuck();
    if (!panel) return null;
    panel.hidden = !S.soundOpen;
    var toggle = h('button', { type: 'button', class: 'btn small sound-toggle', title: 'Настройки звука',
      'aria-label': 'Настройки звука', 'aria-controls': panel.id, 'aria-expanded': String(S.soundOpen),
      on: { click: function () {
        S.soundOpen = !S.soundOpen;
        panel.hidden = !S.soundOpen;
        toggle.setAttribute('aria-expanded', String(S.soundOpen));
      } }
    }, [icon('sound'), h('span', { text: 'Звук' })]);
    return h('div', { class: 'sound-control' }, [toggle, panel]);
  }

  function duckText(v) { return v === 100 ? 'тишина' : v === 0 ? 'не тише' : 'тише на ' + v + ' %'; }
  function delayText(ms) { return ms === 0 ? 'сразу' : (ms / 1000).toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' с'; }
  /** Ползунок настройки: подпись меняется на ходу, сохраняется, когда отпустили. */
  function duckSlider(d, opts) {
    var label = h('span', { class: 'duck-value', text: opts.text(d[opts.key]) });
    var range = h('input', { type: 'range', min: String(opts.min), max: String(opts.max), step: String(opts.step), value: String(d[opts.key]),
      class: 'duck-range', 'aria-label': opts.aria, disabled: !d.enabled || S.duckSaving,
      on: {
        input: function (e) { label.textContent = opts.text(Number(e.target.value)); },
        change: function (e) { var next = duckCopy(d); next[opts.key] = Number(e.target.value); saveDuck(next); }
      } });
    return h('div', { class: 'duck-field' + (d.enabled ? '' : ' muted') }, [
      h('div', { class: 'small muted', text: opts.title }),
      h('div', { class: 'row duck-row' }, [range, label])
    ]);
  }
  function duckCopy(d) { return { enabled: d.enabled, level: d.level, min_ms: d.min_ms == null ? 400 : d.min_ms }; }
  function viewDuck() {
    var d = S.duck;
    if (!S.roomVoice || !d || !S.me || !/^u_\d+$/.test(S.me.id)) return null;
    d = duckCopy(d);
    var note = S.voiceState === 'denied' ? 'Discord не разрешил этой странице видеть, кто говорит: с вашего пульта речь не учитывается. Приглушение работает, если Activity открыта у кого-то ещё в канале.'
      : S.voiceState === 'failed' ? 'Discord не прислал, кто говорит: с вашего пульта речь не учитывается.'
      : 'Пока кто-то в канале говорит, фильм у вас на ПК и телефоне становится тише. Ваш собственный голос ваш фильм не глушит. Работает, пока Activity открыта хотя бы у одного в канале.';
    return h('section', { class: 'panel sound-panel', id: 'sound-panel', 'aria-labelledby': 'sound-title' }, [
      h('h2', { class: 'h', id: 'sound-title', text: 'Приглушение' }),
      check(d.enabled, 'Приглушать фильм, когда говорят в Discord', function (on) { var next = duckCopy(d); next.enabled = on; saveDuck(next); }),
      duckSlider(d, { key: 'level', min: 0, max: 100, step: 10, title: 'Насколько тише', aria: 'Насколько тише', text: duckText }),
      duckSlider(d, { key: 'min_ms', min: 0, max: 2000, step: 100, title: 'Глушить, если говорят дольше', aria: 'Глушить, если говорят дольше',
        text: delayText }),
      h('div', { class: 'small muted', style: 'margin-top:10px', text: note })
    ]);
  }

  // ---- поиск раздач на трекерах (docs/DISCORD-ACTIVITY.md, «Поиск раздач») ----
  // Серверные трекеры — обычный /api/search; RuTracker — у ПК комнаты (его cookie): сервер пересылает запрос в поток
  // комнаты, ПК отвечает. Добавленная раздача ждёт AllDebrid, потом «Включить в комнате» или «Предложить».
  function btihOf(magnet) { var m = /btih:([0-9a-z]+)/i.exec(magnet || ''); return m ? m[1].toLowerCase() : ''; }
  // Фильтры поиска помнятся в браузере (как на ПК): пресет, качество, тип, сортировка, сиды, RU, выключенные трекеры
  var FILTER_KEY = 'sm.act.find';
  var FILTER_DEFAULT = { preset: 'ALL', resolution: '', kind: 'video', sort: 'DEFAULT', onlySeeded: false, onlyRu: false, refine: '', off: [] };
  function filters() {
    var F = S.find;
    if (!F.f) {
      var saved = {};
      try { saved = JSON.parse(localStorage.getItem(FILTER_KEY) || '{}') || {}; } catch (e) { /* без хранилища */ }
      F.f = {};
      Object.keys(FILTER_DEFAULT).forEach(function (k) { F.f[k] = k in saved && typeof saved[k] === typeof FILTER_DEFAULT[k] ? saved[k] : FILTER_DEFAULT[k]; });
      if (!Array.isArray(F.f.off)) F.f.off = [];
    }
    return F.f;
  }
  function setFilter(k, v) {
    filters()[k] = v;
    S.find.page = 0;
    try { localStorage.setItem(FILTER_KEY, JSON.stringify(S.find.f)); } catch (e) { /* без хранилища */ }
    render();
  }
  var PC_TRACKERS = [
    { id: 'rutracker', label: 'RuTracker', source: 'RuTracker (ПК)' },
    { id: 'kinozal', label: 'Kinozal', source: 'Kinozal (ПК)' }
  ];
  function pcTrackerInfo(id) {
    return PC_TRACKERS.find(function (t) { return t.id === id; }) || PC_TRACKERS[0];
  }
  function trackerOn(name) { return filters().off.indexOf(name) < 0; }
  function toggleTracker(name) {
    var off = filters().off.slice(), i = off.indexOf(name);
    if (i >= 0) off.splice(i, 1); else off.push(name);
    setFilter('off', off);
  }

  function pcRequest(roomId, tracker, action, body, isCurrent) {
    var roomPath = 'api/activity/rooms/' + roomId + '/';
    function waitForResult(r, retries) {
      if (!r.pending || (isCurrent && !isCurrent())) return r;
      return new Promise(function (resolve) { setTimeout(resolve, 3000); }).then(function () {
        if (isCurrent && !isCurrent()) return r;
        return api(roomPath + 'pc-search/' + encodeURIComponent(r.pending)).then(function (next) {
          return waitForResult(next, 0);
        }, function (e) {
          if (retries < 3 && (!e.status || e.status === 429 || e.status >= 500)) return waitForResult(r, retries + 1);
          if (action === 'add' && (!e.status || e.status === 404 || e.status === 429 || e.status >= 500)) {
            throw new Error('Не удалось получить результат. Проверьте раздел «Загрузки» перед повтором.');
          }
          throw e;
        });
      });
    }
    return api(roomPath + tracker + '/' + action, { ...body, deferred: true }).then(function (r) {
      return waitForResult(r, 0);
    });
  }

  function searchTrackers() {
    var F = S.find, q = F.q.trim();
    if (q.length < 2) { toast('Введите хотя бы два символа.', true); return; }
    var gen = ++F.busy, cleaned = SC.cleanQuery(q) || q, roomId = S.room.id;
    function current() { return gen === F.busy && S.room && S.room.id === roomId; }
    F.asked = q; F.server = null; F.serverErr = ''; F.notes = {}; F.page = 0;
    F.pc = {};
    PC_TRACKERS.forEach(function (t) {
      F.pc[t.id] = trackerOn(t.source) ? { wait: true } : { off: true };
    });
    render();
    api('api/search?q=' + encodeURIComponent(cleaned)).then(function (r) {
      if (gen !== F.busy) return;
      F.server = (Array.isArray(r.results) ? r.results : []).map(function (x) {
        var hit = SC.toHit(x);
        if (!hit) return null;
        hit.uid = 's:' + x.id;
        hit.sources = Array.isArray(x.sources) && x.sources.length ? x.sources : [String(x.provider || '').split(' · ')[0]];
        return hit;
      }).filter(Boolean);
      F.providers = Array.isArray(r.providers) ? r.providers : [];
      render();
    }, function (e) { if (gen !== F.busy) return; F.server = []; F.serverErr = errText(e); render(); });
    PC_TRACKERS.forEach(function (t) {
      if (!current() || F.pc[t.id].off) return;
      pcRequest(roomId, t.id, 'search', { query: cleaned }, current).then(function (r) {
        if (!current()) return;
        F.pc[t.id] = r.ok ? { hits: (r.hits || []).map(function (x, i) {
          var hit = SC.toHit({ id: 'p_' + t.id + '_' + i, title: x.title, size: x.size, seeders: x.seeders, leechers: x.leechers, ru: true, kind: x.kind,
            provider: t.source, date: x.date, magnet: x.magnet });
          hit.uid = 'p:' + t.id + ':' + (x.topic_id || btihOf(x.magnet) || i);
          hit.pc = r.pc; hit.pcTracker = t.id; hit.topic_id = x.topic_id; hit.sources = [t.source];
          hit.source = t.label + ' · ПК ' + (r.pc && r.pc.name || '');
          return hit;
        }), pc: r.pc } : { error: r.error || 'ПК не ответил.' };
        render();
      }, function (e) { if (!current()) return; F.pc[t.id] = { error: errText(e) }; render(); });
    });
  }
  /** Раздачи после фильтров: RuTracker и Kinozal с ПК (если сервер не нашёл ту же) и сервер; выключенные трекеры — мимо. */
  function trackerHits() {
    var F = S.find, f = filters(), all = [], seen = {};
    (F.server || []).forEach(function (h) { var b = btihOf(h.magnet); if (b) seen[b] = 1; });
    PC_TRACKERS.forEach(function (t) {
      var st = F.pc && F.pc[t.id];
      if (st && st.hits) st.hits.forEach(function (h) {
        var b = btihOf(h.magnet);
        if (b && seen[b]) return;
        if (b) seen[b] = 1;
        all.push(h);
      });
    });
    all = all.concat(F.server || []);
    all = all.filter(function (h) { return h.sources.some(trackerOn); });
    return SC.filter(all, { query: F.asked, kind: f.kind, preset: f.preset, resolution: f.resolution || null,
      onlySeeded: f.onlySeeded, onlyRu: f.onlyRu, refine: f.refine, sort: f.sort });
  }
  function note(uid, text, bad, opts) {
    var o = opts || {};
    var mid = o.magnetId || 0;
    var inLib = !!o.inLibrary;
    S.find.notes[uid] = {
      text: text,
      bad: !!bad,
      done: !!o.done,
      magnetId: mid,
      inLibrary: inLib,
      seenInLibrary: !!(inLib && mid && S.byId[mid])
    };
    render();
  }
  function syncSearchNotes() {
    var notes = S.find && S.find.notes;
    if (!notes) return;
    Object.keys(notes).forEach(function (uid) {
      var n = notes[uid];
      if (!n || !n.inLibrary || !n.magnetId) return;
      if (S.byId[n.magnetId]) n.seenInLibrary = true;
      else if (n.seenInLibrary) delete notes[uid];
    });
  }
  function addHit(hit, how) {
    note(hit.uid, 'Добавляю…');
    var p;
    if (hit.pc && hit.magnet) p = api('api/magnets', { magnet: hit.magnet });
    else if (hit.pc) {
      var tr = hit.pcTracker || 'rutracker';
      var trLabel = pcTrackerInfo(tr).label;
      note(hit.uid, 'ПК качает с ' + trLabel + '…');
      p = pcRequest(S.room.id, tr, 'add', { pc: hit.pc.key, topic_id: hit.topic_id, title: hit.title })
        .then(function (r) { if (!r.ok) throw new Error(r.error || 'ПК не смог добавить раздачу.'); return r; });
    } else p = api('api/search/add', { id: hit.id });
    p.then(function (r) {
      if (r && r.id && !r.ready) downloads.track(r.id, hit.title);
      return waitReady(hit.uid, r.id, r.ready);
    })
      .then(function (id) { return libraryWith(id, 0).then(function () { useAdded(hit.uid, id, how); }); })
      .catch(function (e) { note(hit.uid, errText(e), true); });
  }
  /** Ждём, пока AllDebrid докачает: первую минуту раз в 4 с, потом раз в 15 с; не дольше 20 минут. */
  function waitReady(uid, id, ready) {
    if (ready) return Promise.resolve(id);
    note(uid, 'Добавлено, облако качает…');
    var started = Date.now();
    return new Promise(function (resolve, reject) {
      (function step() {
        setTimeout(function () {
          if (Date.now() - started > 20 * 60000) { reject(new Error('Долго качается: раздача появится в медиатеке, когда докачается.')); return; }
          api('api/magnets/' + id).then(function (st) {
            downloads.observe(id, st);
            if (Number(st.statusCode) === 4 || st.ready) { resolve(id); return; }
            if (Number(st.statusCode) >= 5) { reject(new Error('Облако не скачало: ' + (st.status || 'ошибка'))); return; }
            var pct = st.size > 0 ? ' · ' + Math.floor(st.downloaded * 100 / st.size) + '%' : '';
            note(uid, (st.status || 'Облако качает') + pct);
            step();
          }, function (e) {
            var msg = errText(e).toLowerCase();
            if ((e && e.status === 404) || msg.indexOf('does not exist') !== -1 || msg.indexOf('not found') !== -1 || msg.indexOf('не найден') !== -1) {
              reject(new Error('Загрузка отменена.'));
              return;
            }
            step();
          });
        }, Date.now() - started < 60000 ? 4000 : 15000);
      })();
    });
  }
  /** Медиатека сервера обновляется не мгновенно: до трёх попыток через 2 с, пока раздача не появится. */
  function libraryWith(id, tries) {
    return loadLibrary().then(function () {
      if (S.byId[id] || tries >= 3) return;
      return new Promise(function (r) { setTimeout(r, 2000); }).then(function () { return libraryWith(id, tries + 1); });
    });
  }
  function useAdded(uid, id, how) {
    var it = S.byId[id];
    if (!it) { note(uid, 'Добавлено. В медиатеке появится, когда сервер её обработает.', false, { done: true, magnetId: id, inLibrary: true }); return; }
    var entries = entriesOf(it);
    note(uid, 'Готово: в медиатеке.', false, { done: true, magnetId: id, inLibrary: true });
    if (entries.length === 1) {
      if (how === 'play' && isHost()) putEntry(it, entries[0]); else suggest(it, entries[0]);
    } else {
      openSheet(it);
      toast('Выберите серию или файл.');
    }
  }
  var PAGE = 20;
  function select(value, options, onChange, label) {
    return h('select', { class: 'sel', 'aria-label': label, on: { change: function (e) { onChange(e.target.value); } } }, options.map(function (o) {
      return h('option', { value: o[0], selected: o[0] === value, text: o[1] });
    }));
  }
  function check(on, text, onChange) {
    return h('label', { class: 'check' }, [h('input', { type: 'checkbox', checked: on, on: { change: function (e) { onChange(e.target.checked); } } }), text]);
  }
  function activeFilters() {
    var f = filters(), n = 0;
    if (f.resolution) n++;
    if (f.kind !== 'video') n++;
    if (f.sort !== 'DEFAULT') n++;
    if (f.onlySeeded) n++;
    if (f.onlyRu) n++;
    if (f.refine.trim()) n++;
    return n + f.off.length;
  }
  function viewFilters() {
    var F = S.find, f = filters();
    var trackers = F.providers.map(function (p) { return { name: p.name, count: p.count, ok: p.ok, error: p.error }; });
    PC_TRACKERS.forEach(function (t) {
      var st = F.pc && F.pc[t.id];
      trackers.push({ name: t.source, count: st && st.hits ? st.hits.length : null, ok: !(st && st.error), error: st && st.error });
    });
    return h('div', { class: 'filters' }, [
      h('div', { class: 'filter-row' }, [
        select(f.resolution, [['', 'Любое качество'], ['4K', '4K'], ['1080p', '1080p'], ['720p', '720p']], function (v) { setFilter('resolution', v); }, 'Качество'),
        select(f.kind, [['video', 'Фильмы и сериалы'], ['movie', 'Только фильмы'], ['series', 'Только сериалы'], ['cartoon', 'Только мультфильмы'], ['all', 'Всё подряд']],
          function (v) { setFilter('kind', v); }, 'Тип'),
        select(f.sort, [['DEFAULT', 'Сначала подходящие'], ['SEEDS_DESC', 'По сидам'], ['SIZE_ASC', 'Сначала лёгкие'], ['SIZE_DESC', 'Сначала тяжёлые'], ['BITRATE_ASC', 'Битрейт ниже']],
          function (v) { setFilter('sort', v); }, 'Сортировка')
      ]),
      h('div', { class: 'filter-row' }, [
        check(f.onlySeeded, 'Только с сидами', function (v) { setFilter('onlySeeded', v); }),
        check(f.onlyRu, 'Только русские трекеры', function (v) { setFilter('onlyRu', v); }),
        h('label', { class: 'search refine' }, [h('input', { type: 'search', placeholder: 'Уточнить: дубляж, hevc, remux…', value: f.refine,
          on: { change: function (e) { setFilter('refine', e.target.value); } } })])
      ]),
      h('div', { class: 'h', style: 'margin:12px 0 8px', text: 'Трекеры' }),
      h('div', { class: 'chips' }, trackers.map(function (t) {
        var on = trackerOn(t.name);
        return h('button', { class: 'chip tracker' + (on ? ' on' : '') + (t.ok ? '' : ' failed'), type: 'button', title: t.error || (on ? 'Выключить' : 'Включить'),
          on: { click: function () { toggleTracker(t.name); } } }, [on ? icon('check') : icon('close'), t.name + (t.count != null && t.ok ? ' · ' + t.count : '')]);
      })),
      F.providers.length ? null : h('div', { class: 'small muted', text: 'Список трекеров появится после первого поиска.' })
    ]);
  }
  function pager(total) {
    var F = S.find, pages = Math.ceil(total / PAGE);
    if (pages <= 1) return null;
    var go = function (p) { F.page = p; render(); var pg = document.querySelector('.page'); if (pg) window.scrollTo(0, 0); };
    var nums = [];
    for (var i = 0; i < pages; i++) {
      if (i === 0 || i === pages - 1 || Math.abs(i - F.page) <= 1) nums.push(i);
      else if (nums[nums.length - 1] !== -1) nums.push(-1);
    }
    return h('div', { class: 'pager' }, [
      btn('small', 'back', null, function () { go(F.page - 1); }, { disabled: F.page === 0, title: 'Назад' })
    ].concat(nums.map(function (n) {
      return n < 0 ? h('span', { class: 'muted', text: '…' }) :
        h('button', { class: 'chip' + (n === F.page ? ' on' : ''), type: 'button', on: { click: function () { go(n); } } }, [String(n + 1)]);
    })).concat([btn('small', 'fwd', null, function () { go(F.page + 1); }, { disabled: F.page >= pages - 1, title: 'Дальше' })]));
  }
  function hitCard(r, host) {
    var n = S.find.notes[r.uid], busy = n && !n.bad && !n.done;
    var clean = r.release.cleanTitle || r.title;
    var badges = SC.badges(r.release).map(function (b) { return h('span', { class: 'rb ' + b.tone, text: b.text }); });
    var meta = [
      h('span', { class: 'tag' + (r.pc ? ' lamp' : '') }, [icon(r.pc ? 'devices' : 'globe'), r.source]),
      h('span', { class: 'seeds' + (r.seeders > 0 ? ' live' : '') }, [icon('seeds'), String(r.seeders || 0)]),
      r.size ? h('span', { text: model.formatBytes(r.size) }) : null,
      r.kind === 'series' ? h('span', { text: 'сериал' }) : r.kind === 'cartoon' ? h('span', { text: 'мультфильм' }) : null,
      r.date ? h('span', { text: r.date }) : null
    ];
    return h('div', { class: 'hit' }, [
      h('div', { class: 'hit-title', text: clean }),
      clean !== r.title ? h('div', { class: 'hit-raw', text: r.title }) : null,
      badges.length ? h('div', { class: 'hit-badges' }, badges) : null,
      h('div', { class: 'hit-meta' }, meta),
      n ? h('div', { class: 'small ' + (n.bad ? 'bad' : 'muted'), text: n.text }) : null,
      busy ? null : h('div', { class: 'row' }, [
        host ? btn('lamp small', 'play', 'Включить в комнате', function () { addHit(r, 'play'); }) : null,
        S.room.poll || S.room.spin ? null : btn('small', 'vote', 'Предложить', function () { addHit(r, 'suggest'); })
      ])
    ]);
  }
  function viewTrackers() {
    var F = S.find, f = filters(), host = isHost();
    var input = h('input', { id: 'q', type: 'search', placeholder: 'Название фильма или сериала', value: F.q, autocomplete: 'off',
      on: { input: function (e) { F.q = e.target.value; }, keydown: function (e) { if (e.key === 'Enter') searchTrackers(); } } });
    var nf = activeFilters();
    var kids = [
      h('div', { class: 'search-row' }, [
        h('label', { class: 'search' }, [icon('search'), input]),
        btn('lamp', 'search', 'Найти', searchTrackers)
      ]),
      h('div', { class: 'chips presets' }, [
        ['ALL', 'Все'], ['BALANCED', 'Оптимальные · 1080p'], ['MAX_QUALITY', 'Макс. качество'], ['MOBILE', 'Для мобильной сети']
      ].map(function (p) {
        return h('button', { class: 'chip' + (f.preset === p[0] ? ' on' : ''), type: 'button', on: { click: function () { setFilter('preset', p[0]); } } }, [p[1]]);
      }).concat([h('div', { class: 'grow' }),
        h('button', { class: 'chip' + (F.filtersOpen ? ' on' : ''), type: 'button', on: { click: function () { F.filtersOpen = !F.filtersOpen; render(); } } },
          [icon('filter'), 'Фильтры' + (nf ? ' · ' + nf : '')])]))
    ];
    if (F.filtersOpen) kids.push(viewFilters());
    if (!F.asked) {
      kids.push(h('div', { class: 'empty', text: 'Поиск по трекерам сервера, RuTracker и Kinozal через ПК, который вошёл в эту комнату.' }));
      return h('div', {}, kids);
    }
    var lines = [];
    lines.push(F.server === null ? 'Трекеры сервера: ищем…' : F.serverErr ? 'Трекеры сервера: ' + F.serverErr : 'Трекеры сервера: ' + F.server.length);
    var pcTotal = 0, anyPcWait = false;
    PC_TRACKERS.forEach(function (t) {
      var st = F.pc && F.pc[t.id] || { off: true };
      if (st.wait) anyPcWait = true;
      if (st.hits) pcTotal += st.hits.length;
      lines.push(st.off ? t.label + ' с ПК: выключен в фильтрах' : st.wait ? t.label + ' с ПК: ищем…' : st.error ? t.label + ' с ПК: ' + st.error :
        t.label + ' с ПК ' + (st.pc && st.pc.name || '') + ': ' + st.hits.length);
    });
    var hits = trackerHits(), total = (F.server || []).length + pcTotal;
    if (hits.length < total) lines.push('Под фильтры подходит ' + hits.length + ' из ' + total);
    kids.push(h('div', { class: 'small muted find-status' }, lines.map(function (l) { return h('div', { text: l }); })));
    if (!hits.length) {
      if (F.server !== null && !anyPcWait) kids.push(h('div', { class: 'empty', text: total ? 'Под фильтры ничего не подходит.' : 'Раздач не нашлось.' }));
      return h('div', {}, kids);
    }
    var pages = Math.ceil(hits.length / PAGE);
    if (F.page >= pages) F.page = pages - 1;
    kids.push(h('div', { class: 'hits' }, hits.slice(F.page * PAGE, F.page * PAGE + PAGE).map(function (r) { return hitCard(r, host); })));
    kids.push(pager(hits.length));
    return h('div', {}, kids);
  }

  function viewLibrary() {
    var F = S.find;
    function mode(id, ico, text) {
      return h('button', { class: 'chip' + (F.mode === id ? ' on' : ''), type: 'button',
        'aria-pressed': String(F.mode === id), on: { click: function () { goSearch(id); } } }, [icon(ico), text]);
    }
    var modes = h('div', { class: 'chips' }, [
      mode('library', 'grid', 'В библиотеке'),
      mode('trackers', 'globe', 'На трекерах'),
      mode('ai', 'sparkles', 'Советы ИИ')
    ]);
    if (F.mode === 'trackers') return h('div', {}, [modes, viewTrackers()]);
    if (F.mode === 'ai') return h('div', {}, [modes, viewAi()]);
    return h('div', {}, [modes, viewMediaLibrary()]);
  }

  /** Плитка фильма: постер, название, год или сезоны; ведущему у фильма — «Включить» в один клик. */
  function tileOf(it) {
    var name = titleOf(it), poster = h('div', { class: 'poster' }, [h('span', { class: 'poster-title', text: name })]);
    var mine = onShelf(it);
    var cand = isMovie(it) ? inCandidates(it, '') : (S.room.candidates || []).some(function (c) { return Number(c.key.split('|')[0]) === it.m.id; });
    if (cand) poster.appendChild(h('span', { class: 'mark tag lamp' }, [icon('vote'), 'В списке']));
    var rating = ratingOf(it);
    if (rating) poster.appendChild(h('span', { class: 'rating' }, [icon('star'), rating.toFixed(1)]));
    posterInto(poster, it, false, true);
    var p = it.playable, entries = isHost() && isMovie(it) ? entriesOf(it) : [];
    var sub = p.kind === 'series' ? model.seriesLine(p) : (yearOf(it) || '');
    var warmTimer;
    function warm() {
      clearTimeout(warmTimer);
      warmTimer = setTimeout(function () { posters.details(catalogGroupOf(it)[0]); }, 180);
    }
    function stopWarm() { clearTimeout(warmTimer); }
    return h('div', { class: 'tile' }, [
      h('button', { class: 'tile-open', type: 'button', on: {
        mouseenter: warm, mouseleave: stopWarm, focus: warm, blur: stopWarm,
        click: function () { stopWarm(); openSheet(it); }
      } }, [
        poster, h('div', { class: 'tname', text: name }), sub ? h('div', { class: 'tsub', text: String(sub) }) : null
      ]),
      btn('mark-mine', 'bookmark', null, function () { toggleMine(it); }, {
        title: mine ? 'Из моей медиатеки' : 'В мою медиатеку',
        'aria-label': 'Закладка · ' + name, 'aria-pressed': String(mine)
      }),
      entries.length === 1 ? btn('quick', 'play', null, function () { putEntry(it, entries[0]); },
        { title: 'Включить в комнате', 'aria-label': 'Включить в комнате · ' + name }) : null
    ]);
  }

  /** «Сейчас», пока фильм не выбран: последние добавленные — включить или открыть в один клик. */
  function viewFresh() {
    var list = S.shown.filter(function (it) { return it.playable.kind !== 'none'; }).slice(0, 8);
    if (!list.length) return null;
    return h('section', { class: 'fresh-section', id: 'library-fresh', 'aria-labelledby': 'fresh-title' }, [
      h('div', { class: 'row fresh-heading' }, [
        h('h2', { class: 'h', id: 'fresh-title', text: 'Новое в библиотеке' }), h('div', { class: 'spacer' }),
        btn('small', 'grid', 'Вся библиотека', function () { S.tab = 'library'; S.find.mode = 'library'; render(); })
      ]),
      h('div', { class: 'rail' }, list.map(tileOf))
    ]);
  }

  var TILE_BATCH = 30, gridObservers = [];
  function clearGridObservers() {
    while (gridObservers.length) gridObservers.pop().disconnect();
  }
  function replaceGridResults(container, view) {
    clearGridObservers();
    clearPosterObservers(container);
    container.replaceWith(view());
  }
  function tileGrid(list) {
    var cap = list.slice(0, 240);
    var grid = h('div', { class: 'tiles' });
    var rendered = 0;
    function appendBatch(n) {
      var frag = document.createDocumentFragment();
      var end = Math.min(cap.length, rendered + n);
      for (; rendered < end; rendered++) frag.appendChild(tileOf(cap[rendered]));
      grid.appendChild(frag);
    }
    if (typeof IntersectionObserver === 'undefined' || cap.length <= TILE_BATCH) {
      appendBatch(cap.length);
      return grid;
    }
    appendBatch(TILE_BATCH);
    var sentinel = h('div', { class: 'tiles-sentinel', 'aria-hidden': 'true' });
    grid.appendChild(sentinel);
    var obs = new IntersectionObserver(function (entries) {
      if (!sentinel.isConnected || !entries.some(function (e) { return e.isIntersecting; })) return;
      sentinel.remove();
      appendBatch(TILE_BATCH);
      if (rendered < cap.length) grid.appendChild(sentinel);
      else obs.disconnect();
    }, { rootMargin: '480px 0px' });
    obs.observe(sentinel);
    gridObservers.push(obs);
    return grid;
  }

  // Поиск по медиатеке перерисовывает только плитки (#lib-results) и не чаще раза в SEARCH_MS: поле ввода остаётся
  // тем же элементом, и клавиатура телефона в Discord (подсказки, автозамена) не сбрасывается на каждой букве
  var SEARCH_MS = 180, searchTimer = 0;
  function onSearchInput(e) {
    S.query = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      var el = document.getElementById('lib-results');
      if (el) replaceGridResults(el, libResults); else render();
    }, SEARCH_MS);
  }
  function libResults() {
    var list = libraryList(false), cat = S.lib.cat;
    // Мультфильмы, аниме и рейтинг знает TMDB: пока сведения не пришли, список неполный — говорим об этом
    var pending = posters.pendingMeta(), needMeta = cat === 'cartoon' || cat === 'anime' || S.lib.sort === 'rating';
    return h('div', { id: 'lib-results' }, [
      h('div', { class: 'h', text: (S.query.trim() ? 'Результаты' : 'Библиотека') + ' · ' + list.length }),
      needMeta && pending ? h('div', { class: 'small muted find-status', text: 'Уточняем жанры и рейтинг по TMDB: осталось ' + pending + '…' }) : null,
      list.length ? tileGrid(list) : h('div', { class: 'empty', text: S.query.trim() || cat !== 'all' ? 'Ничего не нашлось.' : 'Библиотека пуста.' })
    ]);
  }

  function viewMediaLibrary() {
    var cat = S.lib.cat;
    var input = h('input', { id: 'q', type: 'search', placeholder: 'Поиск по библиотеке', value: S.query, autocomplete: 'off',
      on: { input: onSearchInput } });
    return h('div', {}, [
      h('div', { class: 'search-row' }, [
        h('label', { class: 'search' }, [icon('search'), input]),
        btn('', 'dice', null, function () { rollRandom(null, false); }, { title: 'Случайный фильм из того, что видно' })
      ]),
      h('div', { class: 'chips presets' }, CATS.map(function (c) {
        return h('button', { class: 'chip' + (cat === c[0] ? ' on' : ''), type: 'button', on: { click: function () { setLib('cat', c[0]); } } }, [c[1]]);
      }).concat([h('div', { class: 'grow' }), select(S.lib.sort, SORTS, function (v) { setLib('sort', v); }, 'Сортировка')])),
      libResults()
    ]);
  }

  var mineSearchTimer = 0;
  function onMineSearchInput(e) {
    S.mineQuery = e.target.value;
    clearTimeout(mineSearchTimer);
    mineSearchTimer = setTimeout(function () {
      var el = document.getElementById('mine-results');
      if (el) replaceGridResults(el, mineResults); else render();
    }, SEARCH_MS);
  }
  function mineResults() {
    var list = libraryList(true), cat = S.mineLib.cat;
    var hasMine = S.items.some(function (it) { return it.m.mine; });
    var pending = posters.pendingMeta(), needMeta = cat === 'cartoon' || cat === 'anime' || S.mineLib.sort === 'rating';
    var emptyEl;
    if (!hasMine) {
      emptyEl = h('div', { class: 'empty empty-mine' }, [
        h('div', { class: 'empty-mine-icon' }, [icon('bookmark')]),
        h('div', { class: 'empty-mine-title', text: 'В «Моей медиатеке» пока пусто' }),
        h('div', { class: 'empty-mine-sub', text: 'Нажмите значок закладки на карточке фильма в библиотеке, чтобы добавить его в свою подборку.' }),
        btn('small blue', 'grid', 'Перейти в библиотеку', function () { S.tab = 'library'; render(); })
      ]);
    } else {
      emptyEl = h('div', { class: 'empty', text: 'Ничего не нашлось.' });
    }
    return h('div', { id: 'mine-results' }, [
      h('div', { class: 'h', text: 'Моя медиатека · ' + list.length }),
      needMeta && pending ? h('div', { class: 'small muted find-status', text: 'Уточняем жанры и рейтинг по TMDB: осталось ' + pending + '…' }) : null,
      list.length ? tileGrid(list) : emptyEl
    ]);
  }
  function viewMine() {
    var cat = S.mineLib.cat;
    var input = h('input', { id: 'mine-q', type: 'search', placeholder: 'Поиск по моей медиатеке', value: S.mineQuery, autocomplete: 'off',
      on: { input: onMineSearchInput } });
    return h('div', {}, [
      h('div', { class: 'search-row' }, [
        h('label', { class: 'search' }, [icon('search'), input]),
        btn('', 'dice', null, function () { rollRandom(null, true); }, { title: 'Случайный фильм из моей медиатеки' })
      ]),
      h('div', { class: 'chips presets' }, CATS.map(function (c) {
        return h('button', { class: 'chip' + (cat === c[0] ? ' on' : ''), type: 'button', on: { click: function () { setMineLib('cat', c[0]); } } }, [c[1]]);
      }).concat([h('div', { class: 'grow' }), select(S.mineLib.sort, SORTS, function (v) { setMineLib('sort', v); }, 'Сортировка')])),
      mineResults()
    ]);
  }

  // ---- «Мои загрузки»: очередь AllDebrid (как DownloadsModel / DownloadsView на ПК) ----
  var downloads = (function () {
    var ACTIVE_MS = 5000, BG_MS = 30000, LEGACY_PROBE_MS = 60000, LIBRARY_RETRY_MS = 2500;
    var FINISHED_HOLD_MS = 120000, AWAITING_LIB_MS = 60000;
    var session = 0, timer = 0, libTimer = 0, active = false;
    var pending = false, refreshAfterRequest = false, awaitingInflight = false;
    var loaded = false, legacy = false, legacyPollAt = 0, legacyProbeAt = 0, error = '';
    var snapshot = [], rows = [], prevCount = 0;
    var actions = {}, recent = {}, observed = {}, finished = {}, awaitingLibrary = {}, cancelledIds = {};
    var legacyInflight = {}, legacyRepoll = {}, titleHints = {}, prevRaw = {};

    function clearTimers() {
      clearInterval(timer); timer = 0;
      clearTimeout(libTimer); libTimer = 0;
    }
    function scheduleTimer() {
      clearInterval(timer);
      if (!S.room || !S.token) { timer = 0; return; }
      timer = setInterval(refresh, active ? ACTIVE_MS : BG_MS);
    }
    function stop() {
      session++;
      clearTimers();
      pending = false; refreshAfterRequest = false; awaitingInflight = false;
      loaded = false; legacy = false; legacyPollAt = 0; legacyProbeAt = 0; error = '';
      snapshot = []; rows = []; prevCount = 0;
      actions = {}; recent = {}; observed = {}; finished = {}; awaitingLibrary = {}; cancelledIds = {};
      legacyInflight = {}; legacyRepoll = {}; titleHints = {}; prevRaw = {};
    }
    function start() {
      stop();
      if (!S.room || !S.token) return;
      refresh();
      scheduleTimer();
    }
    function setActive(on) {
      on = Boolean(on);
      if (active === on) return;
      active = on;
      if (timer) scheduleTimer();
      if (active) refresh(true);
    }
    function prepareFallbackItem(id, name) {
      var list = model.prepareItems([{ id: id, name: name, ready: false, files: [] }]);
      return list.length ? list[0] : null;
    }
    function notifyUi(force, rendering) {
      var countChanged = rows.length !== prevCount;
      prevCount = rows.length;
      if (!rendering && (S.tab === 'downloads' || countChanged || force)) render();
    }
    function enqueueAwaiting(id) {
      var seen = Boolean(S.byId[id]);
      if (!awaitingLibrary[id]) awaitingLibrary[id] = { expiresAt: Date.now() + AWAITING_LIB_MS, seen: seen, missing: 0 };
      else {
        awaitingLibrary[id].expiresAt = Date.now() + AWAITING_LIB_MS;
        awaitingLibrary[id].seen = awaitingLibrary[id].seen || seen;
        awaitingLibrary[id].missing = 0;
      }
    }
    function triggerAwaitingRefresh() {
      if (!S.room || !S.token || !Object.keys(awaitingLibrary).length) { clearTimeout(libTimer); libTimer = 0; return; }
      if (awaitingInflight) return;
      awaitingInflight = true;
      clearTimeout(libTimer); libTimer = 0;
      var cur = session;
      loadLibrary().then(function () {
        if (cur !== session) return;
        awaitingInflight = false;
        onAwaitingChecked(true);
      }, function () {
        if (cur !== session) return;
        awaitingInflight = false;
        onAwaitingChecked(false);
      });
    }
    function onAwaitingChecked(freshOk) {
      var now = Date.now(), ids = Object.keys(awaitingLibrary);
      for (var i = 0; i < ids.length; i++) {
        var id = Number(ids[i]), entry = awaitingLibrary[id];
        if (S.byId[id] || S.voiceOverIds[id] || now >= entry.expiresAt) {
          delete awaitingLibrary[id];
          continue;
        }
        if (freshOk) {
          entry.missing++;
          if (entry.missing >= (entry.seen ? 1 : 2)) delete awaitingLibrary[id];
        }
      }
      if (!Object.keys(awaitingLibrary).length) { clearTimeout(libTimer); libTimer = 0; }
      else libTimer = setTimeout(retryAwaiting, LIBRARY_RETRY_MS);
    }
    function retryAwaiting() {
      libTimer = 0;
      if (!S.room || !S.token) { awaitingLibrary = {}; return; }
      syncAwaiting(false);
      if (Object.keys(awaitingLibrary).length) triggerAwaitingRefresh();
    }
    function syncAwaiting(immediate) {
      var now = Date.now(), ids = Object.keys(awaitingLibrary);
      for (var i = 0; i < ids.length; i++) {
        var id = Number(ids[i]);
        if (S.byId[id] || S.voiceOverIds[id] || now >= awaitingLibrary[id].expiresAt) delete awaitingLibrary[id];
      }
      if (immediate && S.room && S.token) {
        if (Object.keys(awaitingLibrary).length) triggerAwaitingRefresh();
        else loadLibrary().then(function () { if (S.tab !== 'downloads') render(); }, function () {});
      }
      if (!Object.keys(awaitingLibrary).length) { clearTimeout(libTimer); libTimer = 0; }
      else if (!awaitingInflight && !libTimer) libTimer = setTimeout(retryAwaiting, LIBRARY_RETRY_MS);
    }
    function rebuildRows(rendering) {
      var now = Date.now();
      Object.keys(finished).forEach(function (k) {
        var id = Number(k);
        if (now >= finished[id] || S.byId[id]) delete finished[id];
      });
      var next = {};
      for (var i = 0; i < snapshot.length; i++) {
        var d = snapshot[i], id = Number(d && d.id);
        if (!(id > 0) || d.statusCode == null || !Number.isFinite(Number(d.statusCode))) continue;
        if (Number(d.statusCode) === 4 || d.ready) { delete recent[id]; continue; }
        if (S.byId[id] || finished[id]) { delete recent[id]; continue; }
        next[id] = Object.assign({}, d);
        delete recent[id];
      }
      var expiredRecent = {};
      Object.keys(recent).forEach(function (k) {
        var id = Number(k), rec = recent[id];
        if (S.byId[id] || finished[id]) delete recent[id];
        else if (now >= rec.expiresAt) { expiredRecent[id] = true; delete recent[id]; }
        else next[id] = Object.assign({}, rec.download);
      });
      Object.keys(S.voiceOverIds || {}).forEach(function (k) { delete next[Number(k)]; });
      Object.keys(observed).forEach(function (k) {
        var id = Number(k), obs = observed[id];
        if (!next[id] || now >= obs.expiresAt) { delete observed[id]; return; }
        var st = obs.download, code = Number(st.statusCode);
        if (code === 4 || st.ready) delete next[id];
        else if (legacy || recent[id]) {
          ['statusCode', 'status', 'size', 'downloaded', 'seeders', 'downloadSpeed'].forEach(function (field) {
            if (st[field] !== undefined && st[field] !== null) next[id][field] = st[field];
          });
          var fn = usableDownloadName(st.filename);
          if (fn) next[id].name = fn;
        }
      });
      Object.keys(titleHints).forEach(function (k) { if (!next[Number(k)]) delete titleHints[Number(k)]; });

      var leftQueue = false;
      for (var j = 0; j < rows.length; j++) {
        var oldId = rows[j].id;
        if (next[oldId]) {
          var prev = prevRaw[oldId];
          if (prev) {
            if ((next[oldId].size == null || !Number.isFinite(Number(next[oldId].size))) && prev.size != null) next[oldId].size = prev.size;
            if ((next[oldId].downloaded == null || !Number.isFinite(Number(next[oldId].downloaded))) && prev.downloaded != null) next[oldId].downloaded = prev.downloaded;
          }
          continue;
        }
        var wasExpired = Boolean(expiredRecent[oldId]);
        if (!cancelledIds[oldId] && !wasExpired && !S.byId[oldId]) {
          leftQueue = true;
          if (!S.voiceOverIds[oldId]) enqueueAwaiting(oldId);
        }
        delete cancelledIds[oldId];
      }

      var ids = Object.keys(next).map(Number).sort(function (a, b) { return b - a; });
      prevRaw = next;
      rows = ids.map(function (id) {
        return buildDownloadRow(next[id], {
          libraryItem: S.byId[id] || null,
          titleHint: titleHints[id] || '',
          prepareItem: prepareFallbackItem,
          titleOf: titleOf,
          yearOf: yearOf,
          parseRelease: SC && SC.parse,
          ownerKnown: !recent[id],
          legacy: legacy,
          busy: actions[id] !== undefined,
          retrying: actions[id] === true
        });
      });
      syncAwaiting(leftQueue);
      notifyUi(false, rendering);
    }
    function syncLegacy() {
      snapshot = (S.legacyDownloads || []).slice();
      rebuildRows();
    }
    function pollLegacyItem(id) {
      if (!S.room || !S.token || !legacy) return;
      if (legacyInflight[id]) { legacyRepoll[id] = true; return; }
      delete legacyRepoll[id];
      legacyInflight[id] = true;
      var cur = session;
      api('api/magnets/' + id).then(function (st) {
        if (cur !== session) return;
        delete legacyInflight[id];
        observe(id, st);
        if (!legacyRepoll[id] || !legacy) return;
        delete legacyRepoll[id];
        var d = prevRaw[id];
        if (d && Number(d.statusCode) < 4) pollLegacyItem(id);
      }, function () {
        if (cur !== session) return;
        delete legacyInflight[id];
        delete legacyRepoll[id];
      });
    }
    function pollLegacyItems() {
      if (!S.room || !S.token) return;
      for (var i = 0; i < rows.length; i++) {
        var d = prevRaw[rows[i].id];
        if (d && Number(d.statusCode) < 4) pollLegacyItem(rows[i].id);
      }
    }
    function refresh(rendering) {
      if (!S.room || !S.token || Object.keys(actions).length > 0) return;
      if (pending) return;
      if (legacy && legacyProbeAt && Date.now() - legacyProbeAt < LEGACY_PROBE_MS) {
        pollLegacyItems();
        if (!legacyPollAt || Date.now() - legacyPollAt >= (active ? ACTIVE_MS : BG_MS)) {
          legacyPollAt = Date.now();
          loadLibrary().catch(function () {});
        }
        rebuildRows(rendering);
        return;
      }
      pending = true;
      var cur = session;
      api('api/downloads').then(function (r) {
        if (cur !== session) return;
        pending = false;
        if (refreshAfterRequest) { refreshAfterRequest = false; refresh(); return; }
        if (r && Array.isArray(r.downloads)) {
          legacy = false;
          error = '';
          loaded = true;
          snapshot = r.downloads;
          rebuildRows();
        } else {
          error = 'Сервер не вернул очередь загрузок.';
          notifyUi(false);
        }
      }, function (e) {
        if (cur !== session) return;
        pending = false;
        if (refreshAfterRequest) { refreshAfterRequest = false; refresh(); return; }
        if (e && e.status === 404) {
          legacy = true;
          legacyPollAt = Date.now();
          legacyProbeAt = Date.now();
          error = '';
          loaded = true;
          syncLegacy();
          pollLegacyItems();
          loadLibrary().catch(function () {});
        } else {
          error = errText(e);
          notifyUi(false);
        }
      });
    }
    function track(id, name) {
      id = Number(id);
      if (!S.room || !S.token || !(id > 0)) return;
      if (pending) refreshAfterRequest = true;
      delete observed[id];
      delete finished[id];
      delete awaitingLibrary[id];
      delete cancelledIds[id];
      delete legacyRepoll[id];
      snapshot = snapshot.filter(function (d) { return Number(d && d.id) !== id; });
      var hint = usableDownloadName(name);
      if (hint) titleHints[id] = hint;
      recent[id] = { download: { id: id, statusCode: 0 }, expiresAt: Date.now() + 120000 };
      rebuildRows();
      refresh();
    }
    function observe(id, status) {
      id = Number(id);
      if (!S.room || !S.token || !status) return;
      if (!recent[id] && !prevRaw[id]) return;
      if (status.statusCode == null || !Number.isFinite(Number(status.statusCode))) return;
      if (Number(status.statusCode) === 4 || status.ready) {
        delete recent[id];
        delete observed[id];
        delete legacyRepoll[id];
        finished[id] = Date.now() + FINISHED_HOLD_MS;
        if (!S.byId[id]) enqueueAwaiting(id);
      } else {
        observed[id] = { download: status, expiresAt: Date.now() + 35000 };
      }
      rebuildRows();
    }
    function change(id, retrying) {
      id = Number(id);
      if (!S.room || !S.token || legacy || actions[id] !== undefined) return;
      var row = rows.find(function (r) { return r.id === id; });
      if (!row || !(retrying ? row.canRetry : row.canCancel)) return;
      actions[id] = Boolean(retrying);
      if (pending) refreshAfterRequest = true;
      rebuildRows();
      var cur = session;
      api('api/downloads/' + id + '/' + (retrying ? 'retry' : 'cancel'), {}).then(function () {
        if (cur !== session) return;
        delete actions[id];
        if (!retrying) {
          cancelledIds[id] = true;
          delete recent[id];
          delete observed[id];
          delete awaitingLibrary[id];
          snapshot = snapshot.filter(function (d) { return Number(d && d.id) !== id; });
        }
        rebuildRows();
        refresh();
      }, function (e) {
        if (cur !== session) return;
        delete actions[id];
        rebuildRows();
        toast(errText(e), true);
        refresh();
      });
    }
    function onLibraryUpdated() {
      if (!S.room || !S.token) return;
      if (legacy) syncLegacy();
      else if (rows.length || Object.keys(awaitingLibrary).length) rebuildRows();
    }
    return {
      start: start,
      stop: stop,
      setActive: setActive,
      refresh: refresh,
      track: track,
      observe: observe,
      retry: function (id) { change(id, true); },
      cancel: function (id) { change(id, false); },
      onLibraryUpdated: onLibraryUpdated,
      count: function () { return rows.length; },
      state: function () { return { rows: rows, loaded: loaded, legacy: legacy, error: error, summary: downloadsSummary(rows) }; }
    };
  })();

  function findAlternativeDownload(row) {
    var title = row.title || row.name || '';
    var query = row.year && title.indexOf(row.year) < 0 ? title + ' ' + row.year : title;
    S.tab = 'library';
    S.find.mode = 'trackers';
    S.find.q = query;
    searchTrackers();
  }

  function confirmCancelDownload(row) {
    var detail = row.ownerKnown
      ? (row.canManage
        ? 'Раздача исчезнет из вашей очереди. Если у неё есть другие участники, загрузка продолжится для них.'
        : 'Раздача исчезнет из «Моих загрузок» и не попадёт в вашу медиатеку. У владельца она останется.')
      : '';
    var dialog = h('dialog', { class: 'sheet dl-confirm-dialog', 'aria-labelledby': 'dl-cancel-heading' }, [
      h('div', { class: 'sheet-head' }, [
        h('h2', { id: 'dl-cancel-heading', text: 'Отменить загрузку «' + row.title + '»?' })
      ]),
      detail ? h('p', { class: 'muted dl-confirm-detail', text: detail }) : null,
      h('div', { class: 'row dl-confirm-actions' }, [
        btn('small', null, 'Назад', function () { dialog.close(); }),
        btn('lamp small', null, 'Отменить загрузку', function () {
          dialog.close();
          downloads.cancel(row.id);
        })
      ])
    ]);
    dialog.addEventListener('close', function () { dialog.remove(); });
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  function viewDownloads() {
    var dl = downloads.state();
    var kids = [];
    if (dl.summary) {
      kids.push(h('div', { class: 'dl-summary muted', text: dl.summary }));
    }
    if (dl.error) {
      kids.push(h('div', { class: 'panel dl-error-bar' }, [
        h('span', { class: 'bad', text: dl.error }),
        btn('small', null, 'Обновить', function () { downloads.refresh(); })
      ]));
    }
    if (dl.legacy && dl.rows.length) {
      kids.push(h('div', { class: 'small muted dl-legacy',
        text: 'Очередь обновляется из медиатеки. Повторный поиск и отмена станут доступны после обновления сервера.' }));
    }
    if (!dl.rows.length && (dl.loaded || !dl.error)) {
      kids.push(h('div', { class: 'panel empty empty-dl' }, [
        h('div', { class: 'empty-mine-icon' }, [icon('download')]),
        h('div', { class: 'empty-mine-title', text: dl.loaded ? 'Очередь пуста' : 'Проверяем очередь…' }),
        dl.loaded ? h('div', { class: 'empty-mine-sub', text: 'Добавленные раздачи появятся здесь.' }) : null,
        dl.loaded ? btn('small blue', 'globe', 'Найти раздачу', function () { goSearch('trackers'); }) : null
      ]));
      return h('div', { class: 'downloads-page' }, kids);
    }
    var cards = dl.rows.map(function (row) {
      var problem = row.failed;
      var poster = h('div', { class: 'dl-poster' }, [icon('film')]);
      if (row.item) posterInto(poster, row.item, false);
      var statusCls = 'dl-status ' + (problem ? 'problem' : row.state === 'active' && !row.retrying ? 'active' : 'queued');
      var progressFill = h('div', {
        class: 'dl-bar-fill' + (problem ? ' problem' : ''),
        style: 'width:' + (row.progress >= 0 ? Math.round(row.progress * 1000) / 10 : 0) + '%'
      });
      var barAttrs = {
        class: 'dl-bar',
        role: 'progressbar',
        'aria-label': row.title,
        'aria-valuemin': '0',
        'aria-valuemax': '100'
      };
      if (row.percent >= 0) barAttrs['aria-valuenow'] = String(row.percent);
      else barAttrs['aria-valuetext'] = row.stateLabel;

      var actions = [
        problem ? btn('lamp small', 'search', 'Найти другую раздачу', function () { findAlternativeDownload(row); }, { disabled: row.busy || !row.name }) : null,
        row.canRetry ? btn('small', null, 'Повторить поиск', function () { downloads.retry(row.id); }, { disabled: row.busy }) : null,
        row.canCancel ? btn('small', null, 'Отменить', function () { confirmCancelDownload(row); }, { disabled: row.busy }) : null
      ].filter(Boolean);

      return h('article', { class: 'panel dl-card' + (problem ? ' problem' : '') }, [
        poster,
        h('div', { class: 'dl-body' }, [
          h('div', { class: 'dl-head' }, [
            h('div', { class: 'dl-titles' }, [
              h('div', { class: 'dl-title', text: row.title }),
              row.subtitle ? h('div', { class: 'dl-sub small muted', text: row.subtitle }) : null
            ]),
            h('span', { class: statusCls }, [h('span', { class: 'dl-dot' }), row.stateLabel])
          ]),
          row.bytes || row.percent >= 0 ? h('div', { class: 'dl-metrics' }, [
            h('span', { class: 'small muted', text: row.bytes }),
            row.percent >= 0 ? h('span', { class: 'dl-pct', text: row.percent + '%' }) : null
          ]) : null,
          h('div', barAttrs, [progressFill]),
          row.detail ? h('div', { class: 'dl-detail small' + (problem ? ' problem' : ' muted'), text: row.detail }) : null,
          actions.length ? h('div', { class: 'row dl-actions' + (problem ? '' : ' end') }, actions) : null
        ])
      ]);
    });
    kids.push(h('div', { class: 'dl-list' }, cards));
    return h('div', { class: 'downloads-page' }, kids);
  }

  // ---- «Посоветовать фильм»: подборка ИИ по настроению (docs/AI-DISCOVERY.md) ----
  // Что из подборки уже есть в медиатеке — «Включить» и «Предложить»; чего нет — «Найти раздачу» на трекерах.
  var VIBES = [
    ['🍿', 'Комедия для компании', 'смешная комедия для компании друзей на вечер'],
    ['😱', 'Триллер с финалом', 'захватывающий триллер с неожиданным финалом'],
    ['🚀', 'Масштабная фантастика', 'масштабная эпичная фантастика с размахом'],
    ['☕', 'Уютный вечер', 'уютное тёплое кино на вечер под пледом'],
    ['🎲', 'Кинорулетка', 'случайная подборка сильных фильмов разных жанров, стран и десятилетий', true]
  ];
  function runAi(q, fresh) {
    var A = S.ai;
    if (A.busy) return;
    q = String(q || '').replace(/\s+/g, ' ').trim();
    if (q.length < 2) { toast('Опишите, что хочется посмотреть.', true); return; }
    var body = { query: q.slice(0, 300), fresh: !!fresh };
    if (fresh && q === A.asked && A.items) {
      body.exclude = A.items.flatMap(function (film) { return [film.title, film.original, film.tmdbTitle].filter(Boolean); });
    }
    A.busy = true;
    A.q = q; A.err = '';
    render();
    api('api/search/ai-discovery', body).then(function (r) {
      A.busy = false;
      var items = Array.isArray(r.items) ? r.items.filter(function (x) { return x && typeof x.title === 'string' && x.title.trim(); }) : [];
      if (items.length) {
        A.items = items;
        A.asked = q;
      } else {
        A.err = 'ИИ ничего не подобрал. Попробуйте описать иначе.';
      }
      render();
    }, function (e) {
      A.busy = false;
      // прежняя подборка остаётся на экране, сверху — причина
      A.err = e.status === 404 ? 'Сервер пока не умеет подбирать фильмы: его нужно обновить.' : errText(e);
      render();
    });
  }
  function normTitle(t) {
    return String(t || '').toLowerCase().normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
      .normalize('NFC').replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }
  function fileName(p) { return p ? String(p).slice(String(p).lastIndexOf('/') + 1) : ''; }
  /** Ключи медиатеки для сверки (как SearchModel::libraryKeys на ПК): постер TMDB, названия, год, имя раздачи. */
  function libraryKeys() {
    return S.items.filter(function (it) { return it.playable.kind !== 'none'; }).map(function (it) {
      var ai = it.m.aiTitle, names = {};
      [it.baseTitle, titleOf(it), ai && ai.status === 'accepted' ? ai.original : ''].forEach(function (n) { var k = normTitle(n); if (k) names[k] = 1; });
      return { it: it, poster: fileName(posters.pathOf(it)), names: names, year: model.itemYear(it), text: ' ' + normTitle(it.m.name) + ' ' };
    });
  }
  function matchLibrary(keys, film) {
    var year = Number(film.year) || 0, poster = fileName(film.poster), wanted = [];
    [film.title, film.original, film.tmdbTitle].forEach(function (t) { var k = normTitle(t); if (k && wanted.indexOf(k) < 0) wanted.push(k); });
    if (!wanted.length) return null;
    function yearFits(y, need) { return !year || !y ? !need : Math.abs(y - year) <= 1; }
    var byName = null, byText = null;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (poster && k.poster === poster) return k.it;
      if (!byName && yearFits(k.year, false) && wanted.some(function (w) { return k.names[w]; })) byName = k.it;
      if (!byName && !byText && yearFits(k.year, true) && wanted.some(function (w) { return w.length >= 5 && k.text.indexOf(' ' + w + ' ') >= 0; })) byText = k.it;
    }
    return byName || byText;
  }
  // Раздачи русских фильмов названы по-русски, остальные ищем по оригиналу (SearchModel::trackerTitle на ПК)
  function trackerTitle(film) {
    var o = film.original || '';
    if (!o || /[а-яё]/i.test(o) || ['ru', 'uk', 'be'].indexOf(film.lang) >= 0) return film.title;
    return o;
  }
  function findTorrent(film) {
    var F = S.find;
    F.mode = 'trackers';
    F.q = trackerTitle(film) + (film.year ? ' ' + film.year : '');
    searchTrackers();
  }
  function aiCard(film, it, host) {
    var poster = h('div', { class: 'ai-poster' });
    posters.img(film.poster, function (u) { poster.style.backgroundImage = 'url("' + u + '")'; }, poster);
    var entries = it ? entriesOf(it) : [];
    var line = [film.original && film.original !== film.title ? film.original : '', film.year || '', film.kind === 'series' ? 'сериал' : '']
      .filter(Boolean).join(' · ');
    var genres = Array.isArray(film.genres) ? film.genres.filter(function (g) { return typeof g === 'string'; }).slice(0, 3) : [];
    var actions;
    if (it) {
      actions = [
        host ? btn('lamp small', 'play', 'Включить в комнате', function () { if (entries.length === 1) putEntry(it, entries[0]); else openSheet(it); }) : null,
        S.room.poll || S.room.spin ? null : btn('small', 'vote', 'Предложить', function () { if (entries.length === 1) suggest(it, entries[0]); else openSheet(it); }),
        btn('small', null, 'Подробнее', function () { openSheet(it); })
      ];
    } else {
      actions = [btn('small', 'globe', 'Найти раздачу', function () { findTorrent(film); })];
    }
    return h('div', { class: 'ai-card' }, [poster, h('div', { class: 'ai-body' }, [
      h('div', { class: 'row', style: 'gap:8px' }, [
        h('div', { class: 'ai-title', text: film.title }),
        it ? h('span', { class: 'tag lamp', text: 'В медиатеке' }) : null,
        Number(film.rating) > 0 ? h('span', { class: 'ai-rating' }, [icon('star'), Number(film.rating).toFixed(1)]) : null
      ]),
      line ? h('div', { class: 'small muted', text: line }) : null,
      genres.length ? h('div', { class: 'small muted', text: genres.join(', ') }) : null,
      film.reason ? h('div', { class: 'ai-reason', text: film.reason }) : null,
      h('div', { class: 'spacer' }),
      h('div', { class: 'row', style: 'gap:6px' }, actions)
    ])]);
  }
  function viewAi() {
    var A = S.ai, host = isHost();
    var input = h('input', { id: 'aiq', type: 'search', placeholder: 'Свой запрос: настроение, сюжет или похожие фильмы…', value: A.q, autocomplete: 'off',
      on: { input: function (e) { A.q = e.target.value; }, keydown: function (e) { if (e.key === 'Enter') runAi(A.q); } } });
    var kids = [
      h('div', { class: 'search-row' }, [
        h('label', { class: 'search' }, [icon('sparkles'), input]),
        btn('lamp', 'sparkles', A.busy ? 'Подбираем…' : 'Подобрать', function () { runAi(A.q); }, { disabled: !!A.busy })
      ]),
      h('div', { class: 'chips' }, VIBES.map(function (v) {
        return h('button', { class: 'chip', type: 'button', disabled: !!A.busy, on: { click: function () { A.q = v[2]; runAi(v[2], v[3]); } } }, [v[0] + ' ' + v[1]]);
      }))
    ];
    if (A.busy) kids.push(h('div', { class: 'small muted find-status', text: 'ИИ подбирает фильмы…' }));
    if (A.err) kids.push(h('div', { class: 'small bad find-status', text: A.err }));
    if (!A.items) {
      kids.push(h('div', { class: 'empty', text: 'Опишите, что хочется посмотреть всей компанией, — ИИ подберёт фильмы и покажет, что уже есть в медиатеке.' }));
      return h('div', {}, kids);
    }
    var keys = libraryKeys(), inLib = 0;
    var cards = A.items.map(function (film) { var it = matchLibrary(keys, film); if (it) inLib++; return aiCard(film, it, host); });
    if (!A.busy && A.items.length) {
      kids.push(h('div', { class: 'row find-status' }, [
        h('span', { class: 'small muted', text: 'По запросу «' + A.asked + '»: ' + A.items.length + (inLib ? ' · ' + inLib + ' уже в медиатеке' : '') }),
        h('div', { class: 'spacer' }),
        btn('small', 'dice', 'Другие варианты', function () { runAi(A.asked, true); })
      ]));
    }
    kids.push(h('div', { class: 'ai-cards' + (A.busy ? ' dim' : '') }, cards));
    return h('div', {}, kids);
  }

  // Пока нет описания, оставляем текущий экран (или предыдущую версию) на месте.
  var pendingSheet = null;
  function cancelSheetLoad() {
    if (!pendingSheet) return;
    clearTimeout(pendingSheet.timeout);
    pendingSheet = null;
    app.removeAttribute('aria-busy');
  }
  app.addEventListener('click', cancelSheetLoad, true);
  app.addEventListener('input', cancelSheetLoad, true);

  function openSheet(it, opts) {
    var versions = catalogGroupOf(it);
    var current = S.room.file && resolve(S.room.file.key);
    var preferred = isMovie(it) && current && versions.includes(current.it) ? current.it : versions[0];
    loadSheetDetails({ it: preferred, season: null, random: !!(opts && opts.random), mine: !!(opts && opts.mine) });
  }

  function loadSheetDetails(sh) {
    cancelSheetLoad();
    var previous = S.sheet, tab = S.tab;
    function show(d) {
      if (pendingSheet !== sh) return;
      cancelSheetLoad();
      if (!S.room || S.tab !== tab || S.sheet !== previous) return;
      sh.det = d || {};
      S.sheet = sh;
      var current = app.querySelector('.scrim');
      if (current) current.replaceWith(viewSheet());
      else app.appendChild(viewSheet());
    }
    pendingSheet = sh;
    app.setAttribute('aria-busy', 'true');
    // Если источник недоступен, не блокируем выбор серии и запуск фильма.
    sh.timeout = setTimeout(function () { show(null); }, 5000);
    posters.details(sh.it).then(show, function () { show(null); });
  }

  function runtimeText(min, series) {
    if (!min) return '';
    var t = min >= 60 ? Math.floor(min / 60) + ' ч' + (min % 60 ? ' ' + min % 60 + ' мин' : '') : min + ' мин';
    return series ? 'серия ~' + t : t;
  }

  function toggleMine(it) {
    var next = !onShelf(it);
    var versions = catalogGroupOf(it);
    api('api/shelf', { id: it.m.id, ids: versions.map(function (v) { return v.m.id; }), mine: next }).then(function (result) {
      var ids = new Set((result.ids || [it.m.id]).map(String));
      S.items.forEach(function (x) { if (ids.has(String(x.m.id))) x.m.mine = next; });
      it.m.mine = next;
      invalidateLibraryCache();
      render();
      toast(next ? 'Добавлено в мою медиатеку' : 'Удалено из моей медиатеки');
    }).catch(function (e) {
      toast('Не удалось обновить: ' + errText(e), true);
    });
  }

  // Соседние сезоны могут храниться в разных раздачах. На экране у каждой серии один источник.
  function sheetSeasons(it, currentKey) {
    var seasons = new Map();
    catalogGroupOf(it).forEach(function (source) {
      entriesOf(source).forEach(function (entry) {
        var season = seasons.get(entry.season);
        if (!season) { season = new Map(); seasons.set(entry.season, season); }
        var key = entry.title ? normTitle(entry.title) : entry.episode;
        if (!season.has(key) || keyOf(source, entry) === currentKey) {
          season.set(key, Object.assign({ it: source }, entry));
        }
      });
    });
    return Array.from(seasons, function (pair) {
      return { season: pair[0], items: Array.from(pair[1].values()).sort(function (a, b) { return a.episode - b.episode; }) };
    }).sort(function (a, b) { return a.season - b.season; });
  }

  function viewSheet() {
    var sh = S.sheet, it = sh.it, host = isHost(), series = it.playable.kind === 'series';
    var mine = onShelf(it);
    var curKey = S.room.file ? S.room.file.key : '';
    var seasons = series ? sheetSeasons(it, curKey) : [];
    var selectedSeason = seasons.find(function (s) { return s.season === sh.season; });
    if (!selectedSeason && seasons.length) {
      selectedSeason = seasons.find(function (s) {
        return s.items.some(function (e) { return keyOf(e.it, e) === curKey; });
      }) || seasons[0];
      sh.season = selectedSeason.season;
    }
    var d = sh.det || {}, mt = posters.meta(it) || {}, name = titleOf(it);
    var collection = model.isCollection(it.playable, it.m);
    var poster = h('div', { class: 'sheet-poster' + (sh.random ? ' rolled' : '') });
    posterInto(poster, it);
    var close = function () { S.sheet = null; render(); };
    var original = d.original || mt.o || '';
    var rating = Number(d.rating) || mt.r || 0, year = yearOf(it);
    var genres = Array.isArray(d.genres) && d.genres.length ? d.genres : mt.g || [];
    var facts = [h('span', { class: 'tag' + (series ? '' : ' lamp'), text: typeLabel(it) }),
      year ? h('span', { text: String(year) }) : null,
      d.runtime && !collection ? h('span', { text: runtimeText(d.runtime, series) }) : null,
      series ? h('span', { text: model.seriesLine({ seasons: seasons }) }) : null,
      rating ? h('span', { class: 'ai-rating' }, [icon('star'), rating.toFixed(1)]) : null];
    var one = isMovie(it) ? entriesOf(it)[0] : null, oneKey = one ? keyOf(it, one) : '';
    var oneIn = one && inCandidates(it, oneKey);
    var busy = S.room.poll || S.room.spin;
    var kids = [
      sh.random ? h('div', { class: 'now-label', style: 'margin-bottom:10px' }, [icon('dice'), 'Случайный выбор']) : null,
      h('div', { class: 'sheet-head' }, [poster, h('div', { class: 'sheet-info' }, [
        h('h2', { text: name }),
        original && normTitle(original) !== normTitle(name) ? h('div', { class: 'small muted', text: original }) : null,
        h('div', { class: 'facts' }, facts),
        genres.length ? h('div', { class: 'small muted', text: genres.join(', ') }) : null,
        h('p', { class: 'overview' + (d.overview ? '' : ' muted'), text: d.overview || 'Описания нет.' }),
        h('div', { class: 'row' }, [
          one && host && oneKey !== curKey ? btn('lamp', 'play', 'Включить в комнате', function () { putEntry(it, one); }) : null,
          one && oneKey === curKey ? h('span', { class: 'tag lamp', text: 'Сейчас в комнате' }) : null,
          one && !busy && !oneIn ? btn('', 'vote', 'Предложить', function () { suggest(it, one); }) : null,
          oneIn ? h('span', { class: 'tag', text: 'В списке' }) : null,
          btn(mine ? 'blue' : '', 'bookmark', mine ? 'Из моей медиатеки' : 'В мою медиатеку', function () { toggleMine(it); }),
          sh.random ? btn('', 'dice', 'Крутить ещё', function () { rollRandom(it, sh.mine); }) : null
        ])
      ]), btn('icon close', 'close', null, close, { title: 'Закрыть' })])
    ];
    if (selectedSeason) kids.push(h('div', { class: 'h', text: collection ? 'Фильмы' : 'Серии' }));
    if (seasons.length > 1) {
      kids.push(h('div', { class: 'chips' }, seasons.map(function (season) {
        var s = season.season;
        return h('button', { class: 'chip' + (s === sh.season ? ' on' : ''), type: 'button', on: { click: function () { sh.season = s; render(); } } },
          [s === 0 ? 'Спецвыпуски' : 'Сезон ' + s]);
      })));
    }
    if (selectedSeason) kids.push(h('div', { class: 'files' }, selectedSeason.items.map(function (e) {
      var key = keyOf(e.it, e), current = key === curKey;
      var inList = inCandidates(e.it, key);
      var part = collection ? collectionPart(e.it, e) : null;
      var title = (collection || e.title) ? entryTitle(e.it, e, part) : '';
      return h('div', { class: 'file' + (current ? ' current' : '') }, [
        h('span', { class: 'fname', text: title || (e.season === 0 ? 'Спецвыпуск ' : 'Серия ') + e.episode }),
        part && part.runtime > 0 ? h('span', { class: 'small muted', text: runtimeText(part.runtime, false) }) : null,
        current ? h('span', { class: 'tag lamp', text: 'Сейчас' }) : null,
        !inList && !busy ? btn('small', 'vote', 'Предложить', function () { suggest(e.it, e); }) : inList ? h('span', { class: 'tag', text: 'В списке' }) : null,
        host && !current ? btn('lamp small', 'play', 'Включить в комнате', function () { putEntry(e.it, e); }) : null
      ]);
    })));
    return h('div', { class: 'scrim', on: { click: function (ev) { if (ev.target === ev.currentTarget) close(); } } }, [h('div', { class: 'sheet' }, kids)]);
  }

  function pollLeft() {
    var p = S.room && S.room.poll;
    if (!p) return '';
    return clockText(Math.max(0, Math.ceil((p.ends_at - serverNow()) / 1000)));
  }

  /** «Итог сейчас» ведущему; все у пульта проголосовали — кнопка светится. */
  function finishButton(p) {
    var any = p.tally && Object.keys(p.tally).length > 0;
    return btn((p.all_voted ? 'lamp glow' : '') + ' small', 'flag', 'Итог сейчас', function () { roomCall('poll/finish'); },
      { disabled: !any, title: any ? 'Подвести итог, не дожидаясь таймера' : 'Ещё никто не проголосовал' });
  }

  function viewPoll() {
    var r = S.room, host = isHost(), p = r.poll, spin = r.spin || reel, cands = r.candidates || [];
    // Барабан рисуется по своему снимку списка: сервер очищает предложенные сразу после итога
    if (reel) { p = null; cands = reel.cands; }
    var mode = spin ? 'roulette' : p ? 'poll' : S.pollMode;
    var roulette = mode === 'roulette';
    function modeButton(value, ico, label) {
      var selected = value === mode, id = 'poll-mode-' + value;
      return btn('poll-mode', ico, label, function () {
        if (selected) return;
        S.pollMode = value;
        render();
        document.getElementById(id)?.focus({ preventScroll: true });
      }, { id: id, 'aria-pressed': String(selected), disabled: !!(spin || p) && !selected });
    }
    var modeSwitch = h('div', { class: 'poll-mode-switch', role: 'group', 'aria-label': 'Режим выбора фильма' }, [
      modeButton('poll', 'vote', 'Голосование'),
      modeButton('roulette', 'dice', 'Рулетка')
    ]);
    var lit = reel ? reelIndex() : -1, landed = !!reel && reel.phase === 'win';
    var myVote = p && p.votes && S.me ? p.votes[S.me.id] : null;
    var total = 0;
    if (p && p.tally) Object.keys(p.tally).forEach(function (k) { total += p.tally[k]; });
    var rows = cands.map(function (c) {
      var info = resolve(c.key), n = p && p.tally ? p.tally[c.key] || 0 : 0;
      var mini = h('div', { class: 'mini' });
      if (info) posterInto(mini, info.it, true);
      var mine = myVote === c.key;
      var isWin = landed && c.key === reel.key;
      var row = h('div', { class: 'cand' + (mine ? ' mine' : '') + (isWin ? ' winner' : '') + (!landed && cands.indexOf(c) === lit ? ' lit' : ''), 'data-key': c.key }, [
        p ? h('div', { class: 'bar', style: 'width:' + (total ? Math.round(n / total * 100) : 0) + '%' }) : null,
        mini,
        h('div', { class: 'cbody' }, [h('div', { class: 'cname', text: info ? entryTitle(info.it, info.entry) : roomMediaName(c) || 'Фильм' }), h('div', { class: 'small muted', text: 'Предложил(а): ' + (c.by_name || '—') }), watchNotes(c.key)]),
        p ? h('div', { class: 'votes', text: String(n) }) : null,
        isWin ? h('span', { class: 'win-badge' }, [icon('star'), 'Выпал']) : null,
        spin ? null : p ? btn(mine ? 'blue small' : 'small', 'vote', mine ? 'Ваш голос' : 'Голосую', function () { roomCall('vote', { key: c.key }); })
          : (host || (S.me && c.by === S.me.id)) ? btn('icon small', 'close', null, function () { roomCall('unsuggest', { key: c.key }); }, { title: 'Убрать из списка' }) : null
      ]);
      return row;
    });
    var head;
    if (spin) {
      var win = landed ? (resolve(reel.key) || null) : null;
      head = h('div', { class: 'poll-head' }, [
        h('div', {}, landed
          ? [h('div', { class: 'h', text: 'Выпало: «' + (win ? entryTitle(win.it, win.entry) : roomMediaName(reel) || 'фильм') + '»' }), h('div', { class: 'muted', text: 'Включаем в комнате…' })]
          : [h('div', { class: 'h', text: 'Рулетка' }), h('div', { class: 'muted', text: 'Крутим барабан… Выпавший фильм сразу включится в комнате.' })]),
        h('div', { class: 'row poll-tools' }, [
          muteButton(),
          host && !landed && r.spin ? btn('small', 'close', 'Отменить', function () { roomCall('roulette/cancel'); }, { title: 'Остановить барабан: фильм не включится' }) : null
        ])
      ]);
    } else if (p) {
      head = h('div', { class: 'poll-head' }, [
        h('div', {}, [h('div', { class: 'h', text: 'Голосование' }), h('div', { class: 'muted', text: p.all_voted
          ? 'Все проголосовали — итог через несколько секунд. Ещё можно передумать.'
          : 'Выберите фильм. Победитель сразу включится в комнате.' })]),
        h('div', { class: 'row poll-tools' }, [
          h('span', { class: 'timer', id: 'timer', text: pollLeft() }),
          host ? finishButton(p) : null,
          host ? btn('small', 'close', 'Отменить', function () { roomCall('poll/cancel'); }) : null
        ])
      ]);
    } else {
      var hint = roulette
        ? 'Случайный фильм из списка сразу включится в комнате.'
        : 'Участники голосуют 45 секунд. Фильм с наибольшим числом голосов включится в комнате.';
      head = h('div', { class: 'poll-head' }, [
        h('div', {}, [h('div', { class: 'h', text: 'Что посмотреть?' }),
          h('div', { class: 'muted', text: cands.length < 2 ? 'Добавьте хотя бы два фильма. ' + hint : hint })]),
        h('div', { class: 'row poll-tools' }, [
          host && roulette ? select(String(spinSeconds()), SPIN_CHOICES.map(function (n) { return [String(n), n + ' с']; }),
            function (v) { setSpinSeconds(v); }, 'Сколько крутится рулетка') : null,
          host ? btn('lamp', roulette ? 'dice' : 'vote', roulette ? 'Запустить рулетку' : 'Начать голосование', function () {
            if (roulette) roomCall('roulette', { seconds: spinSeconds() });
            else roomCall('poll');
          }, { disabled: cands.length < 2 }) : null,
          btn('', 'plus', 'Предложить', function () { S.tab = 'library'; render(); }),
          roulette ? muteButton() : null
        ])
      ]);
    }
    return h('div', {}, [
      modeSwitch,
      h('div', { class: 'panel' }, [head, h('div', { style: 'height:14px' }),
        rows.length ? h('div', { class: 'cands' + (reel ? ' reel' : '') + (landed ? ' landed' : '') }, rows)
          : h('div', { class: 'empty', text: 'Пока ничего не предложено. Откройте фильм в библиотеке и нажмите «Предложить».' })])
    ]);
  }

  // ---- «Рулетка»: барабан, звук и эффект победителя ----
  // Победителя и время выбирает сервер (spin: key, started_at, ends_at). Барабан у всех идёт по часам сервера и встаёт
  // на выпавшем ровно в ends_at: в этот же миг — звук, подсветка и конфетти, без ожидания события об итоге.
  // Шаги подсветки заранее расписаны по времени: каждый следующий длиннее (замедление), последний ~0,4 с — видно,
  // как барабан «доползает» до фильма. Сервер сразу после итога чистит список, поэтому барабан рисует свой снимок.
  // Сколько крутится барабан — выбирает ведущий (сервер примет 2–30 с), помнится в браузере
  var SPIN_CHOICES = [3, 4, 6, 8, 10, 15, 20, 30], SPIN_DEFAULT = 4;
  function spinSeconds() {
    var v = SPIN_DEFAULT;
    try { v = Number(localStorage.getItem('sm.act.spin')) || SPIN_DEFAULT; } catch (e) { /* без хранилища */ }
    return SPIN_CHOICES.indexOf(v) >= 0 ? v : SPIN_DEFAULT;
  }
  function setSpinSeconds(v) { try { localStorage.setItem('sm.act.spin', String(Number(v))); } catch (e) { /* без хранилища */ } }
  var reel = null, reelSeen = '';

  /** Моменты смены подсветки (мс от старта): геометрически растущие шаги, последний ровно в dur. */
  function reelPlan(dur) {
    var d0 = 55, dl = Math.max(260, Math.min(620, dur * 0.11));
    if (dur <= dl * 2) return [dur];
    var N = Math.max(3, Math.round(1 + Math.log(dl / d0) / Math.log((dur - d0) / (dur - dl))));
    if (N * d0 >= dur) N = Math.max(1, Math.floor(dur / d0 / 2));
    var lo = 1.000001, hi = 3, r = 1;
    for (var it = 0; it < 60; it++) {
      r = (lo + hi) / 2;
      if (d0 * (Math.pow(r, N) - 1) / (r - 1) > dur) hi = r; else lo = r;
    }
    var times = [], t = 0;
    for (var i = 0; i < N; i++) { t += d0 * Math.pow(r, i); times.push(Math.round(t)); }
    times[N - 1] = dur;
    return times;
  }

  function syncReel() {
    var sp = S.room && S.room.spin;
    // Барабан пропал задолго до своего конца — ведущий его остановил (на опросе события spin_cancelled нет)
    if (!sp && reel && reel.phase === 'spin' && serverNow() < reel.start + reel.times[reel.times.length - 1] - 1000) {
      clearTimeout(reel.timer);
      reel = null;
    }
    if (!sp || !sp.key || !sp.ends_at || !sp.started_at) return;
    var id = sp.key + '@' + sp.ends_at;
    if (reel ? reel.id === id : reelSeen === id) return; // этот барабан уже идёт или уже показан
    if (reel) clearTimeout(reel.timer);
    var cands = (S.room.candidates || []).slice(), win = -1;
    cands.forEach(function (c, i) { if (c.key === sp.key) win = i; });
    if (win < 0) { cands.push({ key: sp.key, name: sp.name }); win = cands.length - 1; }
    var start = sp.started_at, times = reelPlan(Math.max(300, sp.ends_at - start)), n = cands.length;
    reel = { id: id, key: sp.key, name: sp.name, start: start, times: times, n: n, cands: cands,
      first: ((win - times.length) % n + n) % n, k: 0, phase: 'spin', timer: 0 };
    reel.k = reelStep(); // открыли посреди вращения — без пачки щелчков за пропущенное
    reelSeen = id;
    S.tab = 'poll'; S.sheet = null;
  }
  function reelStep() {
    var el = serverNow() - reel.start, k = 0;
    while (k < reel.times.length && reel.times[k] <= el) k++;
    return k;
  }
  function reelIndex() { return (reel.first + (reel.phase === 'win' ? reel.times.length : reel.k)) % reel.n; }

  /** Кадр барабана; false — встал (или его нет). */
  function reelFrame() {
    if (!reel || reel.phase !== 'spin') return false;
    var k = reelStep(), N = reel.times.length;
    if (k >= N) { landReel(); return false; }
    if (k !== reel.k) {
      reel.k = k;
      var at = reelIndex(), rows = document.querySelectorAll('.cands.reel .cand');
      for (var j = 0; j < rows.length; j++) rows[j].classList.toggle('lit', j === at);
      sfx.tick(k / N); // один щелчок на шаг, даже если кадры шли редко
    }
    return true;
  }

  function landReel() {
    reel.phase = 'win';
    sfx.win();
    var info = resolve(reel.key);
    toast('Рулетка выбрала «' + (info ? entryTitle(info.it, info.entry) : roomMediaName(reel) || 'фильм') + '» — включаем в комнате.');
    render();
    var el = document.querySelector('.cand.winner');
    if (el) confetti(el.getBoundingClientRect());
    var r = reel;
    r.timer = setTimeout(function () {
      if (reel !== r) return;
      reel = null;
      if (S.tab === 'poll') S.tab = 'now';
      render();
    }, reducedMotion() ? 1800 : 3000);
  }

  function reducedMotion() { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } }

  /** Конфетти над карточкой победителя: один холст поверх страницы на ~1,7 с, потом удаляется. */
  function confetti(rect) {
    if (reducedMotion() || !rect.width) return;
    var cv = document.createElement('canvas'), dpr = Math.min(2, window.devicePixelRatio || 1);
    var W = window.innerWidth, H = window.innerHeight, c = cv.getContext('2d');
    if (!c) return;
    cv.className = 'confetti';
    cv.width = W * dpr; cv.height = H * dpr;
    document.body.appendChild(cv);
    c.scale(dpr, dpr);
    var colors = ['#ffb02e', '#ffd27a', '#60a5fa', '#7fe0b0', '#eef0f5', '#ff9b8f'], parts = [];
    var cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    for (var i = 0; i < 90; i++) {
      var a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.15, v = 4 + Math.random() * 8;
      parts.push({ x: cx + (Math.random() - 0.5) * rect.width * 0.8, y: cy, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 2,
        w: 4 + Math.random() * 5, h: 7 + Math.random() * 6, r: Math.random() * 6.28, vr: (Math.random() - 0.5) * 0.4, col: colors[i % colors.length] });
    }
    var t0 = performance.now(), last = t0, LIFE = 1700;
    requestAnimationFrame(function f(now) {
      var el = now - t0, k = Math.min(3, (now - last) / 16.7);
      last = now;
      c.clearRect(0, 0, W, H);
      if (el > LIFE || !cv.isConnected) { cv.remove(); return; }
      c.globalAlpha = el > LIFE - 450 ? (LIFE - el) / 450 : 1;
      for (var i = 0; i < parts.length; i++) {
        var p = parts[i], fl = Math.abs(Math.cos(p.r * 1.7));
        p.vy += 0.3 * k; p.vx *= Math.pow(0.985, k); p.vy *= Math.pow(0.985, k);
        p.x += p.vx * k; p.y += p.vy * k; p.r += p.vr * k;
        c.save(); c.translate(p.x, p.y); c.rotate(p.r);
        c.fillStyle = p.col; c.fillRect(-p.w / 2, -p.h * fl / 2, p.w, p.h * fl + 0.6);
        c.restore();
      }
      requestAnimationFrame(f);
    });
  }

  /** Звуки рулетки: синтез WebAudio, без файлов. Браузер разрешает звук после первого нажатия на странице. */
  var sfx = (function () {
    var ctx = null, out = null, noise = null, muted = false;
    try { muted = localStorage.getItem('sm.act.mute') === '1'; } catch (e) { /* без хранилища */ }
    function get() {
      if (!ctx) {
        var C = window.AudioContext || window.webkitAudioContext;
        if (!C) return null;
        try { ctx = new C(); } catch (e) { return null; }
        out = ctx.createGain();
        out.gain.value = 0.5; // общая громкость — умеренная
        out.connect(ctx.destination);
        noise = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.05), ctx.sampleRate);
        var d = noise.getChannelData(0);
        for (var i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
      }
      if (ctx.state === 'suspended') ctx.resume().catch(function () {});
      return ctx;
    }
    function unlock() { get(); }
    ['pointerdown', 'keydown', 'touchend'].forEach(function (e) { document.addEventListener(e, unlock, { capture: true, passive: true }); });
    function ready() { if (muted) return null; var c = get(); return c && c.state === 'running' ? c : null; }
    function tone(c, f, t, dur, type, vol, f2) {
      var o = c.createOscillator(), g = c.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f, t);
      if (f2) o.frequency.exponentialRampToValueAtTime(f2, t + dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(out);
      o.onended = function () { o.disconnect(); g.disconnect(); };
      o.start(t); o.stop(t + dur + 0.03);
    }
    return {
      muted: function () { return muted; },
      setMuted: function (m) {
        muted = !!m;
        try { localStorage.setItem('sm.act.mute', muted ? '1' : '0'); } catch (e) { /* без хранилища */ }
      },
      /** Щелчок храповика; p — доля пути (0…1): к концу ниже и глуше. */
      tick: function (p) {
        var c = ready();
        if (!c) return;
        var t = c.currentTime, s = c.createBufferSource(), bp = c.createBiquadFilter(), g = c.createGain();
        s.buffer = noise;
        bp.type = 'bandpass'; bp.frequency.value = 3200 - 1400 * p; bp.Q.value = 1.6;
        g.gain.setValueAtTime(0.5, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.035);
        s.connect(bp); bp.connect(g); g.connect(out);
        s.onended = function () { s.disconnect(); bp.disconnect(); g.disconnect(); };
        s.start(t); s.stop(t + 0.05);
        tone(c, 900 - 300 * p, t, 0.04, 'triangle', 0.1, 500);
      },
      /** Победа: короткое восходящее арпеджио и «искры» сверху. */
      win: function () {
        var c = ready();
        if (!c) return;
        var t = c.currentTime + 0.01;
        tone(c, 140, t, 0.18, 'sine', 0.3, 70);
        [523.25, 659.25, 783.99, 1046.5].forEach(function (f, i) {
          tone(c, f, t + i * 0.085, i === 3 ? 0.9 : 0.32, 'triangle', 0.2);
        });
        [2093, 2637, 3136, 2637, 3520].forEach(function (f, i) {
          tone(c, f, t + 0.34 + i * 0.07, 0.35, 'sine', 0.045);
        });
      }
    };
  })();

  function muteButton() {
    var m = sfx.muted();
    return btn('icon small', m ? 'mute' : 'sound', null, function () {
      sfx.setMuted(!m);
      if (m) sfx.tick(0);
      render();
    }, { title: m ? 'Включить звук рулетки' : 'Выключить звук рулетки', 'aria-pressed': m ? 'true' : 'false' });
  }

  // Раз в секунду — только часы и таймер, без перерисовки страницы
  function tick() {
    var c = document.getElementById('clock'), slider = document.getElementById('seek');
    if (c && !(slider && slider.matches(':active'))) {
      var pos = roomPos();
      c.textContent = clockText(pos, S.room && S.room.host_duration_ms >= 3600000);
      if (slider) slider.value = Math.floor(pos);
    }
    var t = document.getElementById('timer');
    if (t) t.textContent = pollLeft();
  }

  // ---- запуск ----
  function bootLine(text, bad) {
    var l = document.getElementById('boot-line');
    if (l) { l.textContent = text; l.className = 'boot-line' + (bad ? ' bad' : ''); }
  }

  var roomTimersStarted = false, tickTimer = 0, libraryPollTimer = 0;
  function stopRoomTimers() {
    clearInterval(tickTimer); tickTimer = 0;
    clearInterval(libraryPollTimer); libraryPollTimer = 0;
    clearTimeout(libraryRetryTimer); libraryRetryTimer = 0;
    clearTimeout(streamFallbackTimer); streamFallbackTimer = 0;
    clearTimeout(streamRetryTimer); streamRetryTimer = 0;
    clearTimeout(memberRefresh); memberRefresh = 0;
    clearTimeout(searchTimer); searchTimer = 0;
    clearTimeout(mineSearchTimer); mineSearchTimer = 0;
    libraryRefreshQueued = false;
    roomTimersStarted = false;
  }
  function activateRoom(r, linked) {
    S.closed = false;
    S.linkedRoom = linked;
    S.libraryRev = r.library_rev || 0;
    S.roomVoice = !!D.info.channelId && (!linked || D.info.channelId === r.channel_id);
    noteServerTime(r.server_time);
    if (r.me) S.me = r.me;
    if (linked) {
      setRoom(r.room);
      startStream();
    } else {
      S.room = r.room;
      bootLine('Загружаем медиатеку…');
    }
    if (S.roomVoice) loadDuck().then(render);
    syncRoomVoice();
    return loadLibrary().catch(function (e) {
      toast('Медиатека не загрузилась: ' + errText(e), true);
    }).then(function () {
      downloads.start();
      render();
      if (!linked && S.room) startStream();
      if (roomTimersStarted) return;
      roomTimersStarted = true;
      tickTimer = setInterval(tick, 1000);
      // Медиатека меняется (редкий резерв для раздач, добавленных напрямую в AllDebrid).
      libraryPollTimer = setInterval(function () { if (S.room) refreshLibraryQueued(); }, 5 * 60 * 1000);
    });
  }

  function openChannelRoom() {
    bootLine('Открываем комнату канала…');
    return api('api/activity/room', { channel_id: D.info.channelId }).then(function (r) {
      return activateRoom(r, false);
    });
  }

  function openLinkedRoom(id) {
    S.linkedRoom = true;
    bootLine('Открываем киновечер…');
    return api(roomPath(id)).then(function (r) {
      return activateRoom(r, true);
    }, function (e) {
      if (e.status !== 404) throw e;
      roomClosed();
    });
  }

  function openLinkedRecap(year) {
    var reopen = btn('lamp', null, 'Открыть итоги снова', function () { recap.open(year); }, { 'aria-haspopup': 'dialog' });
    app.replaceChildren(h('main', { class: 'boot' }, [
      h('h1', { class: 'h', text: 'Итоги года · ' + year }),
      h('div', { class: 'row' }, [
        reopen,
        linkedVoiceButton('Перейти в комнату', '')
      ])
    ]));
    reopen.focus();
    recap.open(year);
  }

  function boot() {
    if (!D.inDiscord) {
      bootLine('Это страница для Discord. Зайдите в голосовой канал, нажмите «Активности» и выберите Suslik Media.');
      return;
    }
    var link = parseCustomId(D.info.customId);
    api('api/activity/config', undefined, true).then(function (cfg) {
      if (!cfg.client_id || !cfg.enabled) throw new Error('На сервере не настроен вход через Discord.');
      S.clientId = cfg.client_id;
      S.recapLinkId = cfg.recap_link_id || null;
      S.roomLinkId = cfg.room_link_id || null;
      return D.start(S.clientId);
    }).then(function () {
      if (!link && !D.info.channelId) throw new Error('Запустите Activity в голосовом канале: комната привязывается к нему.');
      bootLine('Входим через Discord…');
      return login();
    }).then(function () {
      if (link && link.type === 'recap') return openLinkedRecap(link.year);
      if (link && link.type === 'room') return openLinkedRoom(link.roomId);
      return openChannelRoom();
    }).catch(function (e) { bootLine(errText(e), true); });
  }

  // Activity закрыли (Discord прислал CLOSE или страницу выгружают): ключ Activity больше не нужен — отзываем его
  // на сервере, а не ждём, пока истечёт. Каждый запуск всё равно входит заново; вернулись из кэша страницы — api()
  // на 401 войдёт сам
  function logout() {
    stopPolling();
    stopRoomTimers();
    downloads.stop();
    var stopSpeakers = voice.takeTalking();
    var token = S.token;
    if (!token) return;
    var roomId = S.room ? S.room.id : '';
    var hadVoice = Boolean(S.roomVoice);
    S.token = null;
    recap.setSession({});
    try {
      var headers = { Authorization: 'Bearer ' + token };
      var opts = { method: 'POST', headers: headers, keepalive: true };
      if (roomId) {
        var payload = { room_id: roomId };
        if (hadVoice && stopSpeakers.length) payload.stop_speakers = stopSpeakers;
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(payload);
      }
      fetch('api/auth/discord/activity/logout', opts).catch(function () {});
    } catch (e) { /* выгрузка */ }
  }
  D.onClose(function () { if (S.stream) S.stream.abort(); logout(); });
  window.addEventListener('pagehide', function (e) { if (!e.persisted) logout(); });
  document.addEventListener('visibilitychange', function () {
    if (!S.pollTimer || !S.room || !S.token) return;
    var wasBusy = Boolean(refreshing);
    var hiding = Boolean(document.hidden);
    var p = refreshRoom();
    if (hiding && wasBusy) p.then(function () { if (document.hidden && S.pollTimer && S.room && S.token) refreshRoom(); });
  });

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    cancelSheetLoad();
    if (S.sheet) { S.sheet = null; render(); return; }
    if (!S.soundOpen || e.defaultPrevented || document.querySelector('dialog[open]')) return;
    var sound = app.querySelector('.sound-toggle');
    if (sound) { sound.click(); sound.focus(); }
  });
  boot();
})();

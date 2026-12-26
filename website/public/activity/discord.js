/*
 * Связь с клиентом Discord изнутри Activity (iframe): то же, что делает @discord/embedded-app-sdk (2.x), но без сборщика —
 * рукопожатие, ожидание READY и команды postMessage-ом. Нужны AUTHORIZE, AUTHENTICATE, SET_ACTIVITY, OPEN_EXTERNAL_LINK
 * SHARE_LINK и SUBSCRIBE (SPEAKING_START / SPEAKING_STOP — кто говорит в канале, для приглушения фильма).
 * Протокол: [opcode, payload]; 0 — рукопожатие, 1 — кадр (команда/ответ/событие), 2 — закрытие, 3 — HELLO (старый).
 */
(function (g) {
  'use strict';
  var HANDSHAKE = 0, FRAME = 1, CLOSE = 2;
  var ORIGINS = [g.location.origin, 'https://discord.com', 'https://discordapp.com', 'https://ptb.discord.com',
    'https://ptb.discordapp.com', 'https://canary.discord.com', 'https://canary.discordapp.com', 'null'];

  var params = new URLSearchParams(g.location.search);
  var info = {
    frameId: params.get('frame_id'),
    instanceId: params.get('instance_id'),
    channelId: params.get('channel_id'),
    guildId: params.get('guild_id'),
    customId: params.get('custom_id') || '',
    linkId: params.get('link_id') || '',
    platform: params.get('platform') === 'mobile' ? 'mobile' : 'desktop',
    mobileVersion: params.get('mobile_app_version') || ''
  };
  var inDiscord = !!(info.frameId && info.instanceId && g.parent && g.parent !== g);

  var source = null, target = '*', pending = {}, ready = null, readyResolve = null, onClose = null, listeners = {};

  function nonce() {
    if (g.crypto && g.crypto.randomUUID) return g.crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
  }

  // 'null' в ORIGINS — как в официальном SDK: мобильный клиент Discord шлёт кадры из WebView без origin. Поэтому
  // смотрим и на отправителя: только окно Discord, с которым шло рукопожатие, или сам WebView (кадр, внедрённый
  // мобильным клиентом, приходит от этого же окна или без source). Чужой iframe с origin 'null' — мимо.
  function fromDiscord(ev) {
    if (ORIGINS.indexOf(ev.origin) < 0) return false;
    return ev.source === source || ev.source === g || ev.source == null;
  }

  function onMessage(ev) {
    if (!fromDiscord(ev)) return;
    var t = ev.data;
    if (!Array.isArray(t)) return;
    var op = t[0], p = t[1] || {};
    if (op === CLOSE) { if (onClose) onClose(p); return; }
    if (op !== FRAME) return;
    if (p.cmd === 'DISPATCH') {
      if (p.evt === 'READY' && readyResolve) { readyResolve(p.data || {}); readyResolve = null; return; }
      var f = listeners[p.evt];
      if (f) { try { f(p.data || {}); } catch (e) { /* ошибка обработчика не ломает связь */ } }
      return;
    }
    var w = p.nonce && pending[p.nonce];
    if (!w) return;
    delete pending[p.nonce];
    if (p.evt === 'ERROR') w.reject(p.data || { message: 'Discord: ошибка' });
    else w.resolve(p.data || {});
  }

  /** Рукопожатие; промис — когда клиент Discord прислал READY. */
  function start(clientId) {
    if (ready) return ready;
    if (!inDiscord) return (ready = Promise.reject(new Error('not_in_discord')));
    source = g.parent.opener || g.parent;
    // postMessage сам берёт origin из адреса; приводим явно, чтобы не зависеть от разбора
    target = '*';
    try { if (document.referrer) target = new URL(document.referrer).origin; } catch (e) { /* остаётся '*' */ }
    g.addEventListener('message', onMessage);
    ready = new Promise(function (resolve, reject) {
      readyResolve = resolve;
      setTimeout(function () { if (readyResolve) { readyResolve = null; reject(new Error('Discord не ответил.')); } }, 20000);
    });
    var hs = { v: 1, encoding: 'json', client_id: clientId, frame_id: info.frameId };
    var mobileMajor = parseInt(info.mobileVersion.split('.')[0], 10);
    if (info.platform === 'desktop' || mobileMajor >= 250) hs.sdk_version = '2.4.0';
    source.postMessage([HANDSHAKE, hs], target);
    return ready;
  }

  function command(cmd, args, evt) {
    if (!source) return Promise.reject(new Error('Discord ещё не готов.'));
    var n = nonce();
    return new Promise(function (resolve, reject) {
      pending[n] = { resolve: resolve, reject: reject };
      var frame = { cmd: cmd, args: args || {}, nonce: n };
      if (evt) frame.evt = evt;
      source.postMessage([FRAME, frame], target);
    });
  }

  g.SMDiscord = {
    info: info,
    inDiscord: inDiscord,
    start: start,
    /** Одноразовый код OAuth2 (окно согласия Discord покажет сам, если нужно). */
    authorize: function (clientId, scopes) {
      return command('AUTHORIZE', { client_id: clientId, response_type: 'code', state: '', prompt: 'none', scope: scopes });
    },
    /** Вход клиента Discord токеном OAuth2: нужен командам со scope (SET_ACTIVITY — rpc.activities.write). */
    authenticate: function (accessToken) { return command('AUTHENTICATE', { access_token: accessToken }); },
    /** Статус в профиле и в голосовом канале («Смотрит …»); null — убрать свой. */
    setActivity: function (activity) { return command('SET_ACTIVITY', { activity: activity }); },
    /** Ссылка во внешнем браузере (Discord спросит «Покинуть Discord?»). */
    openExternal: function (url) { return command('OPEN_EXTERNAL_LINK', { url: url }); },
    shareLink: function (opts) {
      var args = { message: String((opts && opts.message) || '').slice(0, 1000) };
      if (opts && opts.customId) args.custom_id = String(opts.customId).slice(0, 64);
      var share = opts && opts.linkId
        ? command('SHARE_LINK', { ...args, link_id: String(opts.linkId) })
        : command('SHARE_LINK', args);
      if (opts && opts.linkId && args.custom_id) {
        share = share.catch(function () { return command('SHARE_LINK', args); });
      }
      return share.catch(function (error) {
        console.warn('Discord отклонил SHARE_LINK', error.code);
        throw error;
      });
    },
    /** Подписка на событие клиента (DISPATCH evt): f(data) на каждое. Нужен вход AUTHENTICATE с нужным scope. */
    subscribe: function (evt, args, f) {
      listeners[evt] = f;
      return command('SUBSCRIBE', args, evt);
    },
    onClose: function (f) { onClose = f; }
  };
})(window);

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadSearchTab(itemsRef, apiMock) {
  let refreshes = 0;
  function makeEl(tag, attrs, children) {
    const el = {
      tag,
      attrs: Object.assign({}, attrs || {}),
      children: [],
      text: (attrs && attrs.text) || '',
      onclick: attrs && attrs.onclick,
      setAttribute(k, v) { this.attrs[k] = v; },
      appendChild(c) { if (c) this.children.push(c); return c; }
    };
    (children || []).forEach((c) => { if (c) el.children.push(c); });
    return el;
  }
  const searchcore = require('../js/searchcore.js');
  const ctx = {
    window: null,
    Date,
    setTimeout,
    SM: {
      api: apiMock,
      ui: {
        h: makeEl,
        button(label, fn, cls) { return makeEl('button', { class: cls, text: label, onclick: fn }); },
        field(ph, onGo, val) {
          let cur = val || '';
          const el = makeEl('input', { placeholder: ph });
          el.value = () => cur;
          el.setValue = (v) => { cur = v; };
          el.go = () => onGo(cur);
          return el;
        }
      },
      model: { formatBytes: (n) => `${n} B` },
      searchcore,
      support: { checkFile: () => ({ level: 'ok', text: '' }) },
      app: {
        items: () => itemsRef.current,
        tabIs: () => true,
        refreshTab: () => { refreshes++; },
        libraryChanged: () => {}
      }
    }
  };
  ctx.window = ctx;
  const code = fs.readFileSync(path.join(__dirname, '../js/search.js'), 'utf8');
  vm.runInNewContext(code, ctx);
  return {
    tab: ctx.SM.tabs.search,
    refreshes: () => refreshes,
    render() {
      const box = makeEl('div');
      ctx.SM.tabs.search.render(box);
      return box;
    }
  };
}

function findAll(node, pred, out = []) {
  if (!node) return out;
  if (pred(node)) out.push(node);
  (node.children || []).forEach((c) => findAll(c, pred, out));
  return out;
}

test('поиск Tizen: статус «уже в медиатеке» сбрасывается после удаления фильма и разрешает повторное добавление', async () => {
  const itemsRef = { current: [] };
  let addCalls = 0;
  const apiMock = {
    get: async () => ({
      tookMs: 120,
      providers: [{ name: 'Rutor', ok: true, count: 1 }],
      results: [{ id: 'hit_1', title: 'Matrix (1999) BDRip 1080p', size: 1000, seeders: 10, leechers: 2, kind: 'movie', source: 'Rutor' }]
    }),
    post: async (url) => {
      assert.equal(url, '/api/search/add');
      addCalls++;
      return { id: 777, ready: true };
    },
    describe: (e) => String(e)
  };

  const env = loadSearchTab(itemsRef, apiMock);
  // 1. Выполняем поиск
  let box = env.render();
  const input = findAll(box, (n) => n.attrs['data-key'] === 'q')[0];
  input.setValue('Matrix');
  input.go();
  await new Promise((r) => setImmediate(r));

  // 2. Добавляем раздачу (сервер отвечает ready: true, id: 777)
  box = env.render();
  const row1 = findAll(box, (n) => n.attrs['data-key'] === 'rhit_1')[0];
  assert.ok(row1);
  row1.onclick();
  await new Promise((r) => setImmediate(r));
  assert.equal(addCalls, 1);

  // До первого обновления библиотеки (пока 777 ещё не появился в items) заметка НЕ должна сбрасываться
  env.tab.syncLibrary();
  box = env.render();
  let notes = findAll(box, (n) => (n.attrs.class || '').includes('note'));
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /уже в медиатеке/);

  // Повторный клик, пока фильм в медиатеке, не шлёт второй запрос
  findAll(box, (n) => n.attrs['data-key'] === 'rhit_1')[0].onclick();
  await new Promise((r) => setImmediate(r));
  assert.equal(addCalls, 1);

  // 3. Библиотека обновилась: раздача 777 появилась
  itemsRef.current = [{ m: { id: 777 } }];
  env.tab.syncLibrary();
  box = env.render();
  notes = findAll(box, (n) => (n.attrs.class || '').includes('note'));
  assert.equal(notes.length, 1);

  // 4. Фильм удалён из библиотеки -> заметка сбрасывается, повторное добавление работает
  itemsRef.current = [];
  env.tab.syncLibrary();
  box = env.render();
  notes = findAll(box, (n) => (n.attrs.class || '').includes('note'));
  assert.equal(notes.length, 0);

  findAll(box, (n) => n.attrs['data-key'] === 'rhit_1')[0].onclick();
  await new Promise((r) => setImmediate(r));
  assert.equal(addCalls, 2);
});

test('поиск Tizen: отмена активной загрузки сразу очищает статус и разрешает добавить снова', async () => {
  const itemsRef = { current: [] };
  let addCalls = 0;
  const apiMock = {
    get: async (url) => {
      if (url.startsWith('/api/search?')) {
        return {
          tookMs: 50,
          providers: [{ name: 'Rutor', ok: true, count: 1 }],
          results: [{ id: 'hit_dl', title: 'Inception (2010) BDRip 1080p', size: 2000, seeders: 20, leechers: 3, kind: 'movie', source: 'Rutor' }]
        };
      }
      const err = new Error('This magnet does not exist');
      err.code = 502;
      throw err;
    },
    post: async () => {
      addCalls++;
      return { id: 888, ready: false };
    },
    describe: (e) => String(e)
  };

  const env = loadSearchTab(itemsRef, apiMock);
  let box = env.render();
  const input = findAll(box, (n) => n.attrs['data-key'] === 'q')[0];
  input.setValue('Inception');
  input.go();
  await new Promise((r) => setImmediate(r));

  box = env.render();
  findAll(box, (n) => n.attrs['data-key'] === 'rhit_dl')[0].onclick();
  await new Promise((r) => setImmediate(r));
  assert.equal(addCalls, 1);

  box = env.render();
  let notes = findAll(box, (n) => (n.attrs.class || '').includes('note'));
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /идёт загрузка/);

  // Отменяем загрузку: статус сразу исчезает, повторный клик снова запускает добавление
  env.tab.onRemoved(888);
  box = env.render();
  notes = findAll(box, (n) => (n.attrs.class || '').includes('note'));
  assert.equal(notes.length, 0);

  findAll(box, (n) => n.attrs['data-key'] === 'rhit_dl')[0].onclick();
  await new Promise((r) => setImmediate(r));
  assert.equal(addCalls, 2);
  env.tab.onRemoved(888); // остановить таймер опроса
});

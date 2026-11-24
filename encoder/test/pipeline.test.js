'use strict';

// Конвейер runLoop: следующее задание кодируется, пока предыдущее выгружается; кодирует одно, выгружает одно, по очереди.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runLoop, RESTART_MARK } = require('../src/worker');

const log = { info() {}, warn() {}, error() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(jobs, { encodeMs = 30, uploadMs = 60 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pipe-'));
  const queue = [...jobs];
  const events = [];
  let encoding = 0, uploading = 0, maxEnc = 0, maxUp = 0, maxActive = 0, active = 0;
  const api = { next: async () => queue.shift() || null };
  const processFn = async (job, ctx) => {
    active++; maxActive = Math.max(maxActive, active);
    encoding++; maxEnc = Math.max(maxEnc, encoding);
    events.push(`${job.job_id}:encode`);
    await wait(encodeMs);
    encoding--;
    if (job.fail) { active--; return { result: 'failed' }; }
    await ctx.beforeUpload();
    uploading++; maxUp = Math.max(maxUp, uploading);
    events.push(`${job.job_id}:upload`);
    await wait(uploadMs);
    uploading--;
    events.push(`${job.job_id}:done`);
    ctx.afterUpload();
    active--;
    return { result: 'done' };
  };
  const stats = () => ({ maxEnc, maxUp, maxActive });
  return { tmp, api, processFn, events, stats };
}

test('конвейер: B кодируется, пока A выгружается; одно кодирование, одна выгрузка, выгрузки по очереди', async () => {
  const { tmp, api, processFn, events, stats } = setup([{ job_id: 'A' }, { job_id: 'B' }, { job_id: 'C' }]);
  try {
    const results = [];
    const t0 = Date.now();
    const loop = runLoop({ cfg: { workDir: tmp, idleSec: 0.02, errorSec: 0.01 }, api, log, processFn, onResult: (r, j) => results.push(j.job_id) });
    // дождаться, пока всё сделается, и остановить цикл меткой перезапуска
    while (results.length < 3) await wait(1);
    const ms = Date.now() - t0;
    fs.writeFileSync(path.join(tmp, RESTART_MARK), '');
    assert.equal(await loop, 'restart');
    assert.ok(events.indexOf('B:encode') < events.indexOf('A:done'), `B кодируется во время выгрузки A: ${events}`);
    assert.ok(events.indexOf('B:upload') > events.indexOf('A:done'), `выгрузки по очереди: ${events}`);
    assert.deepEqual(stats(), { maxEnc: 1, maxUp: 1, maxActive: 3 });
    // последовательно было бы 3 × (30 + 60) = 270 мс; с конвейером — около 30 + 3 × 60
    assert.ok(ms < 260, `время ${ms} мс`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function runAll(jobs, cfg, timing) {
  const s = setup(jobs, timing);
  try {
    const results = [];
    const loop = runLoop({ cfg: { workDir: s.tmp, idleSec: 0.02, errorSec: 0.01, ...cfg }, api: s.api, log, processFn: s.processFn, onResult: (r, j) => results.push(j.job_id) });
    while (results.length < jobs.length) await wait(5);
    fs.writeFileSync(path.join(s.tmp, RESTART_MARK), '');
    await loop;
    return { events: s.events, stats: s.stats() };
  } finally {
    fs.rmSync(s.tmp, { recursive: true, force: true });
  }
}
const five = () => ['A', 'B', 'C', 'D', 'E'].map((job_id) => ({ job_id }));

test('конвейер: выгрузка медленнее кодирования — кодирование не стоит, закодированные ждут в очереди выгрузки', async () => {
  const { events, stats } = await runAll(five(), {}, { encodeMs: 10, uploadMs: 80 });
  // пока A выгружается, закодированы B, C и D (очередь выгрузки — 3), E — когда A выгружен
  for (const j of ['B', 'C', 'D']) assert.ok(events.indexOf(`${j}:encode`) < events.indexOf('A:done'), `${j}: ${events}`);
  assert.ok(events.indexOf('E:encode') > events.indexOf('A:done'), `${events}`);
  assert.equal(stats.maxEnc, 1);
  assert.equal(stats.maxUp, 1);
  assert.equal(stats.maxActive, 4); // одно выгружается и три ждут
  // выгрузки по порядку
  const ups = events.filter((e) => e.endsWith(':upload')).map((e) => e[0]).join('');
  assert.equal(ups, 'ABCDE');
});

test('конвейер: SM_UPLOAD_QUEUE=1 — как прежде, ждёт выгрузки не больше одного', async () => {
  const { events, stats } = await runAll(five().slice(0, 3), { uploadQueue: 1 }, { encodeMs: 10, uploadMs: 80 });
  assert.ok(events.indexOf('C:encode') > events.indexOf('A:done'), `${events}`);
  assert.equal(stats.maxActive, 2);
});

test('конвейер: мало места на диске — новое не берётся, пока выгрузка не освободит место', async () => {
  let free = 10 * 1024 ** 3; // 10 ГБ < 30
  const { events, stats } = await runAll(five().slice(0, 3), { freeBytes: () => free }, { encodeMs: 10, uploadMs: 60 });
  assert.ok(events.indexOf('B:encode') > events.indexOf('A:done'), `${events}`);
  assert.equal(stats.maxActive, 1);
  // место есть — берётся сразу
  free = 100 * 1024 ** 3;
  const ok = await runAll(five().slice(0, 3), { freeBytes: () => free }, { encodeMs: 10, uploadMs: 60 });
  assert.ok(ok.events.indexOf('C:encode') < ok.events.indexOf('A:done'), `${ok.events}`);
});

test('конвейер: ошибка до выгрузки освобождает очередь; SM_PIPELINE=0 и once — по одному', async () => {
  const s1 = setup([{ job_id: 'A', fail: true }, { job_id: 'B' }]);
  try {
    const results = [];
    const loop = runLoop({ cfg: { workDir: s1.tmp, idleSec: 0.02, errorSec: 0.01 }, api: s1.api, log, processFn: s1.processFn, onResult: (r, j) => results.push(`${j.job_id}:${r.result}`) });
    while (results.length < 2) await wait(5);
    fs.writeFileSync(path.join(s1.tmp, RESTART_MARK), '');
    await loop;
    assert.deepEqual(results, ['A:failed', 'B:done']);
  } finally {
    fs.rmSync(s1.tmp, { recursive: true, force: true });
  }
  const s2 = setup([{ job_id: 'A' }, { job_id: 'B' }]);
  try {
    const results = [];
    const loop = runLoop({ cfg: { workDir: s2.tmp, idleSec: 0.02, errorSec: 0.01, pipeline: false }, api: s2.api, log, processFn: s2.processFn, onResult: (r, j) => results.push(j.job_id) });
    while (results.length < 2) await wait(5);
    fs.writeFileSync(path.join(s2.tmp, RESTART_MARK), '');
    await loop;
    assert.ok(s2.events.indexOf('B:encode') > s2.events.indexOf('A:done'), `${s2.events}`);
    assert.equal(s2.stats().maxActive, 1);
  } finally {
    fs.rmSync(s2.tmp, { recursive: true, force: true });
  }
});

test('конвейер: задание «звук» не выгружается одновременно с видео (rrsync на CDN — один сеанс)', async () => {
  const { tmp, api, processFn, events, stats } = setup([{ job_id: 'V' }, { job_id: 'A1', type: 'audio' }, { job_id: 'A2', type: 'audio' }], { encodeMs: 10, uploadMs: 60 });
  try {
    const results = [];
    const loop = runLoop({ cfg: { workDir: tmp, idleSec: 0.02, errorSec: 0.01 }, api, log, processFn, onResult: (r, j) => results.push(j.job_id) });
    while (results.length < 3) await wait(5);
    fs.writeFileSync(path.join(tmp, RESTART_MARK), '');
    await loop;
    assert.equal(stats().maxUp, 1);
    assert.ok(events.indexOf('A1:upload') > events.indexOf('V:done'), `${events}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('конвейер: SM_UPLOAD_CONCURRENCY=3 — до трёх готовых заданий выгружаются одновременно', async () => {
  const { events, stats } = await runAll(five(), { uploadConcurrency: 3 }, { encodeMs: 10, uploadMs: 90 });
  assert.equal(stats.maxEnc, 1, 'кодируется по-прежнему один фильм за раз');
  assert.equal(stats.maxUp, 3, 'три выгрузки идут одновременно');
  // B и C начинают выгрузку до завершения A, а D ждёт освобождения слота
  assert.ok(events.indexOf('B:upload') < events.indexOf('A:done'), `${events}`);
  assert.ok(events.indexOf('C:upload') < events.indexOf('A:done'), `${events}`);
  assert.ok(events.indexOf('D:upload') > events.indexOf('A:done'), `${events}`);
});

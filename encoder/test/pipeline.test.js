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
    assert.deepEqual(stats(), { maxEnc: 1, maxUp: 1, maxActive: 2 });
    // последовательно было бы 3 × (30 + 60) = 270 мс; с конвейером — около 30 + 3 × 60
    assert.ok(ms < 260, `время ${ms} мс`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('конвейер: выгрузка медленнее кодирования — закодированное ждёт, третье не берётся раньше времени', async () => {
  const { tmp, api, processFn, events, stats } = setup([{ job_id: 'A' }, { job_id: 'B' }, { job_id: 'C' }], { encodeMs: 10, uploadMs: 80 });
  try {
    const results = [];
    const loop = runLoop({ cfg: { workDir: tmp, idleSec: 0.02, errorSec: 0.01 }, api, log, processFn, onResult: (r, j) => results.push(j.job_id) });
    while (results.length < 3) await wait(5);
    fs.writeFileSync(path.join(tmp, RESTART_MARK), '');
    await loop;
    // C берётся только когда A выгружен (B к этому времени ждал очереди)
    assert.ok(events.indexOf('C:encode') > events.indexOf('A:done'), `${events}`);
    assert.equal(stats().maxActive, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

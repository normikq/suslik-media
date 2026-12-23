'use strict';

// Параллельное кодирование звука: пока кодируется фильм, можно одновременно кодировать audio-задание.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runLoop, RESTART_MARK } = require('../src/worker');

const log = { info() {}, warn() {}, error() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(jobs, { kindsOk = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-paudio-'));
  const queue = [...jobs];
  const events = [];
  const calls = [];
  let videoEnc = 0, audioEnc = 0, uploading = 0;
  let maxVideoEnc = 0, maxAudioEnc = 0, maxUp = 0;

  const api = {
    kindsOk,
    calls,
    next: async (kinds) => {
      calls.push(kinds ?? 'any');
      const idx = queue.findIndex((job) => {
        if (kinds === 'audio') return job.type === 'audio';
        if (kinds === 'video') return job.type !== 'audio';
        return true;
      });
      if (idx === -1) return null;
      return queue.splice(idx, 1)[0];
    },
  };

  const processFn = async (job, ctx) => {
    const isAudio = job.type === 'audio';
    if (isAudio) {
      audioEnc++;
      maxAudioEnc = Math.max(maxAudioEnc, audioEnc);
    } else {
      videoEnc++;
      maxVideoEnc = Math.max(maxVideoEnc, videoEnc);
    }
    events.push(`${job.job_id}:encode`);
    await wait(job.encodeMs ?? 30);
    if (isAudio) audioEnc--;
    else videoEnc--;
    events.push(`${job.job_id}:encoded`);

    await ctx.beforeUpload();
    uploading++;
    maxUp = Math.max(maxUp, uploading);
    events.push(`${job.job_id}:upload`);
    await wait(job.uploadMs ?? 20);
    uploading--;
    events.push(`${job.job_id}:done`);
    ctx.afterUpload();
    return { result: 'done' };
  };

  const stats = () => ({ maxVideoEnc, maxAudioEnc, maxUp });
  return { tmp, api, processFn, events, stats };
}

test('звук кодируется параллельно с фильмом, когда сервер понимает kinds', async () => {
  const { tmp, api, processFn, events, stats } = setup(
    [{ job_id: 'V', encodeMs: 120 }, { job_id: 'A', type: 'audio', encodeMs: 20 }],
    { kindsOk: true }
  );
  try {
    const results = [];
    const loop = runLoop({
      cfg: { workDir: tmp, idleSec: 0.02, errorSec: 0.01 },
      api,
      log,
      processFn,
      onResult: (r, j) => results.push(j.job_id),
    });
    while (results.length < 2) await wait(5);
    fs.writeFileSync(path.join(tmp, RESTART_MARK), '');
    await loop;

    assert.ok(events.indexOf('A:encode') < events.indexOf('V:encoded'), `${events}`);
    assert.deepEqual(stats(), { maxVideoEnc: 1, maxAudioEnc: 1, maxUp: 1 });
    assert.ok(api.calls.includes('audio'), `calls: ${api.calls}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('со старым сервером (kindsOk false) — как раньше, звук ждёт фильм', async () => {
  const { tmp, api, processFn, events } = setup(
    [{ job_id: 'V', encodeMs: 120 }, { job_id: 'A', type: 'audio', encodeMs: 20 }],
    { kindsOk: false }
  );
  try {
    const results = [];
    const loop = runLoop({
      cfg: { workDir: tmp, idleSec: 0.02, errorSec: 0.01 },
      api,
      log,
      processFn,
      onResult: (r, j) => results.push(j.job_id),
    });
    while (results.length < 2) await wait(5);
    fs.writeFileSync(path.join(tmp, RESTART_MARK), '');
    await loop;

    assert.ok(events.indexOf('A:encode') > events.indexOf('V:encoded'), `${events}`);
    assert.ok(!api.calls.includes('audio'), `calls: ${api.calls}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cfg.parallelAudio false отключает параллель', async () => {
  const { tmp, api, processFn, events } = setup(
    [{ job_id: 'V', encodeMs: 120 }, { job_id: 'A', type: 'audio', encodeMs: 20 }],
    { kindsOk: true }
  );
  try {
    const results = [];
    const loop = runLoop({
      cfg: { workDir: tmp, idleSec: 0.02, errorSec: 0.01, parallelAudio: false },
      api,
      log,
      processFn,
      onResult: (r, j) => results.push(j.job_id),
    });
    while (results.length < 2) await wait(5);
    fs.writeFileSync(path.join(tmp, RESTART_MARK), '');
    await loop;

    assert.ok(events.indexOf('A:encode') > events.indexOf('V:encoded'), `${events}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('второй фильм не кодируется одновременно с первым', async () => {
  const { tmp, api, processFn, stats } = setup(
    [{ job_id: 'V1', encodeMs: 80 }, { job_id: 'V2', encodeMs: 20 }],
    { kindsOk: true }
  );
  try {
    const results = [];
    const loop = runLoop({
      cfg: { workDir: tmp, idleSec: 0.02, errorSec: 0.01 },
      api,
      log,
      processFn,
      onResult: (r, j) => results.push(j.job_id),
    });
    while (results.length < 2) await wait(5);
    fs.writeFileSync(path.join(tmp, RESTART_MARK), '');
    await loop;

    assert.equal(stats().maxVideoEnc, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

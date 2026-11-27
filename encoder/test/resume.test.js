'use strict';

// Закодированное не пропадает (src/ready.js): выгрузка упала → при повторе задания (новый job_id, тот же файл)
// кодирование пропускается, сразу выгрузка; после done запись .ready удаляется. Плюс правила хранения записей.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { loadConfig } = require('../src/config');
const { createApi } = require('../src/api');
const { runLoop } = require('../src/worker');
const { readyKey, loadReady, saveReady, pruneReady, releaseReady, READY_DIR } = require('../src/ready');
const { createStub } = require('../stub/server');

const FFMPEG = process.env.SM_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.SM_FFPROBE || 'ffprobe';
const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
  return { code: r.status ?? -1, out: r.stdout || '', err: r.stderr || '' };
};
const haveFfmpeg = sh(FFMPEG, ['-hide_banner', '-version']).code === 0 && sh(FFPROBE, ['-hide_banner', '-version']).code === 0;

test('ready: запись сохраняется, читается и подрезается (не больше двух, не старше 48 ч)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-ready-'));
  try {
    const cfg = { workDir: tmp };
    const mk = (id) => {
      const out = path.join(tmp, `job-${id}`, 'v1');
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'manifest.json'), '{}');
      const key = readyKey(id.repeat(16).slice(0, 16), 'v1', 'f'.repeat(64), ['-i', 'SRC']);
      return { key, saved: saveReady(cfg, key, out, { hls_id: id, profile: 'v1', out: { bytes: 1 }, tmpName: `x.${id}` }) };
    };
    const a = mk('a');
    assert.ok(fs.existsSync(path.join(a.saved.outDir, 'manifest.json')));
    assert.equal(loadReady(cfg, a.key).tmpName, 'x.a');
    // другие аргументы ffmpeg — другой ключ
    assert.notEqual(a.key, readyKey('a'.repeat(16), 'v1', 'f'.repeat(64), ['-i', 'SRC', '-cq', '23']));
    // очередь выгрузки: a грузится, b, c, d закодированы и ждут — ни одна папка не удаляется
    const b = mk('b');
    const c = mk('c');
    const d = mk('d');
    for (const x of [a, b, c, d]) assert.ok(loadReady(cfg, x.key), `${x.key} в работе — на месте`);
    // a и b выгружены с ошибкой (остаются для повтора), c и d тоже закончили: лимит KEEP снова действует
    for (const x of [a, b, c, d]) releaseReady(x.key);
    const e = mk('e');
    releaseReady(e.key);
    // e ещё в работе и в лимит не входит; из свободных a–d остаются две
    assert.equal(fs.readdirSync(path.join(tmp, READY_DIR)).length, 3, 'e и две свободные');
    assert.ok(fs.existsSync(path.join(tmp, READY_DIR, e.key)));
    releaseReady(e.key);
    assert.equal(pruneReady(cfg, { now: Date.now() + 49 * 3600 * 1000 }), 3);
    assert.deepEqual(fs.readdirSync(path.join(tmp, READY_DIR)), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('выгрузка упала — повтор задания без кодирования, сразу выгрузка', { skip: !haveFfmpeg && 'нет ffmpeg/ffprobe' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-resume-'));
  try {
    const sample = path.join(tmp, 'sample.mkv');
    const gen = sh(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=8', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sample]);
    assert.equal(gen.code, 0, gen.err);
    const stub = await createStub({ mediaFile: sample, profile: 'v1', jobs: 2, token: 'test-token' });
    const blocker = path.join(tmp, 'not-a-dir');
    fs.writeFileSync(blocker, ''); // первая выгрузка: «CDN» — файл, папку в нём не создать
    const cdn = path.join(tmp, 'cdn');
    const lines = [];
    const log = { info: (m) => lines.push(String(m)), warn: (m) => lines.push(String(m)), error: (...m) => lines.push(m.join(' ')) };
    const conf = (dir) => loadConfig({
      SM_SITE_URL: stub.url, HLS_WORKER_TOKEN: 'test-token', SM_ENCODER: 'x264', SM_SW_PRESET: 'ultrafast', SM_FFMPEG: FFMPEG, SM_FFPROBE: FFPROBE,
      SM_UPLOAD_MODE: 'local', SM_UPLOAD_LOCAL_DIR: dir, SM_WORK_DIR: path.join(tmp, 'work'), SM_ONCE: '1', SM_PROGRESS_S: '1', SM_ERROR_S: '0',
    });
    try {
      const r1 = [];
      await runLoop({ cfg: conf(blocker), api: createApi(conf(blocker)), log, ffmpegVersion: 'test', onResult: (r) => r1.push(r) });
      assert.equal(r1[0].result, 'failed');
      assert.equal(r1[0].stage, 'upload');
      assert.equal(fs.readdirSync(path.join(tmp, 'work', READY_DIR)).length, 1, 'закодированное сохранено');

      const r2 = [];
      const encodesBefore = lines.filter((l) => l.startsWith('[encode] ffmpeg')).length;
      await runLoop({ cfg: conf(cdn), api: createApi(conf(cdn)), log, ffmpegVersion: 'test', onResult: (r) => r2.push(r) });
      assert.equal(r2[0].result, 'done', JSON.stringify(r2[0]));
      assert.equal(r2[0].encode_ms, 0);
      assert.equal(lines.filter((l) => l.startsWith('[encode] ffmpeg')).length, encodesBefore, 'ffmpeg второй раз не запускался');
      assert.ok(lines.some((l) => l.startsWith('[resume]')), 'в журнале — [resume]');
      assert.ok(fs.existsSync(path.join(cdn, stub.hlsId, 'v1', 'manifest.json')), 'выгружено');
      assert.equal(stub.state.done.length, 1);
      assert.equal(stub.state.done[0].encode_speed, undefined, 'без кодирования — без encode_speed');
      assert.deepEqual(fs.readdirSync(path.join(tmp, 'work', READY_DIR)), [], 'после done запись удалена');
    } finally {
      await stub.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ready: запись соседнего воркера на той же машине (work1/ ↔ work2/) забирается переносом', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-sib-'));
  try {
    const w1 = { workDir: path.join(base, 'work1') };
    const w2 = { workDir: path.join(base, 'work2') };
    fs.mkdirSync(w2.workDir, { recursive: true });
    const out = path.join(w1.workDir, 'j', 'v1');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'manifest.json'), '{}');
    const key = readyKey('ab'.repeat(8), 'v1', 'e'.repeat(64), ['-i', 'SRC']);
    saveReady(w1, key, out, { hls_id: 'ab'.repeat(8), profile: 'v1', out: { bytes: 1 }, tmpName: 'abab.v1.t1' });
    releaseReady(key); // воркер 1 перезапущен — запись не в работе
    const got = loadReady(w2, key);
    assert.ok(got, 'воркер 2 нашёл запись соседа');
    assert.equal(got.tmpName, 'abab.v1.t1', 'та же папка на CDN — докачка');
    assert.ok(got.outDir.startsWith(path.join(w2.workDir, READY_DIR)), 'перенесена к себе');
    assert.ok(!fs.existsSync(path.join(w1.workDir, READY_DIR, key)), 'у соседа её больше нет');
    assert.equal(loadReady(w2, readyKey('cd'.repeat(8), 'v1', 'e'.repeat(64), [])), null, 'чужого ключа нет нигде');
    releaseReady(key);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ready: после перезапуска с очередью выгрузок закодированное не подрезается до двух', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-keep-'));
  try {
    const { readyKeep } = require('../src/ready');
    const cfg = { workDir: tmp, uploadQueue: 5, uploadConcurrency: 5 };
    assert.equal(readyKeep(cfg), 10);
    assert.equal(readyKeep({ workDir: tmp }), 2, 'без настроек — как раньше');
    const keys = ['a', 'b', 'c', 'd'].map((id) => {
      const out = path.join(tmp, `job-${id}`, 'v1');
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'manifest.json'), '{}');
      const key = readyKey(id.repeat(16), 'v1', 'f'.repeat(64), ['-i', 'SRC']);
      saveReady(cfg, key, out, { hls_id: id.repeat(16), profile: 'v1', out: { bytes: 1 }, tmpName: `x.${id}` });
      return key;
    });
    keys.forEach((k) => releaseReady(k)); // перезапуск: в памяти нового процесса ничего «в работе»
    assert.equal(pruneReady(cfg), 0, 'четыре записи при очереди 5 + 5 — на месте');
    for (const k of keys) assert.ok(fs.existsSync(path.join(tmp, READY_DIR, k)));
    keys.forEach((k) => releaseReady(k));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('после перезапуска: места мало и в .ready (своей или соседа) невыгруженное — новое кодирование откладывается', async () => {
  const { pendingReady } = require('../src/ready');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-defer-'));
  try {
    const w1 = path.join(base, 'work1');
    const w2 = path.join(base, 'work2');
    fs.mkdirSync(path.join(w2, READY_DIR, 'ab'.repeat(8) + '.v1.' + 'c'.repeat(16)), { recursive: true });
    fs.mkdirSync(w1, { recursive: true });
    assert.equal(pendingReady({ workDir: w1 }), 1, 'запись соседа считается: диск общий');

    let free = 5 * 1024 ** 3;
    const seen = [];
    const jobs = [{ job_id: 'j1', type: 'video' }];
    const api = { kindsOk: false, next: async () => jobs.shift() || null };
    const cfg = { workDir: w1, minFreeGb: 30, uploadQueue: 5, uploadConcurrency: 5, idleSec: 0.01, errorSec: 0.01, once: true, freeBytes: () => free };
    const log = { info() {}, warn() {}, error() {} };
    await runLoop({ cfg, api, log, processFn: async (job, ctx) => { seen.push(ctx.deferNew()); return { result: 'deferred' }; } });
    assert.match(seen[0], /ждут выгрузки 1/);

    free = 100 * 1024 ** 3;
    jobs.push({ job_id: 'j2', type: 'video' });
    seen.length = 0;
    await runLoop({ cfg, api, log, processFn: async (job, ctx) => { seen.push(ctx.deferNew()); return { result: 'done' }; } });
    assert.deepEqual(seen, [null], 'места хватает — кодируем');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

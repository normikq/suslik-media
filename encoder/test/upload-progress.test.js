'use strict';

// Прогресс выгрузки на CDN: rsync --info=progress2 → { progress, eta_s } для админки.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRsyncProgress } = require('../src/upload');
const { run } = require('../src/proc');

test('parseRsyncProgress: строки rsync --info=progress2', () => {
  assert.deepEqual(parseRsyncProgress('  1,234,567,890  45%   11.20MB/s    0:01:23  (xfr#3, to-chk=2/9)'),
    { progress: 0.45, eta_s: 83, speed: '11.20MB/s' });
  assert.deepEqual(parseRsyncProgress('              0   0%    0.00kB/s    0:00:00 (xfr#0, ir-chk=1000/1001)'),
    { progress: 0, eta_s: 0, speed: '0.00kB/s' });
  assert.deepEqual(parseRsyncProgress('  8,980,206,963 100%   10.85MB/s    0:13:09 (xfr#14, to-chk=0/31)'),
    { progress: 1, eta_s: 0, speed: '10.85MB/s' }); // в последней строке время затраченное — оставшееся 0
  assert.deepEqual(parseRsyncProgress('     52,428,800   2%   49.96MB/s    1:05:07'),
    { progress: 0.02, eta_s: 3907, speed: '49.96MB/s' });
  assert.equal(parseRsyncProgress('sending incremental file list'), null);
  assert.equal(parseRsyncProgress(''), null);
  assert.equal(parseRsyncProgress(undefined), null);
});

test('run(onLine): строки, разделённые CR (перерисовка прогресса), отдаются по одной', async () => {
  const lines = [];
  // CR/LF собираются в дочернем процессе: обратные слэши в аргументах на Windows искажаются при передаче
  const script = "const R=String.fromCharCode(13),N=String.fromCharCode(10);process.stdout.write('  10  10%  1.00MB/s  0:00:09'+R+'  50  50%  1.00MB/s  0:00:05'+R+'  100 100%  1.00MB/s  0:00:10'+N+'ok'+R+N)";
  const r = await run(process.execPath, ['-e', script], { onLine: (l) => lines.push(l) });
  assert.equal(r.code, 0);
  assert.deepEqual(lines, ['  10  10%  1.00MB/s  0:00:09', '  50  50%  1.00MB/s  0:00:05', '  100 100%  1.00MB/s  0:00:10', 'ok']);
});

test('выгрузка: сетевой сбой rsync — повтор в ту же папку, без перекодирования; не сетевой — сразу ошибка', async () => {
  const up = require('../src/upload');
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-up-'));
  const cfg = { upload: { mode: 'rsync', ssh: 'u@cdn', sshBin: 'ssh', rsyncBin: 'rsync', finalizeCmd: 'finalize {name}', retries: 3, retryDelayS: 0.01 } };
  const log = { info() {}, warn() {}, error() {} };
  try {
    const calls = [];
    let fails = 2;
    up._setRun(async (bin, args) => {
      calls.push([bin, args[args.length - 1]]);
      if (bin === 'rsync') assert.ok(args.includes('--timeout=120'), 'приёмник на CDN не висит после обрыва');
      if (bin === 'rsync') return fails-- > 0 ? { code: 10, stdout: '', stderr: 'rsync error: error in socket IO (code 10)' } : { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: 'ok 0123456789abcdef/v1 100\n', stderr: '' };
    });
    await up.upload(cfg, src, '0123456789abcdef', 'v1', { log });
    const rsyncs = calls.filter((c) => c[0] === 'rsync').map((c) => c[1]);
    assert.equal(rsyncs.length, 3);
    assert.equal(new Set(rsyncs).size, 1, 'одна и та же папка назначения — докачка');

    // не сетевая ошибка (например, 23 — не все файлы) — без повторов
    calls.length = 0;
    up._setRun(async (bin) => (bin === 'rsync' ? { code: 23, stdout: '', stderr: 'partial transfer' } : { code: 0, stdout: '', stderr: '' }));
    await assert.rejects(up.upload(cfg, src, '0123456789abcdef', 'v1', { log }), /rsync exit 23/);

    // попытки кончились
    up._setRun(async (bin) => (bin === 'rsync' ? { code: 12, stdout: '', stderr: 'protocol data stream' } : { code: 0, stdout: '', stderr: '' }));
    await assert.rejects(up.upload(cfg, src, '0123456789abcdef', 'v1', { log }), /rsync exit 12/);
  } finally {
    up._setRun(null);
    fs.rmSync(src, { recursive: true, force: true });
  }
});

test('run(input): передаёт данные на stdin (для rsync --files-from=-)', async () => {
  const r = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'a/1\0b/2\0' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'a/1\0b/2\0');
});

test('splitParts и listTree: деление по объёму и обход дерева', () => {
  const up = require('../src/upload');
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-tree-'));
  try {
    fs.mkdirSync(path.join(src, '1080p'), { recursive: true });
    fs.mkdirSync(path.join(src, '720p'), { recursive: true });
    fs.mkdirSync(path.join(src, 'empty'), { recursive: true });
    fs.writeFileSync(path.join(src, '1080p', 'video.m4s'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(src, '720p', 'video.m4s'), Buffer.alloc(400));
    fs.writeFileSync(path.join(src, 'manifest.json'), Buffer.alloc(50));
    const tree = up.listTree(src);
    assert.deepEqual(tree.dirs.sort(), ['1080p', '720p', 'empty']);
    assert.deepEqual(tree.files.map((f) => [f.path, f.size]).sort(), [
      ['1080p/video.m4s', 1000],
      ['720p/video.m4s', 400],
      ['manifest.json', 50],
    ]);
    // 3 файла на 4 потока → 3 части (пустых частей нет)
    const p4 = up.splitParts(tree.files, 4);
    assert.equal(p4.length, 3);
    assert.deepEqual(p4.map((p) => p.bytes).sort((a, b) => b - a), [1000, 400, 50]);
    // 4 файла на 2 потока → балансировка от крупных к мелким
    const p2 = up.splitParts([
      { path: 'a', size: 100 }, { path: 'b', size: 80 }, { path: 'c', size: 60 }, { path: 'd', size: 40 },
    ], 2);
    assert.equal(p2.length, 2);
    assert.deepEqual(p2.map((p) => p.bytes).sort((a, b) => b - a), [140, 140]);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
  }
});

test('выгрузка в несколько потоков: деление, прогресс, повторы части и отмена соседей при ошибке', async () => {
  const up = require('../src/upload');
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-par-'));
  const log = { info() {}, warn() {}, error() {} };
  const cfg = { upload: { mode: 'rsync', ssh: 'u@cdn', sshBin: 'ssh', rsyncBin: 'rsync', finalizeCmd: 'finalize {name}', retries: 2, retryDelayS: 0.01, streams: 3 } };
  try {
    fs.mkdirSync(path.join(src, '1080p'), { recursive: true });
    fs.mkdirSync(path.join(src, '720p'), { recursive: true });
    fs.mkdirSync(path.join(src, 'a0'), { recursive: true });
    fs.mkdirSync(path.join(src, 'empty'), { recursive: true });
    fs.writeFileSync(path.join(src, '1080p', 'video.m4s'), Buffer.alloc(600));
    fs.writeFileSync(path.join(src, '720p', 'video.m4s'), Buffer.alloc(300));
    fs.writeFileSync(path.join(src, 'a0', 'audio.m4s'), Buffer.alloc(100));

    // 1. Сначала создаётся дерево папок (без гонки mkdir), затем все 3 части идут в одну папку;
    //    одна часть падает сетевой ошибкой и повторяется; прогресс взвешенный
    const rsyncInputs = [];
    const dests = [];
    const progressEvents = [];
    let failedOnce = false;
    up._setRun(async (bin, args, opts) => {
      if (bin !== 'rsync') return { code: 0, stdout: 'ok 0123456789abcdef/v1 1000\n', stderr: '' };
      assert.ok(args.includes('--files-from=-') && args.includes('--from0'));
      dests.push(args[args.length - 1]);
      if (!failedOnce && opts.input.includes('720p/video.m4s')) {
        failedOnce = true;
        return { code: 10, stdout: '', stderr: 'socket IO' };
      }
      rsyncInputs.push(opts.input);
      opts.onLine?.('  50  50%  10.00MB/s  0:00:10');
      opts.onLine?.(' 100 100%  10.00MB/s  0:00:00');
      return { code: 0, stdout: '', stderr: '' };
    });
    await up.upload(cfg, src, '0123456789abcdef', 'v1', { log, onProgress: (p) => progressEvents.push(p) });
    assert.equal(rsyncInputs.length, 4, '1 шаг создания папок + 3 потока файлов');
    assert.equal(new Set(dests).size, 1, 'все потоки в одну временную папку');
    const dirsFirst = rsyncInputs[0].split('\0').filter(Boolean);
    assert.ok(dirsFirst.includes('.') && dirsFirst.includes('1080p') && dirsFirst.includes('empty'), 'первый rsync создаёт дерево папок');
    const fileEntries = rsyncInputs.slice(1).flatMap((s) => s.split('\0').filter(Boolean));
    assert.deepEqual(fileEntries.sort(), ['1080p/video.m4s', '720p/video.m4s', 'a0/audio.m4s']);
    assert.ok(progressEvents.length > 0 && Math.abs(progressEvents[progressEvents.length - 1].progress - 1) < 1e-6);

    // 2. Фатальная ошибка одной части прерывает соседей и пробрасывает исходную причину
    let abortedSiblings = 0;
    up._setRun(async (bin, args, opts) => {
      if (bin !== 'rsync') return { code: 0, stdout: 'ok 0123456789abcdef/v1 1000\n', stderr: '' };
      if (opts.input.startsWith('.\0')) return { code: 0, stdout: '', stderr: '' }; // шаг создания папок
      if (opts.input.includes('a0/audio.m4s')) return { code: 23, stdout: '', stderr: 'partial transfer' };
      return new Promise((resolve) => {
        const onAbort = () => { abortedSiblings++; resolve({ code: 128, stdout: '', stderr: '' }); };
        if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener('abort', onAbort, { once: true });
      });
    });
    await assert.rejects(up.upload(cfg, src, '0123456789abcdef', 'v1', { log }), /rsync exit 23/);
    assert.equal(abortedSiblings, 2, 'остальные потоки остановлены сигналом');

    // 3. streams: 1 — один rsync без --files-from
    const calls1 = [];
    up._setRun(async (bin, args) => {
      calls1.push([bin, args]);
      return bin === 'rsync' ? { code: 0, stdout: '', stderr: '' } : { code: 0, stdout: 'ok 0123456789abcdef/v1 1000\n', stderr: '' };
    });
    await up.upload({ upload: { ...cfg.upload, streams: 1 } }, src, '0123456789abcdef', 'v1', { log });
    const rs1 = calls1.filter((c) => c[0] === 'rsync');
    assert.equal(rs1.length, 1);
    assert.ok(!rs1[0][1].includes('--files-from=-'));
  } finally {
    up._setRun(null);
    fs.rmSync(src, { recursive: true, force: true });
  }
});

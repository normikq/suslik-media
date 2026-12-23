'use strict';

// Аудит безопасности воркера 23.11: адрес исходника, протоколы ffmpeg, профиль задания «звук», ssh, таймаут отпечатка
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { badSourceUrl, inputNetArgs } = require('../src/probe');
const { checkAudioJob } = require('../src/audiojob');
const { sshOpts } = require('../src/upload');
const { fetchRange } = require('../src/fingerprint');

const cfg = { siteUrl: 'https://site.example.org/media' };

test('адрес исходника: только зеркало своего сайта и только http(s)', () => {
  assert.equal(badSourceUrl('https://site.example.org/media/api/file/proxy/a.mkv?link=x', cfg), null);
  for (const bad of ['/etc/passwd', 'file:///etc/passwd', '-i', 'http://127.0.0.1:8191/v1', 'https://site.example.org.evil.com/x',
    'https://site.example.org/mediax/y', 'concat:a|b']) {
    assert.equal(typeof badSourceUrl(bad, cfg), 'string', bad);
  }
  const args = inputNetArgs('https://site.example.org/media/x', cfg);
  assert.deepEqual(args.slice(args.indexOf('-protocol_whitelist'), args.indexOf('-protocol_whitelist') + 2), ['-protocol_whitelist', 'http,https,tcp,tls,crypto']);
});

test('задание «звук»: профиль — только v1 или v1-copy, дорожки — только с сайта', () => {
  const job = { job_id: 'j', hls_id: '0123456789abcdef', profile: 'v1', duration_ms: 1000,
    tracks: [{ key: 'custom:1', dir: 'x0', mirror_url: 'https://site.example.org/media/api/file/proxy/a.mka', offset_ms: 0 }] };
  assert.equal(checkAudioJob(job, cfg), null);
  for (const p of ['..', '../x', 'v2', '']) assert.equal(typeof checkAudioJob({ ...job, profile: p }, cfg), 'string', p);
  assert.match(checkAudioJob({ ...job, tracks: [{ ...job.tracks[0], mirror_url: 'file:///etc/shadow' }] }, cfg), /не http/);
});

test('ssh к CDN: ключ хоста строго из known_hosts', () => {
  const o = sshOpts({ sshKey: '/k', sshPort: 2222 });
  assert.ok(o.join(' ').includes('StrictHostKeyChecking=yes'));
});

test('отпечаток: зеркало прислало заголовки без тела — попытка обрывается по таймауту, задание не висит', async () => {
  const server = http.createServer((req, res) => { res.writeHead(206, { 'Content-Type': 'video/x-matroska' }); res.write(Buffer.alloc(10)); /* дальше тишина */ });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/x`;
  const t0 = Date.now();
  try {
    await assert.rejects(fetchRange(url, 0, 1024 * 1024, { retries: 0, timeoutMs: 300 }));
    assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} мс`);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

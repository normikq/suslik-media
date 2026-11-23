"use strict";

// Отпечаток файла раздачи для сверки обновлений (docs/HLS.md §7, §21.4): три куска по 1 МиБ, как у воркера
// (encoder/src/fingerprint.js — формула должна совпадать, её сравнивает тест). Читаем только проверенную ссылку
// провайдера тем же путём, что зеркало (mirror.openUpstream). Любая ошибка — «не знаем», а не «не совпало».

const crypto = require("crypto");
const { safeHttpsUrl } = require("../utils/helpers");
const mirror = require("./mirror");

const MIB = 1024 * 1024;
const CHUNK_TIMEOUT_MS = 30 * 1000;

function ranges(size) {
  if (size < 3 * MIB) return [[0, size]];
  const mid = Math.floor(size / 2) - MIB / 2;
  return [[0, MIB], [mid, mid + MIB], [size - MIB, size]];
}

function fromChunks(size, chunks) {
  const h = crypto.createHash("sha256");
  h.update(Buffer.from(`${size}:`, "utf8"));
  for (const c of chunks) h.update(c);
  return h.digest("hex");
}

/** Кусок [from, to): ответ должен быть про этот файл (тот же полный размер), читаем не больше нужного. */
function readChunk(link, from, to, size, open) {
  return new Promise((resolve, reject) => {
    let stream = null;
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (stream) stream.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("время вышло")), CHUNK_TIMEOUT_MS);
    Promise.resolve()
      .then(() => open(link, { Range: `bytes=${from}-${to - 1}` }))
      .then(({ upstream }) => {
        stream = upstream.data;
        // ответ пришёл после тайм-аута или обрыва: поток только закрыть
        stream.on("error", err => finish(err));
        if (done) return stream.destroy();
        const head = upstream.headers || {};
        if (upstream.status === 206) {
          const total = /\/(\d+)$/.exec(String(head["content-range"] || ""));
          if (total && Number(total[1]) !== size) return finish(new Error("размер файла другой"));
        } else if (upstream.status === 200 && from === 0) {
          if (head["content-length"] && Number(head["content-length"]) !== size) return finish(new Error("размер файла другой"));
        } else {
          return finish(new Error(`HTTP ${upstream.status}`));
        }
        const want = to - from;
        const parts = [];
        let got = 0;
        stream.on("data", c => {
          parts.push(c);
          got += c.length;
          if (got >= want) finish(null, Buffer.concat(parts).subarray(0, want));
        });
        stream.on("end", () => finish(new Error("файл короче")));
        stream.on("close", () => finish(new Error("соединение закрыто")));
      })
      .catch(err => finish(err));
  });
}

/** Отпечаток по ссылке провайдера. open подменяется в тестах. */
async function fingerprintLink(rawLink, size, { open = mirror.openUpstream, allowed = mirror.isAllDebridFileLink } = {}) {
  const parsed = safeHttpsUrl(rawLink || "");
  if (!allowed(parsed)) throw new Error("ссылка не от провайдера");
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("размер неизвестен");
  const url = parsed.toString();
  const chunks = await Promise.all(ranges(size).map(([from, to]) => readChunk(url, from, to, size, open)));
  return fromChunks(size, chunks);
}

module.exports = { fingerprintLink, ranges, fromChunks };

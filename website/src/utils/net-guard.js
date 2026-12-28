"use strict";

// Защита от SSRF при редиректах: внешний сайт (зеркало трекера, файловый хост) не должен перенаправить сервер на
// его же локальные службы (FlareSolverr 127.0.0.1:8191, rclone RC 127.0.0.1:8781) или во внутреннюю сеть.
// Проверяется адрес, как он записан в ссылке: localhost, IPv4/IPv6 петля, частные, link-local и служебные диапазоны.
// Имя, которое DNS разрешает во внутренний адрес, так не ловится — для этого нужна проверка после разрешения.

const net = require("net");

function privateV4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

function privateV6(ip) {
  const s = ip.toLowerCase();
  if (s === "::" || s === "::1") return true;
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) return privateV4(v4[1]);
  // URL нормализует IPv4-mapped IPv6 в шестнадцатеричную форму.
  if (s.startsWith("::ffff:")) return true;
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
}

/** Хост внутренний: localhost, петля, частная или служебная сеть (по записи адреса). */
function isPrivateHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const kind = net.isIP(h);
  if (kind === 4) return privateV4(h);
  if (kind === 6) return privateV6(h);
  return false;
}

/** Куда можно идти по редиректу: только http(s) и не внутренний хост. */
function isSafeRedirect(url) {
  try {
    const u = new URL(String(url));
    return (u.protocol === "https:" || u.protocol === "http:") && !isPrivateHost(u.hostname);
  } catch {
    return false;
  }
}

module.exports = { isPrivateHost, isSafeRedirect };

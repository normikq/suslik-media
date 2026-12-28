"use strict";

const fs = require("fs").promises;
const { createReadStream } = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("../config");

const UPDATE_KINDS = { android: /\.apk$/i, desktop: /\.(msi|exe)$/i };
const isUpdatePlatform = p => Object.prototype.hasOwnProperty.call(UPDATE_KINDS, p);

// A file copied in by hand (scp) is still growing for a while: it is not offered (and older versions are not removed)
// until it has not changed for a minute. Files that came through /api/app/upload or promote are complete at once.
const UPDATE_SETTLE_MS = 60_000;
const completeUpdates = new Set();

// SHA-256 of an update file, by path + size + mtime (the PC app checks the MSI with it before running msiexec).
const updateHashes = new Map();

function updateSha256(full, size, mtimeMs) {
  const key = `${size}:${mtimeMs}`;
  const known = updateHashes.get(full);
  if (known && known.key === key) return known.hash;
  const hash = new Promise(resolve => {
    const h = crypto.createHash("sha256");
    createReadStream(full)
      .on("data", c => h.update(c))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", () => resolve(""));
  });
  updateHashes.set(full, { key, hash });
  if (updateHashes.size > 20) updateHashes.delete(updateHashes.keys().next().value);
  return hash;
}

// «2.0.0» или «2.0.0.1» (четвёртое число — промежуточные беты между релизами).
function versionOf(name) {
  const m = /(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/.exec(name);
  return m ? m.slice(1).filter(x => x !== undefined).map(Number) : null;
}

function cmpVersion(a, b) {
  for (let i = 0; i < 4; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
}

const vparts = v => String(v).split(".").map(n => parseInt(n, 10) || 0);

// Короткий TTL для файлов, добавленных вручную. Одновременные запросы делят один обход.
const index = new Map();
function latestUpdate(platform, dir = config.UPDATES_DIR) {
  if (!isUpdatePlatform(platform)) return Promise.resolve(null);
  const key = path.join(dir, platform);
  const cached = index.get(key);
  if (cached && cached.until > Date.now()) return cached.result;
  const result = scanUpdates(platform, dir);
  index.set(key, { result, until: Date.now() + 5000 });
  return result;
}

// Сериализуем только фиксацию публикации, а не передачу тела по сети.
let pending = Promise.resolve();
function publish(change) {
  const job = pending.then(change).finally(() => {
    index.clear();
    updateHashes.clear();
  });
  pending = job.catch(() => {});
  return job;
}

async function scanUpdates(platform, dir) {
  if (!isUpdatePlatform(platform)) return null;
  const re = UPDATE_KINDS[platform];
  let best = null;
  const now = Date.now();
  let names;
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!re.test(name)) continue;
    const v = versionOf(name);
    if (!v) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = await fs.stat(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size === 0) continue;
    if (now - st.mtimeMs < UPDATE_SETTLE_MS && !completeUpdates.has(full)) continue; // still being copied
    // при одинаковой версии msi предпочтительнее exe
    if (!best || cmpVersion(v, best.v) > 0 || (cmpVersion(v, best.v) === 0 && /\.msi$/i.test(name))) {
      best = { v, name, full, size: st.size, at: st.mtimeMs };
    }
  }
  if (!best) return null;
  let signature;
  if (platform === "desktop") {
    try {
      signature = (await fs.readFile(best.full + ".sig", "utf8")).trim();
    } catch { signature = ""; }
  }
  let notes = "";
  try {
    notes = (await fs.readFile(best.full.replace(/\.[^.]+$/, ".txt"), "utf8")).slice(0, 4000).trim();
  } catch {}
  return { ...best, version: best.v.join("."), notes, signature };
}

async function removeUpdate(full, keepNotes) {
  completeUpdates.delete(full);
  updateHashes.delete(full);
  await fs.rm(full, { force: true });
  await fs.rm(full + ".sig", { force: true });
  const notes = full.replace(/\.[^.]+$/, ".txt");
  if (notes !== keepNotes) await fs.rm(notes, { force: true });
}

async function pruneOldUpdates(platform, dir) {
  const best = await scanUpdates(platform, dir);
  if (!best) return;
  for (const name of await fs.readdir(dir)) {
    if (!UPDATE_KINDS[platform].test(name) || name === best.name) continue;
    const v = versionOf(name);
    if (!v || cmpVersion(v, best.v) > 0) continue;
    await removeUpdate(path.join(dir, name), best.full.replace(/\.[^.]+$/, ".txt"));
  }
}

async function clearBetas(platform) {
  for (const name of await fs.readdir(config.BETA_DIR)) {
    if (UPDATE_KINDS[platform].test(name)) await removeUpdate(path.join(config.BETA_DIR, name));
  }
}

// ---- Changelog ---------------------------------------------------------------------------------
const changelogCache = {};

function cleanReleases(list) {
  return (Array.isArray(list) ? list : [])
    .filter(r => r && typeof r.version === "string" && /^\d+(\.\d+){0,3}$/.test(r.version) && Array.isArray(r.items))
    .map(r => ({
      version: r.version,
      title: String(r.title || "").slice(0, 120),
      items: r.items.map(x => String(x).slice(0, 400)).filter(Boolean).slice(0, 12)
    }))
    .filter(r => r.items.length)
    .filter((r, i, all) => all.findIndex(x => x.version === r.version) === i) // одна версия — одна точка
    .sort((a, b) => cmpVersion(vparts(b.version), vparts(a.version)))
    .slice(0, 50);
}

async function readChangelog(platform) {
  const file = path.join(config.CHANGELOG_DIR, `${platform}.json`);
  try {
    const st = await fs.stat(file);
    const c = changelogCache[platform];
    if (c && c.mtime === st.mtimeMs) return c.list;
    const list = cleanReleases(JSON.parse(await fs.readFile(file, "utf8")));
    changelogCache[platform] = { mtime: st.mtimeMs, list };
    return list;
  } catch (err) {
    if (err.code !== "ENOENT") console.warn(`[changelog] ${file}: ${err.message}`);
    return [];
  }
}

async function saveChangelog(platform, list) {
  const file = path.join(config.CHANGELOG_DIR, `${platform}.json`);
  const tmp = file + crypto.randomUUID() + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(list, null, 2));
  await fs.rename(tmp, file);
}

// ---- Reports -----------------------------------------------------------------------------------
async function saveCrashReport({ platform, version, kind, known, device, ua }, text) {
  // анонимные — с пометкой в имени и своим пределом: их поток не вытесняет отчёты вошедших
  const name = `${Date.now()}-${platform}-${version}-${kind}-${crypto.randomBytes(3).toString("hex")}${known ? "" : "-anon"}.txt`;
  await fs.writeFile(
    path.join(config.REPORTS_DIR, name),
    `platform=${platform} version=${version} kind=${kind} device=${String(device).slice(0, 8)}${known ? "" : " anon"} ` +
      `ua="${String(ua || "").slice(0, 120)}"\n\n${text}`,
    { mode: 0o600 } // в журналах бывают пути и адреса — только владельцу процесса
  );
  const all = (await fs.readdir(config.REPORTS_DIR)).filter(n => n.endsWith(".txt")).sort();
  const anon = all.filter(n => n.endsWith("-anon.txt"));
  const own = all.filter(n => !n.endsWith("-anon.txt"));
  for (const old of [...anon.slice(0, Math.max(0, anon.length - 100)), ...own.slice(0, Math.max(0, own.length - 300))]) {
    await fs.rm(path.join(config.REPORTS_DIR, old), { force: true });
  }
}

async function listCrashReports(limit = 10, tail = 6000) {
  let names = [];
  try {
    names = (await fs.readdir(config.REPORTS_DIR)).filter(n => n.endsWith(".txt")).sort().reverse();
  } catch {}
  return {
    total: names.length,
    reports: await Promise.all(names.slice(0, limit).map(async n => {
      let text = "";
      try {
        text = await fs.readFile(path.join(config.REPORTS_DIR, n), "utf8");
      } catch {}
      return {
        name: n,
        at: Number(n.split("-")[0]) || 0,
        head: text.split("\n")[0],
        text: text.length > tail ? "…" + text.slice(-tail) : text
      };
    }))
  };
}

module.exports = {
  UPDATE_KINDS,
  isUpdatePlatform,
  completeUpdates,
  updateSha256,
  versionOf,
  cmpVersion,
  vparts,
  latestUpdate,
  publish,
  scanUpdates,
  pruneOldUpdates,
  clearBetas,
  cleanReleases,
  readChangelog,
  saveChangelog,
  saveCrashReport,
  listCrashReports
};

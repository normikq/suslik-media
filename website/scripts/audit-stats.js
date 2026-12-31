#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const zlib = require("node:zlib");
const { parseResolution } = require("../src/services/mediatags");
const { resolveTitleAlias } = require("../src/utils/title-aliases");

const OWNER_RE = /^u_\d{1,25}$/;
const FILE_RE = /^events-(\d{4})\.jsonl(?:\.gz)?$/;
const WATCH_DUP_POS_TOLERANCE_SEC = 10;
const WATCH_DUP_DUR_TOLERANCE_SEC = 5;
const WATCH_MAX_RATE = 2.1;
const WATCH_DRIFT_SEC = 2;

function tidNamespace(tid) {
  if (typeof tid !== "string") return null;
  if (tid.startsWith("tmdb:")) return "tmdb";
  if (tid.startsWith("cid:")) return "cid";
  return null;
}

function expectedQualFromFileKey(fileKey) {
  if (typeof fileKey !== "string") return null;
  const filePath = fileKey.slice(fileKey.indexOf("|") + 1);
  const res = parseResolution(path.win32.basename(filePath)) || parseResolution(filePath);
  if (res === "4K") return ["4k", "4k-hdr"];
  if (res === "1080p") return ["1080p"];
  if (res === "720p" || res === "480p") return ["720p-sd"];
  return null;
}

function validateStructure(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return "not an object";
  if (!Number.isInteger(event.v)) return "missing/invalid v";
  if (typeof event.type !== "string" || !event.type) return "missing type";
  switch (event.type) {
    case "watch":
      if (!OWNER_RE.test(String(event.uid || ""))) return "invalid uid";
      if (!Number.isFinite(event.ts) || !Number.isFinite(event.endTs)) return "missing ts/endTs";
      if (typeof event.fileKey !== "string" || typeof event.tid !== "string") return "missing fileKey/tid";
      if (!Number.isFinite(event.watchedSec)) return "missing watchedSec";
      return null;
    case "action":
      if (!OWNER_RE.test(String(event.uid || ""))) return "invalid uid";
      if (!Number.isFinite(event.ts) || typeof event.act !== "string") return "missing ts/act";
      return null;
    case "party_segment":
      if (!Number.isFinite(event.startedAt) || !Array.isArray(event.members)) return "missing startedAt/members";
      return null;
    case "party_pick":
      if (!Number.isFinite(event.ts) || !["poll", "roulette"].includes(event.mode)) return "invalid ts/mode";
      return null;
    case "forget_user":
      if (!OWNER_RE.test(String(event.uid || "")) || !Number.isFinite(event.beforeTs)) return "invalid uid/beforeTs";
      return null;
    default:
      return `unknown type "${event.type}"`;
  }
}

async function readTitleAliases(statsDir) {
  for (const file of [path.join(statsDir, "..", "titles.json"), path.join(statsDir, "titles.json")]) {
    const text = await fs.promises.readFile(file, "utf8").catch(err => {
      if (err.code !== "ENOENT") console.warn("[audit-stats] Could not read title index:", file, err.code);
      return null;
    });
    if (text === null) continue;
    try {
      const titles = JSON.parse(text);
      if (titles && [0, 1].includes(titles.v ?? 0)) return titles.aliases ?? {};
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      console.warn("[audit-stats] Invalid title index:", file);
    }
  }
  return {};
}

async function auditFile(filePath, options = {}) {
  const aliases = options.aliases ?? await readTitleAliases(path.dirname(path.resolve(filePath)));
  const tzNullThreshold = options.tzNullThreshold ?? 0.05;
  const anomalies = {
    file: filePath,
    totalLines: 0,
    invalidJson: [],
    watchBounds: [],
    mirrorCandidates: [],
    durMismatches: [],
    qualMismatches: [],
    tzNullByDev: {},
    partyAnomalies: []
  };

  const watchesByUid = new Map();
  const durByFileKey = new Map();
  const devTotals = new Map();
  const devNullTz = new Map();

  const input = fs.createReadStream(filePath);
  const stream = filePath.endsWith(".gz") ? input.pipe(zlib.createGunzip()) : input;
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let lineNo = 0;
  for await (const line of rl) {
    lineNo++;
    if (!line.trim()) {
      anomalies.invalidJson.push({ line: lineNo, reason: "empty line" });
      continue;
    }
    anomalies.totalLines++;
    let event;
    try {
      event = JSON.parse(line);
    } catch (err) {
      anomalies.invalidJson.push({ line: lineNo, reason: `JSON parse error: ${err.message}` });
      continue;
    }

    const structErr = validateStructure(event);
    if (structErr) {
      anomalies.invalidJson.push({ line: lineNo, reason: structErr });
      continue;
    }

    if (event.type === "watch") {
      const wallSec = (event.endTs - event.ts) / 1000;
      const maxAllowed = Math.floor(Math.max(0, wallSec) * WATCH_MAX_RATE + WATCH_DRIFT_SEC);
      if (event.endTs < event.ts) {
        anomalies.watchBounds.push({ line: lineNo, uid: event.uid, reason: `endTs < ts (${event.endTs} < ${event.ts})` });
      } else if (event.watchedSec <= 0) {
        anomalies.watchBounds.push({ line: lineNo, uid: event.uid, reason: `watchedSec <= 0 (${event.watchedSec})` });
      } else if (event.watchedSec > maxAllowed) {
        anomalies.watchBounds.push({
          line: lineNo, uid: event.uid,
          reason: `watchedSec ${event.watchedSec} > max ${maxAllowed} (wall=${wallSec.toFixed(1)}s)`
        });
      }

      if (Number.isFinite(event.durSec) && event.durSec > 0) {
        let info = durByFileKey.get(event.fileKey);
        if (!info) {
          info = { min: event.durSec, max: event.durSec, lines: [lineNo] };
          durByFileKey.set(event.fileKey, info);
        } else {
          info.min = Math.min(info.min, event.durSec);
          info.max = Math.max(info.max, event.durSec);
          info.lines.push(lineNo);
        }
      }

      const expectedQual = expectedQualFromFileKey(event.fileKey);
      if (expectedQual && event.qual && !expectedQual.includes(event.qual)) {
        anomalies.qualMismatches.push({
          line: lineNo, uid: event.uid, fileKey: event.fileKey, qual: event.qual, expected: expectedQual
        });
      }

      const devKey = event.dev || "(null)";
      devTotals.set(devKey, (devTotals.get(devKey) || 0) + 1);
      if (!event.tz) devNullTz.set(devKey, (devNullTz.get(devKey) || 0) + 1);

      if (!watchesByUid.has(event.uid)) watchesByUid.set(event.uid, []);
      watchesByUid.get(event.uid).push({
        line: lineNo, ts: event.ts, endTs: event.endTs, fileKey: event.fileKey,
        tid: resolveTitleAlias(event.tid, aliases), s: event.s ?? null, e: event.e ?? null,
        maxPosSec: event.maxPosSec ?? null, durSec: event.durSec ?? null, watchedSec: event.watchedSec
      });
    } else if (event.type === "party_segment") {
      const segDurSec = Number.isFinite(event.endedAt) ? (event.endedAt - event.startedAt) / 1000 : null;
      const byUid = new Map(event.members.map(m => [m.uid, m]));
      for (const m of event.members) {
        if (segDurSec !== null && m.coPlayingSec > segDurSec + 1) {
          anomalies.partyAnomalies.push({
            line: lineNo, roomId: event.roomId, uid: m.uid,
            reason: `coPlayingSec (${m.coPlayingSec}) > segment duration (${segDurSec.toFixed(1)}s)`
          });
        }
        for (const [peerUid, sec] of Object.entries(m.peersSec || {})) {
          const peer = byUid.get(peerUid);
          const reverse = peer?.peersSec?.[m.uid];
          if (reverse !== sec && m.uid < peerUid) {
            anomalies.partyAnomalies.push({
              line: lineNo, roomId: event.roomId,
              reason: `asymmetric peersSec: ${m.uid}->${peerUid}=${sec} vs ${peerUid}->${m.uid}=${reverse ?? "missing"}`
            });
          } else if (!peer) {
            anomalies.partyAnomalies.push({
              line: lineNo, roomId: event.roomId,
              reason: `peer ${peerUid} referenced by ${m.uid} not in members`
            });
          }
        }
      }
    }
  }

  // Detect overlapping watch records for same uid with close maxPosSec / durSec
  // or same tid and normalized episode (treating s: null as season 1).
  for (const [uid, list] of watchesByUid) {
    list.sort((a, b) => a.ts - b.ts || a.endTs - b.endTs);
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (b.ts >= a.endTs) break;
        if (a.fileKey === b.fileKey) continue;
        const posClose = a.maxPosSec !== null && b.maxPosSec !== null
          && Math.abs(a.maxPosSec - b.maxPosSec) <= WATCH_DUP_POS_TOLERANCE_SEC;
        const durClose = a.durSec !== null && b.durSec !== null
          && Math.abs(a.durSec - b.durSec) <= WATCH_DUP_DUR_TOLERANCE_SEC;
        const sameEpOverlap = a.tid && b.tid && a.tid === b.tid
          && a.e !== null && b.e !== null && a.e === b.e
          && (a.s ?? 1) === (b.s ?? 1);
        const nsA = tidNamespace(a.tid);
        const nsB = tidNamespace(b.tid);
        const differentCanonicalTid = Boolean(nsA && nsA === nsB && a.tid !== b.tid);
        if ((posClose && durClose && !differentCanonicalTid) || sameEpOverlap) {
          anomalies.mirrorCandidates.push({
            uid, lines: [a.line, b.line], files: [a.fileKey, b.fileKey],
            maxPosSec: [a.maxPosSec, b.maxPosSec], durSec: [a.durSec, b.durSec],
            ...(sameEpOverlap ? { episode: `S${a.s ?? 1}E${a.e}`, seasons: [a.s, b.s] } : {})
          });
        }
      }
    }
  }

  for (const [fileKey, info] of durByFileKey) {
    if (info.max - info.min > WATCH_DUP_DUR_TOLERANCE_SEC) {
      anomalies.durMismatches.push({
        fileKey, durRange: [info.min, info.max], lines: info.lines
      });
    }
  }

  // Share of tz: null per dev.
  for (const [dev, total] of devTotals) {
    const nulls = devNullTz.get(dev) || 0;
    const share = nulls / total;
    if (nulls > 0 && share >= tzNullThreshold) {
      anomalies.tzNullByDev[dev] = { nullCount: nulls, total, share: Number((share * 100).toFixed(1)) };
    }
  }

  anomalies.hasAnomalies = Boolean(
    anomalies.invalidJson.length ||
    anomalies.watchBounds.length ||
    anomalies.mirrorCandidates.length ||
    anomalies.durMismatches.length ||
    anomalies.qualMismatches.length ||
    Object.keys(anomalies.tzNullByDev).length ||
    anomalies.partyAnomalies.length
  );
  return anomalies;
}

async function auditHealth(healthUrl, headers = {}) {
  const res = await fetch(healthUrl, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${healthUrl}`);
  const data = await res.json();
  const c = data.counters || {};
  const issues = [];
  for (const key of ["stats_write_errors", "stats_parse_skipped_lines", "stats_invalid_tz_count", "gemini_fallback_count"]) {
    if ((c[key] || 0) > 0) issues.push(`${key}=${c[key]}`);
  }
  return { health: data, issues };
}

function formatReport(report) {
  const out = [];
  if (!report.hasAnomalies) return out;
  out.push(`=== ${report.file} (${report.totalLines} lines) ===`);
  if (report.invalidJson.length) {
    out.push(`  [invalid_json/schema] ${report.invalidJson.length}:`);
    for (const item of report.invalidJson.slice(0, 20)) out.push(`    line ${item.line}: ${item.reason}`);
  }
  if (report.watchBounds.length) {
    out.push(`  [watch_bounds] ${report.watchBounds.length}:`);
    for (const item of report.watchBounds.slice(0, 20)) out.push(`    line ${item.line} (${item.uid}): ${item.reason}`);
  }
  if (report.mirrorCandidates.length) {
    out.push(`  [mirror_dup_candidates] ${report.mirrorCandidates.length}:`);
    for (const item of report.mirrorCandidates.slice(0, 20)) {
      const ep = item.episode ? `, ep=${item.episode} (s=${item.seasons.join("/")})` : "";
      out.push(`    lines ${item.lines.join(",")} (${item.uid}): ${item.files[0]} <-> ${item.files[1]} (pos=${item.maxPosSec.join("/")}, dur=${item.durSec.join("/")}${ep})`);
    }
  }
  if (report.durMismatches.length) {
    out.push(`  [dur_mismatch] ${report.durMismatches.length}:`);
    for (const item of report.durMismatches.slice(0, 20)) {
      out.push(`    ${item.fileKey}: durSec ${item.durRange[0]}..${item.durRange[1]} (lines ${item.lines.slice(0, 10).join(",")})`);
    }
  }
  if (report.qualMismatches.length) {
    out.push(`  [qual_mismatch] ${report.qualMismatches.length}:`);
    for (const item of report.qualMismatches.slice(0, 20)) {
      out.push(`    line ${item.line} (${item.uid}): qual=${item.qual}, expected=${item.expected.join("|")} for ${item.fileKey}`);
    }
  }
  if (Object.keys(report.tzNullByDev).length) {
    out.push("  [tz_null_by_dev]:");
    for (const [dev, info] of Object.entries(report.tzNullByDev)) {
      out.push(`    ${dev}: ${info.nullCount}/${info.total} (${info.share}%)`);
    }
  }
  if (report.partyAnomalies.length) {
    out.push(`  [party_segment] ${report.partyAnomalies.length}:`);
    for (const item of report.partyAnomalies.slice(0, 20)) {
      out.push(`    line ${item.line} (room ${item.roomId}): ${item.reason}`);
    }
  }
  return out;
}

async function main(argv = process.argv.slice(2)) {
  const files = [];
  let dir = null;
  let healthUrl = null;
  let cookie = null;
  let tzNullThreshold = 0.05;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir" && argv[i + 1]) dir = argv[++i];
    else if (arg === "--health-url" && argv[i + 1]) healthUrl = argv[++i];
    else if (arg === "--cookie" && argv[i + 1]) cookie = argv[++i];
    else if (arg === "--tz-threshold" && argv[i + 1]) tzNullThreshold = Number(argv[++i]);
    else if (!arg.startsWith("-")) files.push(arg);
  }

  if (!files.length && !healthUrl) {
    const statsDir = dir || path.join(process.env.DATA_DIR || path.join(__dirname, "..", "data"), "stats");
    if (fs.existsSync(statsDir)) {
      for (const name of fs.readdirSync(statsDir).sort()) {
        if (FILE_RE.test(name)) files.push(path.join(statsDir, name));
      }
    }
  }

  let anyAnomaly = false;
  const aliasesByDir = new Map();
  for (const file of files) {
    const statsDir = path.dirname(path.resolve(file));
    if (!aliasesByDir.has(statsDir)) aliasesByDir.set(statsDir, await readTitleAliases(statsDir));
    const report = await auditFile(file, { tzNullThreshold, aliases: aliasesByDir.get(statsDir) });
    if (report.hasAnomalies) {
      anyAnomaly = true;
      console.log(formatReport(report).join("\n"));
    }
  }

  if (healthUrl) {
    const headers = cookie ? { Cookie: cookie } : {};
    const { health, issues } = await auditHealth(healthUrl, headers);
    if (issues.length) {
      anyAnomaly = true;
      console.log(`=== health (${healthUrl}) ===`);
      console.log(`  [counters] ${issues.join(", ")}`);
      console.log(`  activeWatchSessions=${health.activeWatchSessions}, activeRoomSegments=${health.activeRoomSegments}`);
    }
  }

  process.exitCode = anyAnomaly ? 1 : 0;
}

if (require.main === module) {
  main().catch(err => {
    console.error("[audit-stats] Error:", err.message);
    process.exitCode = 2;
  });
}

module.exports = { auditFile, auditHealth, formatReport };

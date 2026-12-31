"use strict";

function resolveTitleAlias(tid, aliases) {
  const visited = [];
  for (let i = 0; i < 4; i++) {
    visited.push(tid);
    const next = Object.hasOwn(aliases, tid) ? aliases[tid] : null;
    if (typeof next !== "string" || !next) break;
    const cycle = visited.indexOf(next);
    if (cycle !== -1) return visited.slice(cycle).sort()[0];
    tid = next;
  }
  return tid;
}

module.exports = { resolveTitleAlias };

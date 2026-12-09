'use strict';
// Memory per agent pane: the resident size of the pane's shell and everything
// under it (the agent, its MCP servers, its tools). One `ps` call covers every
// pane; it runs through execFile with a fixed argv, never a shell.

const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

// pid -> { ppid, rss } in KiB, from `ps -A -o pid=,ppid=,rss=` output.
function parsePs(text) {
  const table = new Map();
  for (const line of String(text).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), rss: Number(m[3]) });
  }
  return table;
}

// The summed RSS (KiB) of `pid` and all its descendants, or null when the pid
// is not running. A null or malformed table (a failed snapshot) is "unknown",
// never "gone": callers must fall back to a per-pid liveness check.
function treeRss(table, pid) {
  if (!table || typeof table.has !== 'function') return null;
  if (!table.has(pid)) return null;
  const kids = new Map();
  for (const [p, { ppid }] of table) {
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(p);
  }
  let total = 0;
  const todo = [pid];
  const seen = new Set();
  while (todo.length) {
    const p = todo.pop();
    if (seen.has(p)) continue;
    seen.add(p);
    total += table.get(p).rss;
    for (const k of kids.get(p) || []) todo.push(k);
  }
  return total;
}

// A process census for every live pid. On success the Map is flagged
// `complete: true`; on an error or the 4 s timeout it is flagged
// `complete: false`, so a caller can tell "ps failed" from "no processes" and
// never read a failed snapshot as "every worker is dead". `deps.execFile` is
// injectable so the failure path is testable without a real `ps`.
function processTable(deps = {}) {
  const runPs = deps.execFile || execFile;
  return new Promise((resolve) => {
    runPs('ps', ['-A', '-o', 'pid=,ppid=,rss='], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        const failed = new Map();
        failed.complete = false;
        resolve(failed);
        return;
      }
      const table = parsePs(stdout);
      table.complete = true;
      resolve(table);
    });
  });
}

// What this host can still take, from /proc/meminfo plus the load average. A
// platform without /proc reports null for memory and swap, so a gate never
// refuses on a number it could not read. `deps` makes every source injectable.
function hostCapacity(deps = {}) {
  const read = deps.readFile || ((f) => fs.readFileSync(f, 'utf8'));
  const sys = deps.os || os;
  const out = { availableKb: null, totalKb: null, swapUsedPct: null, load1: null, cpus: null };
  try {
    const kb = {};
    for (const line of String(read('/proc/meminfo')).split('\n')) {
      const m = /^([A-Za-z()_]+):\s+(\d+)\s*kB\s*$/.exec(line.trim());
      if (m) kb[m[1]] = Number(m[2]);
    }
    if (Number.isFinite(kb.MemAvailable)) out.availableKb = kb.MemAvailable;
    if (Number.isFinite(kb.MemTotal)) out.totalKb = kb.MemTotal;
    if (Number.isFinite(kb.SwapTotal) && kb.SwapTotal > 0 && Number.isFinite(kb.SwapFree)) {
      out.swapUsedPct = Math.round(((kb.SwapTotal - kb.SwapFree) / kb.SwapTotal) * 1000) / 10;
    }
  } catch {
    // No /proc: memory stays unknown.
  }
  try {
    const load = sys.loadavg();
    if (Array.isArray(load) && Number.isFinite(load[0])) out.load1 = load[0];
    const cpus = sys.cpus();
    if (Array.isArray(cpus) && cpus.length) out.cpus = cpus.length;
  } catch {
    // Load stays unknown.
  }
  return out;
}

// True only when the snapshot can be trusted to list every process: `ps`
// succeeded and produced at least one row. An empty or failed table is
// unusable, and a caller must probe a pid directly instead of assuming it died.
function tableUsable(table) {
  return Boolean(table) && typeof table.has === 'function' && table.complete !== false && table.size > 0;
}

// True when the snapshot itself failed (a `ps` error or timeout), as opposed to
// a clean run that listed no processes.
function tableFailed(table) {
  return Boolean(table) && table.complete === false;
}

// Signal 0 probe: true while the pid exists. EPERM means the process exists but
// belongs to another user.
function pidAlive(pid, kill = process.kill.bind(process)) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return false;
  try {
    kill(target, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

// True while any process is left in the group `pid` leads. A headless run is
// spawned detached, so its supervisor leads a group that holds the agent: the
// agent can outlive a killed supervisor. Pid 1 and below are refused because
// kill(-1) addresses every process.
function groupAlive(pid, kill = process.kill.bind(process)) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 1) return false;
  try {
    kill(-target, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

module.exports = {
  hostCapacity, parsePs, treeRss, processTable, tableUsable, tableFailed, pidAlive, groupAlive };

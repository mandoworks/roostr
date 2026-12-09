'use strict';

// Background waiter CLI (`roostr wait`):
// Polls the worker registry until watched workers reach a settled state
// ('done', 'failed', or 'waiting-approval'), then exits 0 (or 124 on timeout,
// 2 if no workers match).

const registry = require('./registry');

const SETTLED_STATES = new Set(['done', 'failed', 'waiting-approval']);

function parseArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const ids = [];
  let owner = null;
  let anyFlag = false;
  let allFlag = false;
  let activeOnly = false;
  let timeoutSec = null;
  let intervalMs = 2000;
  let json = false;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      help = true;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--any') {
      anyFlag = true;
    } else if (a === '--all') {
      allFlag = true;
    } else if (a === '--active') {
      activeOnly = true;
    } else if (a === '--owner') {
      if (i + 1 >= args.length) throw new Error('--owner requires a value');
      owner = args[++i];
    } else if (a.startsWith('--owner=')) {
      owner = a.slice('--owner='.length);
    } else if (a === '--timeout') {
      if (i + 1 >= args.length) throw new Error('--timeout requires a value');
      timeoutSec = Number(args[++i]);
    } else if (a.startsWith('--timeout=')) {
      timeoutSec = Number(a.slice('--timeout='.length));
    } else if (a === '--interval') {
      if (i + 1 >= args.length) throw new Error('--interval requires a value');
      intervalMs = Number(args[++i]);
    } else if (a.startsWith('--interval=')) {
      intervalMs = Number(a.slice('--interval='.length));
    } else if (a.startsWith('-')) {
      throw new Error(`unknown option: ${a}`);
    } else {
      ids.push(a);
    }
  }

  if (timeoutSec !== null && (!Number.isFinite(timeoutSec) || timeoutSec < 0)) {
    throw new Error('--timeout must be a non-negative number of seconds');
  }
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new Error('--interval must be a non-negative number of milliseconds');
  }
  intervalMs = Math.max(50, Math.floor(intervalMs));

  let mode;
  if (anyFlag && !allFlag) mode = 'any';
  else if (allFlag && !anyFlag) mode = 'all';
  else if (anyFlag && allFlag) mode = 'all';
  else if (owner && ids.length === 0) mode = 'any';
  else mode = 'all';

  return { ids, owner, mode, activeOnly, timeoutSec, intervalMs, json, help };
}

function selectWatchedWorkers(records, { ids = [], owner = null, activeOnly = false } = {}) {
  const idSet = new Set(ids);
  const ownerLower = owner ? String(owner).toLowerCase() : null;

  return records.filter((w) => {
    if (!w || w.archived === true || w.role === 'orchestrator') return false;
    if (activeOnly && SETTLED_STATES.has(w.state)) return false;
    const matchId = idSet.size > 0 && idSet.has(w.id);
    const wOwner = (w.owner || w.orchestrator || '').toLowerCase();
    const matchOwner = ownerLower !== null && wOwner === ownerLower;
    if (idSet.size > 0 && ownerLower !== null) return matchId || matchOwner;
    if (idSet.size > 0) return matchId;
    if (ownerLower !== null) return matchOwner;
    return true;
  });
}

function formatWorkerSummary(w) {
  return {
    id: w.id,
    state: w.state || 'unknown',
    owner: w.owner || w.orchestrator || null,
    task: w.task || null,
    cwd: w.cwd || null,
    logFile: w.logFile || null,
    session: w.session || null,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForWorkers(opts = {}, deps = {}) {
  const listFn = deps.listWorkers || ((o) => registry.listWorkers(o));
  const registryOpts = opts.registryOpts || {};
  const ids = opts.ids || [];
  const owner = opts.owner || null;
  const mode = opts.mode || (owner && ids.length === 0 ? 'any' : 'all');
  const activeOnly = Boolean(opts.activeOnly);
  const intervalMs = Math.max(50, opts.intervalMs ?? 2000);
  const timeoutMs = opts.timeoutSec != null ? opts.timeoutSec * 1000 : null;
  const startMs = Date.now();

  const initial = selectWatchedWorkers(listFn(registryOpts), { ids, owner, activeOnly });
  if (initial.length === 0) {
    return {
      status: 'no-match',
      exitCode: 2,
      mode,
      settled: [],
      pending: [],
      elapsedMs: Date.now() - startMs,
    };
  }

  // With --owner ... --any, skip already-settled history whenever active
  // workers exist so stale runs do not short-circuit waiting on active ones.
  let watchedIds;
  if (!activeOnly && owner && ids.length === 0 && mode === 'any') {
    const activeInitial = initial.filter((w) => !SETTLED_STATES.has(w.state));
    watchedIds = new Set((activeInitial.length > 0 ? activeInitial : initial).map((w) => w.id));
  } else {
    watchedIds = new Set(initial.map((w) => w.id));
  }

  while (true) {
    const records = listFn(registryOpts);
    const byId = new Map(records.map((w) => [w.id, w]));
    const settled = [];
    const pending = [];

    for (const id of watchedIds) {
      const w = byId.get(id);
      if (!w) {
        pending.push(id);
        continue;
      }
      if (SETTLED_STATES.has(w.state)) {
        settled.push(formatWorkerSummary(w));
      } else {
        pending.push(id);
      }
    }

    const isDone = mode === 'any' ? settled.length > 0 : pending.length === 0;
    const elapsedMs = Date.now() - startMs;

    if (isDone) {
      return { status: 'settled', exitCode: 0, mode, settled, pending, elapsedMs };
    }
    if (timeoutMs !== null && elapsedMs >= timeoutMs) {
      return { status: 'timeout', exitCode: 124, mode, settled, pending, elapsedMs };
    }

    const waitMs = timeoutMs !== null
      ? Math.max(1, Math.min(intervalMs, timeoutMs - elapsedMs))
      : intervalMs;
    await sleep(waitMs);
  }
}

function usageText() {
  return [
    'Usage: roostr wait [<id>...] [--owner <name>] [--any | --all] [--active] [--timeout <sec>] [--interval <ms>] [--json]',
    '',
    'Wait for watched workers to reach a settled state (done, failed, waiting-approval).',
    'Exit codes: 0 settled, 2 no matching workers, 124 timeout.',
  ].join('\n') + '\n';
}

async function main(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    stderr.write(`roostr wait: ${err.message}\n`);
    return 1;
  }

  if (opts.help) {
    stdout.write(usageText());
    return 0;
  }

  // With no ids and no owner, --any settles on the first worker in the whole
  // registry, including other orchestrators' runs. Say so instead of silently
  // watching everyone.
  if (opts.mode === 'any' && opts.ids.length === 0 && !opts.owner) {
    stderr.write('roostr wait: warning: no ids or --owner given; watching every worker in the registry\n');
  }

  const res = await waitForWorkers(opts, deps);

  if (res.exitCode === 2) {
    stderr.write('roostr wait: no matching active workers found\n');
    if (opts.json) {
      stdout.write(JSON.stringify({ status: 'no-match', mode: res.mode, settled: [], pending: [], elapsedMs: res.elapsedMs }) + '\n');
    }
    return 2;
  }

  if (opts.json) {
    const { status, mode, settled, pending, elapsedMs } = res;
    stdout.write(JSON.stringify({ status, mode, settled, pending, elapsedMs }) + '\n');
  } else {
    for (const w of res.settled) {
      stdout.write(`${w.id}\t${w.state}${w.task ? `\t${w.task}` : ''}\n`);
    }
    if (res.status === 'timeout') {
      stderr.write(`roostr wait: timed out after ${res.elapsedMs}ms (${res.pending.length} pending)\n`);
    }
  }

  return res.exitCode;
}

module.exports = {
  SETTLED_STATES,
  parseArgs,
  waitForWorkers,
  main,
};

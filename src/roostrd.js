'use strict';
// roostrd: the unified roostr control-plane daemon.
//
// One process owns the standalone control plane: it samples host memory and
// per-worker RSS, reconciles crashed workers in the registry, sweeps expired
// approvals, reaps idle workers with a PID and command check, and streams
// newline-delimited JSON events to every connected client (the TUI and the
// web dashboard). It listens on a Unix domain socket under ~/.roostr/ and
// writes a PID file next to it.
//
// The daemon is the single long-lived writer in the standalone architecture,
// but it is deliberately forgiving: every tick is independently try/caught and
// the per-tick work is dependency injected, so the module can be tested, and a
// failed probe never takes the loop down. When roostrd is not running, callers
// fall back to the atomic, lock-guarded file reads and writes in src/state.js
// and src/registry.js.
//
// Privacy line: events carry numbers, ids and state names, never prompts,
// transcripts or pane screens.

const fs = require('fs');
const net = require('node:net');
const os = require('os');
const path = require('path');
const state = require('./state');
const stateDir = require('./state-dir');
const registry = require('./registry');
const t3 = require('./t3');
const webhooks = require('./webhooks');
const ram = require('./ram');
const governor = require('./governor');
const approvals = require('./approvals');
const runner = require('./runner');
const wakeup = require('./wakeup');

const DEFAULT_TICK_MS = Number(process.env.ROOSTR_TICK_MS) || 10000;
const DIR_ENV_NAMES = ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'];

const USAGE = [
  'usage: roostr daemon <serve|ensure|status|stop>',
  '       roostr daemon serve    run the control plane in the foreground',
  '       roostr daemon ensure   start it in the background when it is not running',
  '       roostr daemon status   report whether it is running',
  '       roostr daemon stop     stop a running control plane',
].join('\n');

// Resolve one state path. Explicit options win so tests and sibling callers can
// point at an isolated dir without touching process.env.
function resolvePath(relPath, fileEnvNames, options = {}) {
  if (options.file) return options.file;
  if (options.dir) return path.join(options.dir, relPath);
  const env = options.env;
  if (env) {
    for (const name of fileEnvNames) {
      if (env[name]) return env[name];
    }
    for (const name of DIR_ENV_NAMES) {
      if (env[name]) return path.join(env[name], relPath);
    }
  }
  return stateDir.resolvePath(relPath, fileEnvNames, { dirEnvNames: DIR_ENV_NAMES });
}

function socketPath(options = {}) {
  return resolvePath('roostrd.sock', ['ROOSTR_DAEMON_SOCK', 'CREW_BOARD_DAEMON_SOCK'], options);
}

function pidFile(options = {}) {
  return resolvePath('roostrd.pid', ['ROOSTR_DAEMON_PID', 'CREW_BOARD_DAEMON_PID'], options);
}

function swapyCensusFile(options = {}) {
  return resolvePath('swapy-census.json', ['ROOSTR_SWAPY_CENSUS', 'CREW_BOARD_SWAPY_CENSUS'], options);
}

function registryOptions(options = {}) {
  if (options.registryOptions) return options.registryOptions;
  if (options.dir) return { dir: options.dir };
  if (options.env) return { env: options.env };
  return {};
}

// ---- sampling --------------------------------------------------------------

// Parse /proc/meminfo into KiB numbers and two percentages. Unknown keys are
// ignored, so a trimmed or unusual file still yields what it can.
function parseMeminfo(text) {
  const out = {
    totalKb: null,
    freeKb: null,
    availableKb: null,
    swapTotalKb: null,
    swapFreeKb: null,
  };
  const want = {
    MemTotal: 'totalKb',
    MemFree: 'freeKb',
    MemAvailable: 'availableKb',
    SwapTotal: 'swapTotalKb',
    SwapFree: 'swapFreeKb',
  };
  for (const line of String(text).split('\n')) {
    const m = /^([A-Za-z()_]+):\s+(\d+)\s*kB\s*$/.exec(line.trim());
    if (!m) continue;
    const key = want[m[1]];
    if (key) out[key] = Number(m[2]);
  }
  const usedKb = out.totalKb != null && out.availableKb != null ? out.totalKb - out.availableKb : null;
  out.memUsedPct = usedKb != null && out.totalKb > 0 ? Math.round((usedKb / out.totalKb) * 1000) / 10 : null;
  const swapUsedKb = out.swapTotalKb != null && out.swapFreeKb != null ? out.swapTotalKb - out.swapFreeKb : null;
  out.swapUsedKb = swapUsedKb;
  out.swapUsedPct = swapUsedKb != null && out.swapTotalKb > 0 ? Math.round((swapUsedKb / out.swapTotalKb) * 1000) / 10 : null;
  return out;
}

// Host memory plus the optional Swapy census (a macOS swap sampler). Both are
// best effort: a missing /proc or census file is a null field, never a throw.
function sampleHostMemory(options = {}) {
  const meminfoFile = options.meminfoFile || '/proc/meminfo';
  let meminfo = null;
  try {
    meminfo = parseMeminfo(fs.readFileSync(meminfoFile, 'utf8'));
  } catch {
    meminfo = null;
  }
  let swapy = null;
  try {
    swapy = JSON.parse(fs.readFileSync(options.swapyCensusFile || swapyCensusFile(options), 'utf8'));
  } catch {
    swapy = null;
  }
  return { meminfo, swapy };
}

// Per-worker resident size from one process census. A pid that is gone reports
// rssKb null and alive false. A failed census (`ps` error or timeout) is
// "unknown", so the pid is probed directly when a `processAlive` is supplied,
// never reported dead from the bad sample alone.
function sampleWorkerRss({ workers = [], table = null, processAlive = null } = {}) {
  const usable = ram.tableUsable(table);
  const failed = ram.tableFailed(table);
  return workers.map((w) => {
    let rssKb = null;
    let alive = false;
    const pid = Number.isInteger(w.pid) ? w.pid : null;
    if (pid != null && failed) {
      alive = typeof processAlive === 'function' ? Boolean(processAlive(pid)) : null;
    } else if (pid != null && usable) {
      alive = table.has(pid);
      if (alive) rssKb = ram.treeRss(table, pid);
    }
    return { id: w.id, pid: w.pid == null ? null : w.pid, rssKb, alive };
  });
}

const isPidAlive = ram.pidAlive;

// ---- reconciliation --------------------------------------------------------

// Mark crashed `working` workers as `failed`. A worker parked in zero-RAM
// hibernation has no live pid on purpose, so `hibernated: true` is skipped. The
// update function is injected so a caller can point at any registry.
//
// A process table is never enough evidence of death: a pid it does not list is
// probed directly, and a headless row with no exit file also keeps working while
// its process group has members. Only a working row that has been dead for two
// consecutive cycles with no exit file is finally marked `failed`. The missing
// state is carried on the row as `missingSince` when the registry persists it,
// and otherwise in `missingTracker` (a Map the daemon owns across ticks).
function reconcileDeadWorkers({
  workers = [],
  table = null,
  updateStatus,
  now = Date.now(),
  processAlive = isPidAlive,
  groupAlive = ram.groupAlive,
  missingTracker = null,
  dispatchWakeup = wakeup.dispatchWakeup,
  ledgerFile = null,
} = {}) {
  const reconciled = [];
  for (const w of workers) {
    if (!w || !w.id) continue;
    const hibernated = w.hibernated === true;
    // A normal row only reconciles while working. A hibernated row is inspected
    // too: the whole point of hibernation is that the heavy process is gone, so
    // a pid that never left (or a session that died) must be visible, not
    // skipped forever.
    if (!hibernated && w.state !== 'working') continue;
    // A t3 worker's truth is the server-side thread, not the local CLI pid.
    if (w.kind === 't3' && w.session) continue;
    if (!Number.isInteger(w.pid)) continue;
    // Being listed proves life; being absent does not prove death, so an
    // unlisted pid is always probed.
    let alive = Boolean(table && typeof table.has === 'function' && table.has(w.pid))
      || Boolean(processAlive(w.pid));
    // A supervised run leaves its exit code next to the log. A signal stop or a
    // clean exit is done, not a crash.
    let code = null;
    if (!alive) {
      try {
        const exitFile = w.logFile
          ? `${w.logFile}.exit`
          : path.join(stateDir.resolvePath('logs'), `${w.id}.log.exit`);
        const raw = fs.readFileSync(exitFile, 'utf8').trim();
        if (/^\d+$/.test(raw)) code = Number(raw);
      } catch {
        // No code yet.
      }
      // No exit code and a populated group: the supervisor is gone but the
      // agent is still working.
      if (code == null && !hibernated && w.mode === 'headless') alive = Boolean(groupAlive(w.pid));
    }
    if (alive) {
      // The pid came back: forget the miss so a later lapse starts over.
      if (missingTracker && missingTracker.has(w.id)) missingTracker.delete(w.id);
      if (w.missingSince) {
        if (typeof updateStatus === 'function') updateStatus(w.id, { missingSince: null }, { now });
      }
      continue;
    }
    const stopped = code === 0 || code === 129 || code === 130 || code === 143;
    // With no exit evidence, one bad sample must not kill a live row: a working
    // worker has to be missing twice in a row before it is marked failed.
    if (!hibernated && code == null && !stopped) {
      const prior = w.missingSince || (missingTracker ? missingTracker.get(w.id) : null) || null;
      if (prior == null) {
        const since = new Date(now).toISOString();
        if (missingTracker) missingTracker.set(w.id, since);
        if (typeof updateStatus === 'function') updateStatus(w.id, { missingSince: since }, { now });
        continue;
      }
    }
    if (missingTracker) missingTracker.delete(w.id);
    const next = stopped && !hibernated ? 'done' : 'failed';
    if (typeof updateStatus === 'function') {
      updateStatus(w.id, {
        state: next,
        exitCode: code,
        missingSince: null,
        ...(hibernated ? {
          hibernated: false,
          rssKb: null,
          note: 'died while hibernated',
          resumeError: 'died while hibernated',
        } : {}),
      }, { now });
    }
    reconciled.push(w.id);
    runner.recordExitOutcome(w, { state: next, exitCode: code, now, ledgerFile });
    try {
      const event = next === 'done' ? 'worker.done' : 'worker.failed';
      Promise.resolve(dispatchWakeup(event, { ...w, state: next }, { now })).catch(() => {});
    } catch {
      // Never fail a tick on wakeup.
    }
  }
  return reconciled;
}

// ---- t3 thread reconciliation ----------------------------------------------

// The local CLI of a t3 worker is disposable: killing it detaches, and the
// thread keeps running. Status comes from the thread, and only a transition is
// emitted so the board does not get a heartbeat storm.
function t3State(status, blocked) {
  if (blocked) return 'waiting-approval';
  if (status === 'failed' || status === 'stopped') return 'failed';
  if (status === 'done' || status === 'complete' || status === 'completed' || status === 'settled') return 'done';
  return 'working';
}

async function sweepT3Workers({
  workers = [],
  updateStatus,
  emit = webhooks.emit,
  now = Date.now(),
  statusFn = t3.threadStatus,
  statusCache = null,
  dispatchWakeup = wakeup.dispatchWakeup,
  ledgerFile = null,
} = {}) {
  const changed = [];
  for (const w of workers) {
    if (!w || w.kind !== 't3' || !w.session || w.state === 'done' || w.state === 'failed') continue;
    // A mac thread must be read over its own link, never the local server.
    const linkOpts = w.remoteHost ? { remote: { sshHost: w.remoteHost }, mcpUrl: w.mcpUrl, environmentId: w.environmentId } : {};
    const st = statusCache && statusCache.has(w.session)
      ? statusCache.get(w.session)
      : await statusFn(w.session, linkOpts);
    if (statusCache) statusCache.set(w.session, st);
    if (!st) continue;
    const next = t3State(st.status, st.blocked);
    if (next === w.state) {
      if (st.link && st.link !== w.threadLink && typeof updateStatus === 'function') {
        updateStatus(w.id, { threadLink: st.link }, { now });
      }
      continue;
    }
    if (typeof updateStatus === 'function') updateStatus(w.id, { state: next, rssKb: next === 'working' ? undefined : 0 }, { now });
    changed.push({ id: w.id, state: next });
    if (next === 'done' || next === 'failed') {
      runner.recordExitOutcome(w, { state: next, t3Status: st.status, now, ledgerFile });
    }
    const event = next === 'done' ? 'worker.done' : next === 'failed' ? 'worker.failed' : 'worker.blocked';
    try {
      emit(event, {
        worker_id: w.id,
        pane_id: w.id,
        agent: 't3',
        task: w.task,
        model: w.model,
        effort: w.effort,
        status: next,
        severity: next === 'waiting-approval' ? 'action' : 'notice',
      }).catch(() => {});
    } catch {
      // Never fail a tick on a webhook.
    }
    try {
      Promise.resolve(dispatchWakeup(event, { ...w, state: next }, { now })).catch(() => {});
    } catch {
      // Never fail a tick on wakeup.
    }
  }
  return changed;
}

// ---- task lifecycle --------------------------------------------------------

// A finished registry worker carries the task id. Mirror a terminal state into
// tasks.json: a clean exit waits in `review`, a failed worker blocks its task.
// Either way dependants stay unready until `tasks accept` writes `done`.
function syncTaskOutcomes(workers = [], options = {}) {
  const tasks = options.tasks || require('./tasks');
  const file = options.tasksFile || process.env.ROOSTR_TASKS_FILE
    || tasks.taskFile(options.cwd || process.cwd());
  const finished = workers.filter((w) => w && w.id && (w.state === 'done' || w.state === 'failed'));
  if (!finished.length) return [];
  let changed = [];
  const apply = (raw) => {
    changed = [];
    for (const w of finished) {
      const row = (raw.tasks || []).find((t) => t && t.id === w.id);
      // Only a working task takes its worker's exit. A rejected task is pending
      // again and a reviewed one is settled: an old exit must not move either.
      if (!row || row.status !== 'working') continue;
      row.status = w.state === 'done' ? 'review' : 'blocked';
      changed.push({ id: w.id, status: row.status });
    }
    return changed.length > 0;
  };
  try {
    // Look first without the lock, so a tick with nothing to do takes none.
    if (!apply(tasks.load(file))) return [];
    state.updateTaskFile(file, apply);
  } catch {
    return [];
  }
  return changed;
}

// ---- t3 native questions -> approvals --------------------------------------

// Find the one pending approval that already mirrors this worker or thread.
// The id on the worker wins, then any pending approval carrying the same thread
// id, then any pending approval for the worker id. The thread id is the durable
// join: a row that lost `pendingApprovalId` still dedupes.
function findPendingApprovalFor(api, w, approvalsOptions) {
  const load = api && api.loadApprovals;
  if (typeof load !== 'function' || !w) return null;
  let list;
  try {
    list = load(approvalsOptions) || [];
  } catch {
    return null;
  }
  const byId = w.pendingApprovalId
    ? list.find((a) => a && a.status === 'pending' && a.id === w.pendingApprovalId)
    : null;
  if (byId) return byId;
  const byThread = w.session
    ? list.find((a) => a && a.status === 'pending' && a.context && a.context.threadId === w.session)
    : null;
  if (byThread) return byThread;
  return list.find((a) => a && a.status === 'pending' && a.agentId === w.id) || null;
}

// Mirror a blocked T3 native question into exactly one Roostr approval, and
// close the mirror once the thread stops being blocked. An approval creation
// failure must never fail a tick.
async function sweepT3Questions({
  workers = [],
  updateStatus,
  approvalsApi = approvals,
  approvalsOptions = {},
  now = Date.now(),
  statusFn = t3.threadStatus,
  statusCache = null,
  dispatchWakeup = wakeup.dispatchWakeup,
  ledgerFile = null,
} = {}) {
  const created = [];
  const answered = [];
  const patch = typeof updateStatus === 'function' ? updateStatus : () => {};

  for (const w of workers) {
    if (!w || !w.id || w.kind !== 't3' || !w.session || w.archived === true) continue;
    if (w.state === 'done' || w.state === 'failed') continue;

    const linkOpts = w.remoteHost ? { remote: { sshHost: w.remoteHost }, mcpUrl: w.mcpUrl, environmentId: w.environmentId } : {};
    let st = statusCache && statusCache.has(w.session) ? statusCache.get(w.session) : null;
    if (st === null) {
      try {
        st = await statusFn(w.session);
      } catch {
        st = null;
      }
      if (statusCache) statusCache.set(w.session, st);
    }
    if (!st) continue;

    try {
      if (st.blocked) {
        const existing = findPendingApprovalFor(approvalsApi, w, approvalsOptions);
        if (existing) {
          // Reuse; never file a second approval for the same worker or thread.
          if (w.pendingApprovalId !== existing.id || w.state !== 'waiting-approval') {
            patch(w.id, {
              pendingApprovalId: existing.id,
              state: 'waiting-approval',
              hibernated: true,
              rssKb: 0,
            }, { now });
          }
          continue;
        }
        const link = st.link || w.threadLink || null;
        const threadId = w.session;
        let approval;
        let wasCreated = true;
        if (typeof approvalsApi.createT3Approval === 'function') {
          // The engine re-checks under the approvals file lock, so two sweeps
          // racing on the same thread still produce one row.
          const out = approvalsApi.createT3Approval({
            agentId: w.id,
            action: 'answer T3 question',
            host: w.host || 'ovh',
            cwd: w.cwd || process.cwd(),
            riskClass: 'routine',
            owner: w.owner || 'orchestrator',
            context: {
              kind: 't3-question',
              summary: `T3 thread ${link || threadId} is waiting for an answer`,
              threadLink: link,
              threadId,
            },
          }, approvalsOptions);
          approval = out.approval;
          wasCreated = out.created !== false;
        } else {
          approval = approvalsApi.createApproval({
            agentId: w.id,
            action: 'answer T3 question',
            host: w.host || 'ovh',
            cwd: w.cwd || process.cwd(),
            riskClass: 'routine',
            owner: w.owner || 'orchestrator',
            context: {
              kind: 't3-question',
              summary: `T3 thread ${link || threadId} is waiting for an answer`,
              threadLink: link,
              threadId,
            },
          }, approvalsOptions);
        }
        // A t3 local CLI is disposable and the thread keeps running, so park
        // the row as hibernated: the decision resumes it with a thread send.
        patch(w.id, {
          pendingApprovalId: approval.id,
          state: 'waiting-approval',
          hibernated: true,
          rssKb: 0,
        }, { now });
        if (wasCreated) {
          created.push({ id: w.id, approvalId: approval.id });
          try {
            Promise.resolve(dispatchWakeup('worker.blocked', { ...w, state: 'waiting-approval' }, { now })).catch(() => {});
          } catch {
            // Never fail a tick on wakeup.
          }
        }
      } else {
        // The thread unblocked. Close whatever mirror still points at it, even
        // when the row lost its own `pendingApprovalId`: the thread id in the
        // approval context is the join key, and a second sweep must never leave
        // a stale question behind for a worker that is running again.
        const mirror = findPendingApprovalFor(approvalsApi, w, approvalsOptions);
        const wantsReset = Boolean(w.pendingApprovalId)
          || w.state === 'waiting-approval'
          || w.hibernated === true;
        if (mirror) {
          const markAnswered = approvalsApi && approvalsApi.markApprovalAnswered;
          if (typeof markAnswered === 'function') {
            markAnswered(mirror.id, { decidedBy: 't3', now }, approvalsOptions);
            answered.push({ id: w.id, approvalId: mirror.id });
          }
        }
        if (mirror || wantsReset) {
          const nextState = t3State(st.status, false);
          patch(w.id, {
            pendingApprovalId: null,
            state: nextState,
            hibernated: false,
            rssKb: undefined,
          }, { now });
          if (nextState === 'done' || nextState === 'failed') {
            runner.recordExitOutcome(w, { state: nextState, t3Status: st.status, now, ledgerFile });
          }
        }
      }
    } catch {
      // Never fail a tick on one approval.
    }
  }
  return { created, answered };
}

// ---- t3 thread retention ---------------------------------------------------

const DEFAULT_THREAD_RETENTION_DAYS = 7;

// 0 disables the sweep. A bad value falls back to the default rather than
// quietly archiving everything.
function threadRetentionDays(options = {}) {
  const raw = options.threadRetentionDays !== undefined
    ? options.threadRetentionDays
    : process.env.ROOSTR_THREAD_RETENTION_DAYS;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_THREAD_RETENTION_DAYS;
  const days = Number(raw);
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_THREAD_RETENTION_DAYS;
}

// A worker with an approval still waiting must not disappear from the board.
function approvalPending(w, approvalsApi, approvalsOpts) {
  if (w.pendingApprovalId) return true;
  const load = approvalsApi && approvalsApi.loadApprovals;
  if (typeof load !== 'function') return false;
  try {
    return (load(approvalsOpts) || []).some((a) => a
      && a.status === 'pending'
      && (a.agentId === w.id || a.id === w.pendingApprovalId));
  } catch {
    return false;
  }
}

// Archive terminal t3 rows past the age threshold. The T3 thread is left
// untouched: Roostr only drops the row from the default board view, so the
// stored session handle still resumes. Returns the archived ids.
function archiveStaleT3({
  workers = [],
  updateStatus,
  emit = webhooks.emit,
  now = Date.now(),
  days = DEFAULT_THREAD_RETENTION_DAYS,
  approvals: approvalsApi = approvals,
  approvalsOptions = {},
} = {}) {
  const archived = [];
  if (!Number.isFinite(days) || days <= 0) return archived;
  const thresholdMs = days * 24 * 60 * 60 * 1000;
  for (const w of workers) {
    if (!w || !w.id || w.kind !== 't3') continue;
    if (w.state !== 'done' && w.state !== 'failed') continue;
    if (w.archived === true) continue;
    if (approvalPending(w, approvalsApi, approvalsOptions)) continue;
    const updatedMs = Date.parse(w.updatedAt || '');
    if (!Number.isFinite(updatedMs) || now - updatedMs <= thresholdMs) continue;
    if (typeof updateStatus === 'function') {
      updateStatus(w.id, { archived: true, archivedAt: new Date(now).toISOString() }, { now });
    }
    archived.push(w.id);
    try {
      emit('worker.done', {
        worker_id: w.id,
        pane_id: w.id,
        agent: 't3',
        task: w.task,
        model: w.model,
        effort: w.effort,
        status: 'done',
        severity: 'notice',
        note: 'archived',
      }).catch(() => {});
    } catch {
      // Never fail a tick on a webhook.
    }
    try {
      Promise.resolve(dispatchWakeup(event, { ...w, state: next }, { now })).catch(() => {});
    } catch {
      // Never fail a tick on wakeup.
    }
  }
  return archived;
}

// ---- idle reap -------------------------------------------------------------

// Registry workers in a terminal-but-open state look like panes to the
// governor. The mapping keeps the governor's Swapy rule (pid and command must
// match the record before a SIGTERM) unchanged.
function workerToPane(w) {
  return {
    pane_id: w.id,
    shell_pid: w.pid,
    pid: w.pid,
    command: w.command,
    agent: w.kind,
    model: w.model,
    rssKb: w.rssKb,
    workspace_id: w.placement,
    agent_session: w.session,
    agent_status: w.state,
    status_since: w.updatedAt || w.lastHeartbeat,
  };
}

// Governance reaper. `idle` and `done` workers past the threshold (30 minutes
// by default) are stopped only when governor.reapWorker confirms the pid and
// command still match the record. Returns { reaped, skipped, idle }.
function reapIdle(options = {}) {
  const gov = options.governor || governor;
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const workers = Array.isArray(options.workers) ? options.workers : [];
  const idleMinutes = Number.isFinite(options.idleMinutes) ? options.idleMinutes : gov.configured().idleReapMinutes;
  const thresholdMs = Number.isFinite(idleMinutes) ? idleMinutes * 60 * 1000 : undefined;
  const panes = workers.filter((w) => w && (w.state === 'idle' || w.state === 'done')).map(workerToPane);
  const statusMap = {};
  for (const p of panes) statusMap[p.pane_id] = { status: p.agent_status, since: p.status_since };
  const idle = gov.findIdlePanes(panes, statusMap, now, thresholdMs);
  const reaped = [];
  const skipped = [];
  for (const pane of idle) {
    const w = workers.find((x) => x.id === pane.pane_id);
    if (!w) continue;
    const wasDone = w.state === 'done';
    const baseReg = options.registry || registry;
    // governor.reapWorker marks every reaped worker failed; keep done workers
    // done so a finished run that is later reaped never turns into a failure.
    const reapReg = wasDone && baseReg && typeof baseReg.updateStatus === 'function'
      ? { ...baseReg, updateStatus: (id, patch, opts) => baseReg.updateStatus(id, { ...patch, state: 'done' }, opts) }
      : options.registry;
    const res = gov.reapWorker({
      id: w.id,
      pid: w.pid,
      command: w.command,
      record: w,
      processTable: options.table,
      registry: reapReg,
      registryDir: options.registryDir,
      now,
      killImpl: options.killImpl,
    });
    if (res && res.killed) {
      reaped.push(w.id);
      if (wasDone) {
        runner.recordExitOutcome(w, { state: 'done', exitCode: w.exitCode, late: true, now, ledgerFile: options.ledgerFile || null });
      } else {
        runner.recordExitOutcome(w, { state: 'failed', killed: true, now, ledgerFile: options.ledgerFile || null });
      }
    } else {
      skipped.push({ id: w.id, reason: (res && res.reason) || 'not reaped' });
    }
  }
  return { reaped, skipped, idle: idle.map((p) => p.pane_id) };
}

// ---- approval sweep --------------------------------------------------------

function expireApprovals(options = {}, now = Date.now()) {
  const api = options.approvals || approvals;
  if (!api || typeof api.expireStaleApprovals !== 'function') return [];
  const opts = options.approvalsOptions || (options.dir ? { dir: options.dir } : {});
  const deps = options.resumeDeps || {
    ...(options.spawnHeadless ? { spawnHeadless: options.spawnHeadless } : {}),
    ...(options.threadStatus ? { threadStatus: options.threadStatus } : {}),
    ...(options.processAlive ? { processAlive: options.processAlive } : {}),
    ...(options.killImpl ? { kill: options.killImpl } : {}),
    ...(options.delay ? { delay: options.delay } : {}),
    ...(options.warn ? { warn: options.warn } : {}),
  };
  let list;
  try {
    list = api.expireStaleApprovals(now, opts, deps);
  } catch {
    return [];
  }
  const stamp = new Date(now).toISOString();
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && a.status === 'denied-timeout' && a.decidedBy === 'system:ttl' && a.decidedAt === stamp)
    .map((a) => a.id);
}

// ---- the tick --------------------------------------------------------------

// One full control-plane cycle. Returns the event that was broadcast. Every
// dependency is injectable for tests.
async function runCycle(options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const regOpts = registryOptions(options);
  const processTable = options.processTable !== undefined
    ? options.processTable
    : await ram.processTable();
  const workers = Array.isArray(options.workers) ? options.workers : registry.listWorkers(regOpts);
  const updateStatus = typeof options.updateStatus === 'function'
    ? options.updateStatus
    : (id, patch) => registry.updateStatus(id, patch, regOpts);

  const memory = sampleHostMemory(options);
  const processAlive = typeof options.processAlive === 'function' ? options.processAlive : isPidAlive;
  const workerRss = sampleWorkerRss({ workers, table: processTable, processAlive });
  const reconciled = reconcileDeadWorkers({
    workers,
    table: processTable,
    updateStatus,
    now,
    processAlive,
    missingTracker: options.missingTracker || null,
    ledgerFile: options.ledgerFile || null,
  });
  const outcomeChanged = syncTaskOutcomes(
    registry.listWorkers(regOpts),
    { now, tasks: options.tasks, tasksFile: options.tasksFile }
  );
  const t3Status = new Map();
  const t3Changed = await sweepT3Workers({
    workers,
    updateStatus,
    now,
    statusFn: options.threadStatus,
    statusCache: t3Status,
    ledgerFile: options.ledgerFile || null,
  });
  const t3Approvals = await sweepT3Questions({
    workers,
    updateStatus,
    now,
    statusFn: options.threadStatus,
    statusCache: t3Status,
    approvalsApi: options.approvals,
    approvalsOptions: options.approvalsOptions || (options.dir ? { dir: options.dir } : {}),
    ledgerFile: options.ledgerFile || null,
  });
  const archived = archiveStaleT3({
    workers,
    updateStatus,
    now,
    days: threadRetentionDays(options),
    emit: options.emit,
    approvals: options.approvals,
    approvalsOptions: options.approvalsOptions || (options.dir ? { dir: options.dir } : {}),
  });
  // Reaping kills a process after the governor confirms its pid against the
  // live table. Without a trusted table there is nothing to confirm against, so
  // a bad `ps` sample skips the reaper instead of signalling blind.
  const reaped = ram.tableUsable(processTable)
    ? reapIdle({
      workers,
      table: processTable,
      now,
      idleMinutes: options.idleMinutes,
      registry: options.registry,
      registryDir: options.registryDir,
      governor: options.governor,
      killImpl: options.killImpl,
      ledgerFile: options.ledgerFile || null,
    })
    : { reaped: [], skipped: [], idle: [] };
  const expired = expireApprovals(options, now);
  // Let any timeout-triggered resume land before the tick is broadcast, so the
  // board never shows a decided approval next to a still-parked row.
  const resumeMap = (options.approvals && options.approvals.pendingResumes)
    || approvals.pendingResumes;
  if (resumeMap && resumeMap.size) {
    await Promise.allSettled([...resumeMap.values()]);
  }

  const event = {
    type: 'tick',
    at: new Date(now).toISOString(),
    host: os.hostname(),
    memory,
    workers: workerRss,
    reconciled,
    tasks: outcomeChanged,
    t3Changed,
    t3Approvals,
    archived,
    reaped: reaped.reaped,
    reapSkipped: reaped.skipped,
    expired,
  };
  const broadcast = options.broadcast || (options.server && options.server.broadcast);
  if (typeof broadcast === 'function') broadcast(event);
  return event;
}

// ---- socket server ---------------------------------------------------------

// NDJSON broadcast server. Each client gets a hello line, then every event.
function createServer(options = {}) {
  const clients = new Set();
  function safeWrite(socket, obj) {
    try {
      socket.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }
  const server = net.createServer((socket) => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
    safeWrite(socket, { type: 'hello', pid: process.pid, at: new Date().toISOString() });
  });
  server.on('error', () => {});
  function broadcast(event) {
    for (const socket of clients) safeWrite(socket, event);
    return clients.size;
  }
  function close() {
    for (const socket of clients) {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
    clients.clear();
    return new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  return { server, broadcast, clients, close, safeWrite };
}

function cleanupFiles(options = {}) {
  for (const file of [socketPath(options), pidFile(options)]) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Already gone.
    }
  }
}

// In-process guard for the single-instance lock: the same pid can start a
// second server in tests (or by accident) without the pid file distinguishing
// it. Keyed by the resolved pid-file path.
const SERVE_LOCKS = new Set();

function lockKey(options = {}) {
  return path.resolve(pidFile(options));
}

// Single-instance lock under the state dir: the pid file is the lock. A live
// holder refuses the start; a stale pid file is replaced. The in-process Set
// closes the window between the liveness check and the socket bind for a second
// start inside one process.
function acquireDaemonLock(options = {}) {
  const key = lockKey(options);
  if (SERVE_LOCKS.has(key)) {
    const held = readPidDoc(options);
    return { ok: false, pid: held && held.pid != null ? held.pid : process.pid, file: pidFile(options) };
  }
  const doc = readPidDoc(options);
  const holder = doc && Number.isInteger(Number(doc.pid)) ? Number(doc.pid) : null;
  if (holder != null && holder !== process.pid && isPidAlive(holder, options.killImpl || undefined)) {
    return { ok: false, pid: holder, file: pidFile(options) };
  }
  const file = pidFile(options);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  state.writeJson(file, { pid: process.pid, socket: socketPath(options), startedAt: new Date().toISOString() });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Non-POSIX filesystems have no modes.
  }
  SERVE_LOCKS.add(key);
  return { ok: true, file };
}

function releaseDaemonLock(options = {}) {
  SERVE_LOCKS.delete(lockKey(options));
  cleanupFiles(options);
}

// Bind the socket, take the single-instance lock, and return a handle the
// caller drives. `runOnce()` performs a single cycle; `stop()` tears everything
// down.
async function startServer(options = {}) {
  const sock = socketPath(options);
  const pid = pidFile(options);
  const lock = acquireDaemonLock(options);
  if (!lock.ok) {
    const err = new Error(`another roostrd instance is already running for ${pid} (pid ${lock.pid})`);
    err.code = 'ROOSTR_DAEMON_LOCKED';
    err.pid = lock.pid;
    throw err;
  }
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  try {
    if (fs.existsSync(sock)) fs.unlinkSync(sock);
  } catch {
    // A stale socket will be replaced by listen() anyway.
  }
  const ctl = createServer(options);
  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        ctl.server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        ctl.server.off('error', onError);
        resolve();
      };
      ctl.server.once('error', onError);
      ctl.server.once('listening', onListening);
      ctl.server.listen(sock);
    });
  } catch (err) {
    // Do not leave a pid file claiming a daemon that never bound.
    releaseDaemonLock(options);
    throw err;
  }
  try {
    fs.chmodSync(sock, 0o600);
  } catch {
    // Non-POSIX filesystems have no modes.
  }

  // The reconcile miss count must survive between ticks of this daemon.
  const missingTracker = new Map();
  let timer = null;
  const handle = {
    socket: sock,
    pidFile: pid,
    server: ctl.server,
    broadcast: ctl.broadcast,
    clients: ctl.clients,
    runOnce: () => runCycle({ ...options, missingTracker, broadcast: ctl.broadcast }),
    setTimer(t) {
      if (timer) clearInterval(timer);
      timer = t;
      if (t && typeof t.unref === 'function') t.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await ctl.close();
      releaseDaemonLock(options);
    },
  };
  return handle;
}

// Foreground daemon: start, tick on an interval, and shut down on a signal.
async function serve(options = {}) {
  const handle = await startServer(options);
  const tickMs = Number.isFinite(options.tickMs) ? options.tickMs : DEFAULT_TICK_MS;
  let running = false;
  const loop = async () => {
    if (running) return;
    running = true;
    try {
      await handle.runOnce();
    } catch {
      // A failed tick must never end the loop.
    } finally {
      running = false;
    }
  };
  handle.setTimer(setInterval(loop, tickMs));
  const shutdown = () => {
    handle.stop().then(() => process.exit(0), () => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  await loop();
  return handle;
}

// ---- status / ensure / stop ------------------------------------------------

function readPidDoc(options = {}) {
  try {
    return JSON.parse(fs.readFileSync(pidFile(options), 'utf8'));
  } catch {
    return null;
  }
}

function status(options = {}) {
  const doc = readPidDoc(options);
  const sock = socketPath(options);
  const pid = doc && Number.isInteger(Number(doc.pid)) ? Number(doc.pid) : null;
  const running = pid != null && isPidAlive(pid, options.killImpl || undefined);
  return {
    running,
    pid: running ? pid : (doc && doc.pid) || null,
    socket: sock,
    pidFile: pidFile(options),
    startedAt: (doc && doc.startedAt) || null,
    stale: Boolean(doc) && !running,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Idempotent background start: a running daemon is left alone, otherwise a
// detached `roostr daemon serve` is spawned and we wait briefly for its pid.
async function ensure(options = {}) {
  const before = status(options);
  if (before.running) return { ...before, started: false };
  const spawnFn = options.spawn || require('child_process').spawn;
  const bin = options.bin || path.join(__dirname, '..', 'bin', 'roostr');
  const child = spawnFn(process.execPath, [bin, 'daemon', 'serve'], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  if (child && typeof child.unref === 'function') child.unref();
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 2000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await delay(100);
    const now = status(options);
    if (now.running) return { ...now, started: true };
  }
  return { ...status(options), started: true, error: 'roostrd did not start in time' };
}

function stop(options = {}) {
  const st = status(options);
  if (!st.running) {
    cleanupFiles(options);
    return { ...st, stopped: false };
  }
  try {
    (options.killImpl || process.kill.bind(process))(st.pid, 'SIGTERM');
  } catch {
    // The process may have exited between the check and the signal.
  }
  cleanupFiles(options);
  return { ...st, stopped: true };
}

// ---- CLI -------------------------------------------------------------------

async function main(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = Array.isArray(argv) ? argv : [];
  const sub = args[0] || 'status';
  const rest = args.slice(1);
  const options = deps.dir ? { dir: deps.dir } : (deps.env ? { env: deps.env } : {});

  if (sub === '-h' || sub === '--help' || rest.includes('-h') || rest.includes('--help')) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (sub === 'serve') {
    try {
      await serve({ ...options, ...(deps.tickMs ? { tickMs: deps.tickMs } : {}) });
    } catch (err) {
      stderr.write(`roostr daemon serve: ${(err && err.message) || String(err)}\n`);
      return 1;
    }
    return 0;
  }

  if (sub === 'ensure') {
    const res = await ensure(options);
    stdout.write(res.running
      ? `roostrd running pid=${res.pid} socket=${res.socket}\n`
      : `roostrd not running: ${res.error || 'unknown error'}\n`);
    return res.running ? 0 : 1;
  }

  if (sub === 'status') {
    const st = status(options);
    if (rest.includes('--json')) {
      stdout.write(JSON.stringify(st, null, 2) + '\n');
    } else {
      stdout.write(st.running
        ? `roostrd running pid=${st.pid} since ${st.startedAt || '?'} socket=${st.socket}\n`
        : `roostrd not running${st.stale ? ' (stale pid file)' : ''}\n`);
    }
    return st.running ? 0 : 1;
  }

  if (sub === 'stop') {
    const res = stop(options);
    stdout.write(res.stopped
      ? `roostrd stopped pid=${res.pid}\n`
      : 'roostrd was not running\n');
    return 0;
  }

  stderr.write(`roostr daemon: unknown subcommand ${sub}\n${USAGE}\n`);
  return 2;
}

module.exports = {
  DEFAULT_TICK_MS,
  USAGE,
  resolvePath,
  socketPath,
  pidFile,
  swapyCensusFile,
  parseMeminfo,
  sampleHostMemory,
  sampleWorkerRss,
  isPidAlive,
  reconcileDeadWorkers,
  syncTaskOutcomes,
  sweepT3Workers,
  sweepT3Questions,
  findPendingApprovalFor,
  threadRetentionDays,
  approvalPending,
  archiveStaleT3,
  workerToPane,
  reapIdle,
  expireApprovals,
  runCycle,
  createServer,
  startServer,
  serve,
  readPidDoc,
  status,
  ensure,
  stop,
  main,
};

'use strict';
// Active sessions failsafe view.
//
// Rows come from the registry, never from a live process, so the view still
// works after a crash took the board down. Every row carries the resume handle
// and a copyable command. Nothing here executes anything: the dashboard and the
// TUI only hand the command to a clipboard.
//
// Only rows that could still need rescuing are returned: working, waiting for
// approval, idle, and failed rows seen in the last 24 hours. A done row is
// finished, and an older row is too stale to be the failsafe.

const path = require('path');
const registry = require('./registry');
const sessions = require('./sessions');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STATES = new Set(['working', 'waiting-approval', 'idle', 'failed']);
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

function clean(value, max = 240) {
  if (value === null || value === undefined) return null;
  const text = String(value)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, max) : null;
}

function normalizeTool(tool) {
  const value = String(tool || '').trim().toLowerCase();
  return value === 'antigravity' || value === 'antigravity-cli' ? 'agy' : value;
}

// A resume command in the exact shape the tool's own CLI accepts. The session
// id is validated by the caller, so no shell quoting is needed. t3 resumes a
// thread rather than a local process.
function resumeCommand(tool, session) {
  if (!session) return null;
  const kind = normalizeTool(tool) || 'opencode';
  if (kind === 't3') return `t3 thread send ${session}`;
  let args;
  if (kind === 'claude') args = ['--resume', session];
  else if (kind === 'agy') args = ['--conversation', session];
  else if (kind === 'dsh') args = ['--profile', 'headless', '--session-id', session];
  else if (kind === 'opencode' || kind === 'kilo') args = ['--session', session];
  else args = ['--session', session];
  return [kind, ...args].join(' ');
}

function clampLimit(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_LIMIT;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(n)));
}

function nowValue(options = {}) {
  if (typeof options.now === 'function') return options.now();
  if (typeof options.now === 'number' && Number.isFinite(options.now)) return options.now;
  return Date.now();
}

function logPathFor(worker, stateDir) {
  const own = clean(worker.logFile, 512);
  if (own) return own;
  const id = clean(worker.id, 64);
  if (!id || !stateDir) return null;
  return path.join(stateDir, 'logs', `${id}.log`);
}

function sessionHandle(worker) {
  const raw = clean(worker.session, 256);
  if (!raw) return null;
  const tool = worker.kind || worker.tool || 'opencode';
  return sessions.validSession(tool, raw) ? raw : null;
}

// One registry record -> one failsafe row. Unknown and stale session ids fall
// back to `fresh` rather than producing a command the agent would refuse.
function buildRow(worker, options = {}) {
  const id = clean(worker.id, 64);
  if (!id) return null;
  const tool = clean(worker.kind || worker.tool, 32) || null;
  const owner = clean(worker.owner, 64);
  const session = sessionHandle(worker);
  const updatedAt = clean(worker.updatedAt, 40)
    || clean(worker.lastHeartbeat, 40)
    || clean(worker.startedAt, 40);
  return {
    id,
    name: owner || id,
    owner,
    tool,
    host: clean(worker.host, 64),
    state: clean(worker.state, 32),
    taskLabel: clean(worker.task, 512),
    session: session || 'fresh',
    threadLink: normalizeTool(tool) === 't3' ? clean(worker.threadLink, 512) : null,
    logPath: logPathFor(worker, options.dir),
    resumable: Boolean(session),
    resumeCommand: session ? resumeCommand(tool, session) : null,
    updatedAt,
  };
}

function isWithinWindow(worker, now) {
  const stamp = Date.parse(worker.updatedAt || worker.lastHeartbeat || '');
  return Number.isFinite(stamp) && stamp >= now - WINDOW_MS;
}

// Resumable rows first, then newest. A fresh row stays visible so the operator
// can still find its log and task, but it sinks below every row a command can
// actually rescue.
function compare(a, b) {
  if (a.resumable !== b.resumable) return a.resumable ? -1 : 1;
  const ta = Date.parse(a.updatedAt || '') || 0;
  const tb = Date.parse(b.updatedAt || '') || 0;
  if (ta !== tb) return tb - ta;
  return a.id.localeCompare(b.id);
}

// The failsafe list. options.dir / options.file point at an isolated state dir
// for tests; options.now makes the 24 hour window deterministic.
function listActiveSessions(options = {}) {
  const now = nowValue(options);
  const limit = clampLimit(options.limit);
  const records = registry.listWorkers(options);
  const rows = [];
  for (const worker of records) {
    if (!worker || !ACTIVE_STATES.has(worker.state)) continue;
    if (!isWithinWindow(worker, now)) continue;
    const row = buildRow(worker, options);
    if (row) rows.push(row);
  }
  rows.sort(compare);
  return {
    sessions: rows.slice(0, limit),
    total: rows.length,
    limit,
    windowHours: WINDOW_MS / (60 * 60 * 1000),
    generatedAt: new Date(now).toISOString(),
  };
}

module.exports = {
  WINDOW_MS,
  ACTIVE_STATES,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  clean,
  normalizeTool,
  resumeCommand,
  clampLimit,
  buildRow,
  listActiveSessions,
};

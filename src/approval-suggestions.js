'use strict';
// Allowlist suggestions from the decision history.
//
// Even with the routine policy in place, an operator still writes most rules by
// hand. This module reads ~/.roostr/decisions.jsonl and surfaces commands that
// are already effectively policy: approved at least three times, never denied in
// the last 30 days, and far more approved than denied. It only ever suggests;
// accepting a suggestion is an explicit operator action that writes an exact
// rule through src/approve-policy.js.
//
// Source filter: `event: "decision"`, `riskClass: "routine"`, `host: "ovh"`, and
// a cwd inside a git worktree. A command already covered by an enabled rule is
// not suggested again, and a denylisted command is only suggested when every
// decision on it approved it (accepting then opts in with allowDenylisted).
//
// Ignored matches live in ~/.roostr/approval-suggestions-ignored.json as a JSON
// array and stay hidden until they are cleared or accepted.
//
// Zero external dependencies (Node >= 22). A missing or corrupt log or ignore
// file is an empty list, never a throw.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const approvals = require('./approvals');
const approvePolicy = require('./approve-policy');
const stateDir = require('./state-dir');

const IGNORED_FILE = 'approval-suggestions-ignored.json';
const DIR_ENV_NAMES = ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'];
const FILE_ENV_NAMES = ['ROOSTR_APPROVAL_SUGGESTIONS_IGNORED', 'CREW_BOARD_APPROVAL_SUGGESTIONS_IGNORED'];

const MIN_APPROVALS = 3;
const RECENT_DENIAL_MS = 30 * 24 * 60 * 60 * 1000;
const RATIO = 3;
const DENIAL_STATUSES = new Set(['denied', 'denied-timeout']);

// --- paths -----------------------------------------------------------------

function resolveIgnoredFile(options = {}) {
  if (options.ignoredFile) return options.ignoredFile;
  if (options.dir) return path.join(options.dir, IGNORED_FILE);
  const env = options.env;
  if (env) {
    for (const name of FILE_ENV_NAMES) {
      if (env[name]) return env[name];
    }
    for (const name of DIR_ENV_NAMES) {
      if (env[name]) return path.join(env[name], IGNORED_FILE);
    }
  }
  return stateDir.resolvePath(IGNORED_FILE, FILE_ENV_NAMES, { dirEnvNames: DIR_ENV_NAMES });
}

// Decisions stay on approvals' own resolver so both modules agree on the file.
function resolveDecisionsFile(options = {}) {
  return approvals.decisionsFile(options);
}

// --- ignore list -----------------------------------------------------------

// Missing, unreadable or corrupt ignore file is an empty list.
function loadIgnored(options = {}) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(resolveIgnoredFile(options), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data
    .filter((value) => typeof value === 'string')
    .map((value) => approvePolicy.normalizeCommand(value))
    .filter(Boolean);
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* non-POSIX fs */ }
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

function saveIgnored(list, options = {}) {
  const unique = [...new Set((Array.isArray(list) ? list : [])
    .map((value) => approvePolicy.normalizeCommand(value))
    .filter(Boolean))].sort();
  writeAtomic(resolveIgnoredFile(options), JSON.stringify(unique, null, 2) + '\n');
  return unique;
}

function ignoreMatch(match, options = {}) {
  const normalized = approvePolicy.normalizeCommand(match);
  if (!normalized) {
    const err = new Error('a match is required');
    err.statusCode = 400;
    throw err;
  }
  const list = loadIgnored(options);
  if (!list.includes(normalized)) list.push(normalized);
  saveIgnored(list, options);
  return normalized;
}

// Remove a match from the ignore list (used when it is accepted, so a later
// removal of the rule can surface it again).
function clearIgnored(match, options = {}) {
  const normalized = approvePolicy.normalizeCommand(match);
  if (!normalized) return null;
  const list = loadIgnored(options);
  if (!list.includes(normalized)) return normalized;
  saveIgnored(list.filter((value) => value !== normalized), options);
  return normalized;
}

// --- log reading -----------------------------------------------------------

// Every decision record the log holds; a torn line is skipped.
function readDecisions(options = {}) {
  let text;
  try {
    text = fs.readFileSync(resolveDecisionsFile(options), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
    } catch {
      // Skip a torn line.
    }
  }
  return out;
}

function isCandidate(entry) {
  if (!entry || entry.event !== 'decision') return false;
  if (entry.riskClass !== 'routine') return false;
  if (String(entry.host || '').toLowerCase() !== 'ovh') return false;
  return approvePolicy.isInsideWorktree(entry.cwd);
}

function decidedAtMs(entry) {
  const ms = Date.parse(entry && (entry.decidedAt || entry.requestedAt) || '');
  return Number.isFinite(ms) ? ms : 0;
}

// Confidence rises with the approval count and is capped at 1.
function confidenceFor(count) {
  return Math.round(Math.min(1, count / 10) * 100) / 100;
}

// --- suggestion engine -----------------------------------------------------

// Build the current suggestion list. Options: dir/file/env for the decision log
// and the ignore list, plus `now` for deterministic tests.
function list(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const ignored = new Set(loadIgnored(options));
  const covered = approvePolicy.loadPolicy(options).rules.filter((rule) => rule.enabled !== false);

  const groups = new Map();
  for (const entry of readDecisions(options)) {
    if (!isCandidate(entry)) continue;
    const match = approvePolicy.normalizeCommand(entry.command);
    if (!match) continue;
    let group = groups.get(match);
    if (!group) {
      group = { match, approvals: 0, denials: 0, lastDeniedAt: 0, lastDecidedAt: 0 };
      groups.set(match, group);
    }
    const at = decidedAtMs(entry);
    if (at > group.lastDecidedAt) group.lastDecidedAt = at;
    if (entry.status === 'approved') group.approvals += 1;
    else if (DENIAL_STATUSES.has(entry.status)) {
      group.denials += 1;
      if (at > group.lastDeniedAt) group.lastDeniedAt = at;
    }
  }

  const out = [];
  for (const group of groups.values()) {
    if (group.approvals < MIN_APPROVALS) continue;
    if (group.denials > 0 && now - group.lastDeniedAt < RECENT_DENIAL_MS) continue;
    if (group.approvals < group.denials * RATIO) continue;
    if (ignored.has(group.match)) continue;
    if (covered.some((rule) => approvePolicy.matchesRule(rule, group.match))) continue;
    const onDenylist = approvePolicy.denylisted(group.match).length > 0;
    if (onDenylist && group.denials > 0) continue;
    out.push({
      match: group.match,
      approvals: group.approvals,
      denials: group.denials,
      lastDecidedAt: group.lastDecidedAt ? new Date(group.lastDecidedAt).toISOString() : null,
      confidence: confidenceFor(group.approvals),
      denylisted: onDenylist,
    });
  }

  out.sort((a, b) => b.approvals - a.approvals
    || String(b.lastDecidedAt).localeCompare(String(a.lastDecidedAt))
    || a.match.localeCompare(b.match));
  return out;
}

// Accept a suggestion: write an exact rule, opting in when it is denylisted.
// Returns the rule, or null when the match is not currently suggested.
function accept(match, options = {}) {
  const normalized = approvePolicy.normalizeCommand(match);
  if (!normalized) {
    const err = new Error('a match is required');
    err.statusCode = 400;
    throw err;
  }
  const suggested = list(options).find((item) => item.match === normalized);
  const onDenylist = suggested
    ? suggested.denylisted
    : approvePolicy.denylisted(normalized).length > 0;
  const rule = approvePolicy.addRule(normalized, {
    prefix: false,
    allowDenylisted: onDenylist,
    createdBy: options.actor || 'operator',
  }, options);
  clearIgnored(normalized, options);
  return rule;
}

module.exports = {
  IGNORED_FILE,
  MIN_APPROVALS,
  RECENT_DENIAL_MS,
  RATIO,
  resolveIgnoredFile,
  resolveDecisionsFile,
  loadIgnored,
  saveIgnored,
  ignoreMatch,
  clearIgnored,
  readDecisions,
  confidenceFor,
  list,
  accept,
};

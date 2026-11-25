'use strict';
// Deterministic routine auto-approval policy.
//
// A tiny allowlist that clears routine OVH commands inside a git worktree so the
// operator is not the bottleneck for `npm test` and `git status`. Everything
// else stays manual: a match still needs a routine approval on host=ovh whose
// cwd sits inside a worktree, and the hard denylist keeps `git push`,
// `git reset --hard`, `rm -rf` and `systemctl` restarts behind a human unless a
// rule explicitly opts in with allowDenylisted.
//
// The file is ~/.roostr/approve-policy.json, 0600, { version: 1, rules: [...] }.
// Reads and writes go through src/state.js so every write is atomic and a
// corrupt file degrades to an empty policy instead of a crash.
//
// Zero external dependencies (Node >= 22).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const state = require('./state');
const stateDir = require('./state-dir');

const POLICY_VERSION = 1;
const POLICY_FILE = 'approve-policy.json';
const DIR_ENV_NAMES = ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'];
const FILE_ENV_NAMES = ['ROOSTR_APPROVE_POLICY', 'CREW_BOARD_APPROVE_POLICY'];

const USAGE = [
  'usage: roostr approval policy list [--json]',
  '       roostr approval policy add <match> [--prefix] [--allow-denylisted]',
  '       roostr approval policy remove <id>',
  '       roostr approval policy enable <id>',
  '       roostr approval policy disable <id>',
].join('\n');

// Substrings that stay manual even when a rule would match. `systemctl restart`
// is a regex so `systemctl --user restart nginx` is caught too.
const DENYLIST = [
  { id: 'git-push', label: 'git push', test: (cmd) => cmd.includes('git push') },
  { id: 'git-reset-hard', label: 'git reset --hard', test: (cmd) => cmd.includes('git reset --hard') },
  { id: 'rm-rf', label: 'rm -rf', test: (cmd) => cmd.includes('rm -rf') },
  { id: 'systemctl-restart', label: 'systemctl restart', test: (cmd) => /\bsystemctl\b.*\brestart\b/.test(cmd) },
];

// --- paths -----------------------------------------------------------------

// Mirror approvals.resolveFile: explicit options win so tests stay isolated.
function resolvePolicyFile(options = {}) {
  if (options.file) return options.file;
  if (options.dir) return path.join(options.dir, POLICY_FILE);
  const env = options.env;
  if (env) {
    for (const name of FILE_ENV_NAMES) {
      if (env[name]) return env[name];
    }
    for (const name of DIR_ENV_NAMES) {
      if (env[name]) return path.join(env[name], POLICY_FILE);
    }
  }
  return stateDir.resolvePath(POLICY_FILE, FILE_ENV_NAMES, { dirEnvNames: DIR_ENV_NAMES });
}

// --- storage ---------------------------------------------------------------

function emptyPolicy() {
  return { version: POLICY_VERSION, rules: [] };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function emptyStats() {
  return { approved: 0, denied: 0, lastUsedAt: null };
}

function normalizeStats(raw) {
  const stats = isPlainObject(raw) ? raw : {};
  return {
    approved: Number(stats.approved) || 0,
    denied: Number(stats.denied) || 0,
    lastUsedAt: stats.lastUsedAt ? String(stats.lastUsedAt) : null,
  };
}

function normalizeRule(raw) {
  if (!isPlainObject(raw)) return null;
  const match = normalizeCommand(raw.match);
  if (!match || !raw.id) return null;
  return {
    id: String(raw.id),
    match,
    kind: raw.kind === 'prefix' ? 'prefix' : 'exact',
    riskClass: 'routine',
    hostScope: 'ovh',
    cwdScope: 'worktree',
    enabled: raw.enabled !== false,
    allowDenylisted: raw.allowDenylisted === true,
    createdAt: raw.createdAt ? String(raw.createdAt) : null,
    createdBy: raw.createdBy ? String(raw.createdBy) : null,
    stats: normalizeStats(raw.stats),
  };
}

// A missing, unreadable or corrupt file is an empty policy, never a throw.
function loadPolicy(options = {}) {
  let data;
  try {
    data = state.readJson(resolvePolicyFile(options));
  } catch {
    return emptyPolicy();
  }
  if (!isPlainObject(data) || !Array.isArray(data.rules)) return emptyPolicy();
  return {
    version: POLICY_VERSION,
    rules: data.rules.map(normalizeRule).filter(Boolean),
  };
}

function savePolicy(policy, options = {}) {
  const rules = (policy && Array.isArray(policy.rules) ? policy.rules : [])
    .map(normalizeRule)
    .filter(Boolean);
  state.writeJson(resolvePolicyFile(options), { version: POLICY_VERSION, rules });
  return { version: POLICY_VERSION, rules };
}

// Best-effort stat bump; a failure never affects the approval.
function bumpStat(ruleId, field = 'approved', options = {}) {
  const now = new Date().toISOString();
  try {
    state.updateJson(resolvePolicyFile(options), emptyPolicy(), (prev) => {
      const doc = isPlainObject(prev) ? prev : emptyPolicy();
      const rules = Array.isArray(doc.rules) ? doc.rules : [];
      const rule = rules.find((r) => r && r.id === ruleId);
      if (rule) {
        const stats = normalizeStats(rule.stats);
        stats[field === 'denied' ? 'denied' : 'approved'] += 1;
        stats.lastUsedAt = now;
        rule.stats = stats;
      }
      return { version: POLICY_VERSION, rules };
    });
  } catch {
    // Stats are an audit nicety, not a gate.
  }
}

// --- matching --------------------------------------------------------------

// One whitespace-collapsed string for an argv array or raw command string.
function normalizeCommand(command) {
  let parts;
  if (Array.isArray(command)) parts = command.map(String);
  else if (command === undefined || command === null || command === '') parts = [];
  else parts = [String(command)];
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function tokens(text) {
  return text ? text.split(' ') : [];
}

function matchesRule(rule, command) {
  if (!rule || rule.enabled === false) return false;
  const target = normalizeCommand(command);
  if (!target) return false;
  const wanted = tokens(normalizeCommand(rule.match));
  if (wanted.length === 0) return false;
  if (rule.kind === 'exact') return target === wanted.join(' ');
  const actual = tokens(target);
  if (wanted.length > actual.length) return false;
  for (let i = 0; i < wanted.length; i++) {
    if (wanted[i] !== actual[i]) return false;
  }
  return true;
}

// Labels of every denylist entry the command hits.
function denylisted(command) {
  const target = normalizeCommand(command);
  return DENYLIST.filter((entry) => entry.test(target)).map((entry) => entry.label);
}

// Walk up from cwd looking for a `.git` file (linked worktree) or directory.
function isInsideWorktree(cwd) {
  if (!cwd) return false;
  let dir;
  try {
    dir = path.resolve(String(cwd));
  } catch {
    return false;
  }
  for (;;) {
    try {
      const st = fs.statSync(path.join(dir, '.git'));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // Keep walking to the root.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// Decide whether the policy clears this approval. Returns the winning rule on a
// match, else a reason for tests and the report.
function evaluate(approval, options = {}) {
  if (!isPlainObject(approval)) return { matched: false, reason: 'no-approval' };
  if (approval.riskClass !== 'routine') return { matched: false, reason: 'big-decision' };
  if (String(approval.host || '').toLowerCase() !== 'ovh') return { matched: false, reason: 'host' };
  if (!isInsideWorktree(approval.cwd)) return { matched: false, reason: 'cwd-not-worktree' };
  const command = normalizeCommand(approval.command);
  if (!command) return { matched: false, reason: 'no-command' };

  const policy = loadPolicy(options);
  let denied = null;
  for (const rule of policy.rules) {
    if (!matchesRule(rule, command)) continue;
    const hits = denylisted(command);
    if (hits.length > 0 && !rule.allowDenylisted) {
      // A later rule may still opt in, so remember the refusal and keep going.
      denied = { matched: false, reason: 'denylisted', denylisted: hits, rule };
      continue;
    }
    return { matched: true, rule, command };
  }
  if (denied) return denied;
  return { matched: false, reason: 'no-rule' };
}

// --- mutation -------------------------------------------------------------

function newId(now = Date.now()) {
  return `pol_${now}_${crypto.randomBytes(3).toString('hex')}`;
}

function addRule(match, { prefix = false, allowDenylisted = false, createdBy = 'operator', now } = {}, options = {}) {
  const normalized = normalizeCommand(match);
  if (!normalized) {
    const err = new Error('a match is required');
    err.statusCode = 400;
    throw err;
  }
  if (!allowDenylisted && denylisted(normalized).length > 0) {
    const err = new Error(`"${normalized}" is on the denylist; pass --allow-denylisted to override`);
    err.statusCode = 400;
    throw err;
  }
  const at = Number.isFinite(now) ? now : Date.now();
  const policy = loadPolicy(options);
  const existing = policy.rules.find((r) => r.match === normalized && r.kind === (prefix ? 'prefix' : 'exact'));
  if (existing) return existing;
  const rule = normalizeRule({
    id: newId(at),
    match: normalized,
    kind: prefix ? 'prefix' : 'exact',
    allowDenylisted,
    enabled: true,
    createdAt: new Date(at).toISOString(),
    createdBy,
    stats: emptyStats(),
  });
  policy.rules.push(rule);
  savePolicy(policy, options);
  return rule;
}

function findRule(id, options = {}) {
  return loadPolicy(options).rules.find((r) => r.id === id) || null;
}

function removeRule(id, options = {}) {
  const policy = loadPolicy(options);
  const index = policy.rules.findIndex((r) => r.id === id);
  if (index < 0) {
    const err = new Error(`unknown rule ${id}`);
    err.statusCode = 404;
    throw err;
  }
  const [removed] = policy.rules.splice(index, 1);
  savePolicy(policy, options);
  return removed;
}

function setEnabled(id, enabled, options = {}) {
  const policy = loadPolicy(options);
  const rule = policy.rules.find((r) => r.id === id);
  if (!rule) {
    const err = new Error(`unknown rule ${id}`);
    err.statusCode = 404;
    throw err;
  }
  rule.enabled = Boolean(enabled);
  savePolicy(policy, options);
  return rule;
}

// --- CLI -------------------------------------------------------------------

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { flags.json = true; continue; }
    if (a === '--prefix') { flags.prefix = true; continue; }
    if (a === '--allow-denylisted') { flags.allowDenylisted = true; continue; }
    if (a === '-h' || a === '--help') { flags.help = true; continue; }
    if (a.startsWith('--')) return { error: `${a} needs a value` };
    flags._.push(a);
  }
  return flags;
}

function printRule(rule) {
  return [
    rule.id,
    rule.kind,
    rule.enabled ? 'enabled' : 'disabled',
    rule.allowDenylisted ? 'allow-denylisted' : '-',
    `approved=${rule.stats.approved}`,
    `denied=${rule.stats.denied}`,
    `match=${rule.match}`,
  ].join(' ');
}

async function main(argv = [], deps = {}) {
  const out = deps.stdout || process.stdout;
  const err = deps.stderr || process.stderr;
  const args = Array.isArray(argv) ? argv : [];
  const sub = args[0] && !args[0].startsWith('-') ? args[0] : 'list';
  const flags = parseFlags(args.slice(1));
  const options = deps.dir ? { dir: deps.dir } : deps.env ? { env: deps.env } : {};
  const file = resolvePolicyFile(options);

  if (flags.error) { err.write(`roostr approval policy: ${flags.error}\n${USAGE}\n`); return 2; }
  if (flags.help) { out.write(`${USAGE}\n`); return 0; }

  try {
    if (sub === 'list') {
      const policy = loadPolicy(options);
      if (flags.json) {
        out.write(`${JSON.stringify({ path: file, version: policy.version, rules: policy.rules }, null, 2)}\n`);
        return 0;
      }
      out.write(`${file}\n`);
      if (policy.rules.length === 0) out.write('no policy rules\n');
      else out.write(policy.rules.map(printRule).join('\n') + '\n');
      return 0;
    }
    if (sub === 'add') {
      const match = flags._[0];
      if (!match) { err.write(`roostr approval policy add: <match> is required\n${USAGE}\n`); return 2; }
      const rule = addRule(match, {
        prefix: flags.prefix,
        allowDenylisted: flags.allowDenylisted,
        createdBy: deps.actor || 'operator',
      }, options);
      if (flags.json) out.write(`${JSON.stringify(rule, null, 2)}\n`);
      else out.write(`${rule.id}\n`);
      return 0;
    }
    if (sub === 'remove') {
      const id = flags._[0];
      if (!id) { err.write(`roostr approval policy remove: <id> is required\n${USAGE}\n`); return 2; }
      const rule = removeRule(id, options);
      out.write(`removed ${rule.id}\n`);
      return 0;
    }
    if (sub === 'enable' || sub === 'disable') {
      const id = flags._[0];
      if (!id) { err.write(`roostr approval policy ${sub}: <id> is required\n${USAGE}\n`); return 2; }
      const rule = setEnabled(id, sub === 'enable', options);
      out.write(`${rule.id} ${rule.enabled ? 'enabled' : 'disabled'}\n`);
      return 0;
    }
    err.write(`roostr approval policy: unknown subcommand ${sub}\n${USAGE}\n`);
    return 2;
  } catch (e) {
    err.write(`roostr approval policy: ${e.message}\n`);
    return e.statusCode === 400 ? 2 : 1;
  }
}

module.exports = {
  POLICY_VERSION,
  POLICY_FILE,
  DENYLIST,
  USAGE,
  resolvePolicyFile,
  emptyPolicy,
  loadPolicy,
  savePolicy,
  bumpStat,
  normalizeCommand,
  matchesRule,
  denylisted,
  isInsideWorktree,
  evaluate,
  addRule,
  findRule,
  removeRule,
  setEnabled,
  main,
};

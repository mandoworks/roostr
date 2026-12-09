'use strict';
// Deterministic routine auto-approval policy.
//
// A tiny allowlist that clears routine OVH commands inside a git worktree so the
// operator is not the bottleneck for `npm test` and `git status`. Everything
// else stays manual: a match still needs a routine approval on host=ovh whose
// cwd sits inside a worktree, and the hard denylist keeps `git push`,
// `git reset --hard`, `rm`, shell invocations and `systemctl` restarts behind a
// human unless a rule explicitly opts in with allowDenylisted.
//
// The policy decides the command that actually runs. A request may carry an
// `argv` array (the resolved tokens); that is the proof and is matched token by
// token. Without `argv` the parsed command string is still matched, but the
// decision is recorded as text, never as proof of the argv. A risky verb is
// denied either way, so a string whose argv cannot be established stays pending.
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

// Shell metacharacters. Any of them composes or redirects several programs, so
// the string is no longer a single argv and cannot be auto-approved as one.
const SHELL_OPERATORS = new Set(['|', '||', '&&', '&', ';', '<', '>', '>>', '<<', '(', ')', '`', '$(']);

// Interpreters that run a hidden command behind `-c`, a pipe, or a script path.
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'csh', 'tcsh', 'fish', 'busybox']);

// Git global options. The value form consumes the next token so the real
// subcommand is found past `git -C <dir> push` and `git --no-pager push`.
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '--attr-source']);
const GIT_BOOL_OPTS = new Set([
  '--no-pager', '--paginate', '-p', '-P', '--bare', '--no-optional-locks', '--no-replace-objects',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
  '--no-lazy-fetch', '--no-advice', '--version', '-v', '--help', '-h', '--html-path', '--man-path', '--info-path',
]);
const GIT_ATTACHED_RE = /^(-[Cc].|--(git-dir|work-tree|namespace|exec-path|config-env|super-prefix|attr-source|list-cmds)=)/;

// Shell long options known to take no value and run no file named on the line.
const SHELL_BOOL_OPTS = new Set([
  '--noprofile', '--norc', '--posix', '--login', '--restricted', '--verbose', '--noediting', '--version', '--help',
]);

const OPERATOR_RE = /\|\||&&|>>|<<|\$\(|[|&;<>()`]/g;

// Split an argv array or a raw command string into tokens. Shell
// metacharacters become their own tokens and one layer of quotes is stripped,
// so `curl|sh`, `ls&&rm`, `bash -c "rm -rf /"` and `/usr/bin/rm` all expose
// their verb. A raw string is inherently ambiguous, so this is deliberately
// conservative: anything that looks risky is treated as risky.
function splitWords(command) {
  let text;
  // Argv elements that are empty or hold spaces are quoted, so they keep their
  // slot and the split stays visible to isUnclear().
  if (Array.isArray(command)) text = command.map(String).map((part) => (/^$|\s/.test(part) ? `"${part}"` : part)).join(' ');
  else if (command === undefined || command === null) text = '';
  else text = String(command);
  return text
    .replace(OPERATOR_RE, (op) => ` ${op} `)
    .split(/\s+/)
    .filter(Boolean);
}

// An empty word stays as `""` so it still fills an option's value slot.
function tokenizeCommand(command) {
  return splitWords(command).map((word) => word.replace(/^['"]+|['"]+$/g, '') || '""');
}

// True when a word may not be what the program receives: half of a quoted or
// escaped value, or something a shell would expand.
function isUnclear(word) {
  return word.split('"').length % 2 === 0
    || word.split("'").length % 2 === 0
    || /[\\$`]/.test(word);
}

// The program name of a token, so `/usr/bin/rm` and `./rm` are seen as `rm`.
function baseName(token) {
  const value = String(token);
  const slash = value.lastIndexOf('/');
  return slash >= 0 ? value.slice(slash + 1) : value;
}

// Every git subcommand in the token stream, skipping global options and their
// values so `git -C. push` and `git --no-pager push` both yield `push`.
// `unsure` is set when the subcommand cannot be established.
function scanGit(tokens, words) {
  const subs = [];
  let unsure = false;
  for (let i = 0; i < tokens.length; i++) {
    if (baseName(tokens[i]) !== 'git') continue;
    let j = i + 1;
    while (j < tokens.length && tokens[j].startsWith('-')) {
      const token = tokens[j];
      const separate = GIT_VALUE_OPTS.has(token);
      if (!separate && !GIT_BOOL_OPTS.has(token) && !GIT_ATTACHED_RE.test(token)) unsure = true;
      const end = j + (separate ? 2 : 1);
      if (words.slice(j, end).some(isUnclear)) unsure = true;
      // A command-line alias can turn any word into `push`.
      const value = separate ? tokens[j + 1] || '' : token.replace(/^(-c|--config-env=)/, '');
      if (/^(-c|--config-env)/.test(token) && /^['"]*alias\./i.test(value)) unsure = true;
      j = end;
    }
    const sub = tokens[j];
    if (sub === undefined || SHELL_OPERATORS.has(sub)) continue;
    if (!/^[\w./-]+$/.test(sub)) unsure = true;
    subs.push(baseName(sub));
  }
  return { subs, unsure };
}

// `-rf`, `-fr` and `-r -f` all mean recursive force; anything else is a bare rm.
function rmFlags(tokens) {
  const flags = tokens.filter((token) => /^-[A-Za-z]+$/.test(token));
  const recursive = flags.some((token) => /[rR]/.test(token));
  const force = flags.some((token) => /f/.test(token));
  return { recursive, force, rrf: recursive && force };
}

// What the arguments after a shell make it run. Every option is inspected, and
// one this parser does not know counts as running something.
function shellArgsDanger(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (SHELL_OPERATORS.has(arg)) return null;
    if (SHELL_BOOL_OPTS.has(arg) || arg === '-' || arg === '--') continue;
    if (arg === '--command') return 'shell -c';
    if (!/^[-+][A-Za-z]+$/.test(arg)) return 'shell';
    if (/^-.*c/.test(arg)) return 'shell -c';
    // `-o pipefail` and `-O extglob` consume the next word.
    if (/[oO]$/.test(arg) && /^\w+$/.test(args[i + 1] || '')) i += 1;
  }
  return null;
}

// A shell interpreter is dangerous only when it can run a hidden command:
// with `-c`, with a script argument, or downstream of a pipe.
function shellDanger(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    if (!SHELL_INTERPRETERS.has(baseName(tokens[i]))) continue;
    const prev = tokens[i - 1];
    const danger = shellArgsDanger(tokens.slice(i + 1));
    if (danger === 'shell -c') return danger;
    if (prev === '|' || prev === '||') return 'shell';
    if (danger) return danger;
  }
  return null;
}

// Risky verbs that stay manual even when a rule would match, matched against
// tokens so wrappers (`sudo`, `env`), absolute paths and shell operators do not
// hide them.
const DENYLIST = [
  {
    id: 'git-push',
    label: 'git push',
    test: (tokens, words) => scanGit(tokens, words).subs.includes('push'),
  },
  {
    id: 'git-reset-hard',
    label: 'git reset --hard',
    test: (tokens, words) => scanGit(tokens, words).subs.includes('reset') && tokens.includes('--hard'),
  },
  {
    id: 'git-unparsed',
    label: 'git unparsed',
    test: (tokens, words) => scanGit(tokens, words).unsure,
  },
  {
    id: 'rm',
    label: (tokens) => (rmFlags(tokens).rrf ? 'rm -rf' : 'rm'),
    test: (tokens) => tokens.some((t) => baseName(t) === 'rm'),
  },
  {
    id: 'systemctl-restart',
    label: 'systemctl restart',
    // `systemctl --user restart nginx` is caught by scanning every token.
    test: (tokens) => tokens.some((t) => baseName(t) === 'systemctl') && tokens.includes('restart'),
  },
  {
    id: 'shell',
    label: (tokens) => shellDanger(tokens) || 'shell',
    test: (tokens) => shellDanger(tokens) !== null,
  },
  {
    id: 'shell-operator',
    label: 'shell operator',
    test: (tokens) => tokens.some((t) => SHELL_OPERATORS.has(t)),
  },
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

// Labels of every denylist entry the command hits. The command may be an argv
// array or a normalized string; both are tokenized the same way.
function denylisted(command) {
  const list = tokenizeCommand(command);
  if (list.length === 0) return [];
  const words = splitWords(command);
  const out = [];
  for (const entry of DENYLIST) {
    if (!entry.test(list, words)) continue;
    out.push(typeof entry.label === 'function' ? entry.label(list) : entry.label);
  }
  return out;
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
// match, else a reason for tests and the report. `basis` is `argv` when the
// request carried the tokens that actually run, `text` otherwise: a text match
// is never recorded as proof of the argv.
function evaluate(approval, options = {}) {
  if (!isPlainObject(approval)) return { matched: false, reason: 'no-approval' };
  if (approval.riskClass !== 'routine') return { matched: false, reason: 'big-decision' };
  if (String(approval.host || '').toLowerCase() !== 'ovh') return { matched: false, reason: 'host' };
  if (!isInsideWorktree(approval.cwd)) return { matched: false, reason: 'cwd-not-worktree' };

  const argv = Array.isArray(approval.argv) ? approval.argv.map(String).filter((t) => t !== '') : [];
  const hasArgv = argv.length > 0;
  const basis = hasArgv ? 'argv' : 'text';
  // With argv, the tokens that run are the truth; without it, the command text
  // is all there is. Either way the risky verb is caught, but only argv counts
  // as proof, so an argv that does not match the declared command cannot clear.
  const command = normalizeCommand(hasArgv ? argv : approval.command);
  if (!command) return { matched: false, reason: 'no-command', basis };
  const target = hasArgv ? argv : command;

  const policy = loadPolicy(options);
  let denied = null;
  for (const rule of policy.rules) {
    if (!matchesRule(rule, command)) continue;
    const hits = denylisted(target);
    if (hits.length > 0 && !rule.allowDenylisted) {
      // A later rule may still opt in, so remember the refusal and keep going.
      denied = { matched: false, reason: 'denylisted', denylisted: hits, rule, basis };
      continue;
    }
    return { matched: true, rule, command, basis };
  }
  if (denied) return denied;
  return { matched: false, reason: 'no-rule', basis };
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
  tokenizeCommand,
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

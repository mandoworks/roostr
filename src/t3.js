'use strict';
// T3 Code backend adapter. Roostr owns the registry, approvals and ledger; T3
// is only the harness that runs one thread. Everything here builds argv arrays
// and reads the T3 model manifest. There is no shell anywhere in this file.
//
// A provider must be enabled once in Settings > Providers before a thread can
// start. A disabled provider makes `t3 thread start` exit with
// `Provider instance "<id>" is disabled for project <id>`, and that text lands
// in the worker log; `roostr t3 capabilities` repeats the prerequisite.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const t3remote = require('./t3remote');
const t3mcp = require('./t3mcp');

const PROBE_TIMEOUT_MS = 500;
const MIN_VERSION = '0.1.12';
const CACHE_TTL_MS = 30 * 1000;
const USAGE = 'usage: roostr t3 capabilities [--json]';

let availability = null; // { at, value } or null

function resolveBin(options = {}) {
  return options.binPath || process.env.T3_BIN_PATH || 't3';
}

function manifestPath(options = {}) {
  if (options.manifestPath) return options.manifestPath;
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3');
  return path.join(home, 'userdata', 'model-manifest.json');
}

function versionTuple(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text == null ? '' : text));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareVersions(a, b) {
  const x = versionTuple(a);
  const y = versionTuple(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

function version(options = {}) {
  if (options.t3Version) return Promise.resolve(String(options.t3Version));
  return new Promise((resolve) => {
    execFile(resolveBin(options), ['--version'], { timeout: 1000 }, (error, stdout) => {
      if (error) return resolve(null);
      resolve(String(stdout).trim());
    });
  });
}

// The CLI contract this adapter knows: thread start/send/show --json, --title,
// exit code 2 and the manifest shape. An older t3 gets a clear upgrade note.
async function supported(options = {}) {
  const found = await version(options);
  if (!found) return { ok: true, version: null, min: MIN_VERSION };
  return { ok: compareVersions(found, MIN_VERSION) >= 0, version: found, min: MIN_VERSION };
}

function resetAvailabilityCache() {
  availability = null;
}

// Run the short probe. A timed out probe still proves the binary exists, so a
// killed child counts as available; only a spawn failure means "not installed".
function probe(binPath) {
  return new Promise((resolve) => {
    execFile(binPath, ['status'], { timeout: PROBE_TIMEOUT_MS }, (error) => {
      resolve(!error || Boolean(error.killed));
    });
  });
}

async function isAvailable(options = {}) {
  const now = Date.now();
  const ttl = Number(options.cacheTtlMs) >= 0 ? Number(options.cacheTtlMs) : CACHE_TTL_MS;
  if (!options.force && availability && now - availability.at < ttl) return availability.value;
  let value = false;
  try {
    value = options.probe ? Boolean(await options.probe()) : await probe(resolveBin(options));
  } catch {
    value = false;
  }
  // Both answers are cached, so a missing T3 costs one short probe rather than
  // one per call.
  availability = { at: now, value };
  return value;
}

function readManifest(options = {}) {
  try {
    const doc = JSON.parse(fs.readFileSync(manifestPath(options), 'utf8'));
    if (!doc || typeof doc !== 'object') return null;
    return doc.manifest && typeof doc.manifest === 'object' ? doc.manifest : doc;
  } catch {
    return null;
  }
}

function optionsFor(provider, model) {
  const profile = model && model.profile;
  if (!profile) return [];
  const profiles = provider.profiles;
  if (!profiles || typeof profiles !== 'object') return [];
  const entry = profiles[profile];
  if (!entry || typeof entry !== 'object') return [];
  const descriptors = (entry.capabilities && entry.capabilities.optionDescriptors)
    || (model.capabilities && model.capabilities.optionDescriptors)
    || [];
  const out = [];
  for (const descriptor of Array.isArray(descriptors) ? descriptors : []) {
    if (!descriptor || typeof descriptor !== 'object' || !descriptor.id) continue;
    const values = [];
    for (const value of Array.isArray(descriptor.options) ? descriptor.options : []) {
      if (value && value.id != null) values.push(String(value.id));
    }
    if (!values.length && descriptor.type === 'boolean') values.push('true', 'false');
    out.push({ id: String(descriptor.id), values });
  }
  return out;
}

// The provider/model/option catalog a picker can render. Never throws: a
// missing or partial manifest is simply an empty driver list.
// OpenCode is a T3 driver but is absent from the manifest until its card is
// opened, so its models come from the local opencode config instead. The model
// ids carry their provider prefix, and Roostr's own opencode config already
// holds the Experiential key, so no separate credential is needed for t3.
function opencodeModels(options = {}) {
  const bin = options.opencodeBinPath || 'opencode';
  let out;
  try {
    out = require('child_process').execFileSync(bin, ['models'], { timeout: 1500, encoding: 'utf8' });
  } catch {
    return [];
  }
  const seen = new Set();
  const models = [];
  for (const line of String(out).split('\n')) {
    const id = line.trim();
    if (!id || !id.includes('/') || seen.has(id)) continue;
    seen.add(id);
    models.push({ slug: id, name: id, options: [] });
    if (models.length >= 250) break;
  }
  return models;
}

function capabilities(options = {}) {
  const manifest = readManifest(options);
  const providers = manifest && manifest.providers;
  const drivers = [];
  const opencode = opencodeModels(options);
  if (opencode.length) drivers.push({ driver: 'opencode', models: opencode });
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return { drivers };
  for (const driver of Object.keys(providers)) {
    const provider = providers[driver];
    if (!provider || typeof provider !== 'object') continue;
    const models = [];
    for (const model of Array.isArray(provider.models) ? provider.models : []) {
      if (!model || typeof model !== 'object' || !model.slug) continue;
      models.push({
        slug: String(model.slug),
        name: String(model.name || model.slug),
        options: optionsFor(provider, model),
      });
    }
    drivers.push({ driver, models });
  }
  return { drivers };
}

// A linked worktree has a `.git` file, a normal checkout a `.git` directory.
// Passing --worktree from inside one would nest a second worktree.
function isGitWorktree(cwd, deps = {}) {
  const existsSync = deps.existsSync || fs.existsSync;
  const statSync = deps.statSync || fs.statSync;
  let dir;
  try {
    dir = path.resolve(cwd || process.cwd());
  } catch {
    return false;
  }
  for (let i = 0; i < 64; i++) {
    const dot = path.join(dir, '.git');
    if (existsSync(dot)) {
      try {
        return statSync(dot).isFile();
      } catch {
        return false;
      }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return false;
}

function optionList(option) {
  if (option == null) return [];
  if (Array.isArray(option)) return option.map((v) => String(v)).filter(Boolean);
  if (typeof option === 'object') {
    return Object.keys(option)
      .filter((k) => option[k] != null)
      .map((k) => `${k}=${option[k]}`);
  }
  return [String(option)].filter(Boolean);
}

// argv only. `--wait --json` is always asked for by the runner so the last
// JSON object can be parsed into the ledger fields.
function buildStartArgs(opts = {}) {
  const cwd = opts.cwd || '.';
  const args = ['thread', 'start', String(cwd), String(opts.task == null ? '' : opts.task)];
  if (opts.title) args.push('--title', String(opts.title));
  if (!isGitWorktree(cwd)) {
    if (opts.worktree) args.push('--worktree', String(opts.worktree));
    if (opts.branch) args.push('--branch', String(opts.branch));
  }
  if (opts.provider) args.push('--provider', String(opts.provider));
  if (opts.model) args.push('--model', String(opts.model));
  for (const value of optionList(opts.option)) args.push('--option', value);
  args.push('--wait');
  if (opts.json) args.push('--json');
  return args;
}

// Resume an existing thread. `send` never interrupts: a busy thread takes the
// message as its next turn, which is exactly what an approval decision is.
function buildSendArgs(threadId, task, opts = {}) {
  const args = ['thread', 'send', String(threadId), String(task == null ? '' : task)];
  for (const value of optionList(opts.option)) args.push('--option', value);
  args.push('--wait');
  if (opts.json) args.push('--json');
  return args;
}

function runJson(bin, args, timeoutMs, execFn = execFile) {
  return new Promise((resolve) => {
    execFn(bin, args, { timeout: timeoutMs }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    });
  });
}

// A remote thread has no local t3 state: the call itself goes through ssh and
// the project path is mapped onto the Mac checkout first.
function invocation(base, opts = {}) {
  if (!opts.remote) return { bin: resolveBin(opts), args: base };
  return t3remote.sshInvocation(base, opts.remote);
}

function projectPath(opts = {}) {
  const cwd = String(opts.cwd || '.');
  return opts.remote ? t3remote.mapCwd(cwd, opts.remote) : cwd;
}

// MCP is only used when a remote settings object says so and the token file is
// there. A lookup or status failure falls back to ssh once and tells the caller
// through opts.onFallback, so a row can record it.
function transportChoice(opts = {}) {
  if (!opts.remote) return { transport: 'ssh', reason: 'local' };
  return t3remote.transportFor(opts.remote);
}

function mcpConn(opts = {}) {
  const conn = t3remote.mcpOptions(opts.remote || {}, opts);
  conn.fetch = opts.fetch || opts.mcpFetch;
  if (opts.timeoutMs) conn.timeoutMs = opts.timeoutMs;
  return conn;
}

function noteFallback(opts, choice, error) {
  if (typeof opts.onFallback !== 'function') return;
  try {
    opts.onFallback({ reason: choice.reason, error: error && error.message ? error.message : String(error), transport: 'ssh' });
  } catch {
    // The note is advisory.
  }
}

// Find the thread whose title is the Roostr worker id. Titles are unique enough
// because the id is, and this avoids parsing a JSON that a `--wait` run only
// prints at the end.
async function findThreadByTitle(title, opts = {}) {
  if (!title) return null;
  const choice = transportChoice(opts);
  if (choice.transport === 'mcp') {
    try {
      const rows = await t3mcp.list(mcpConn(opts));
      const row = rows.find((r) => r && r.title === title);
      return row ? { id: row.id, link: row.link || null } : null;
    } catch (e) {
      noteFallback(opts, choice, e);
    }
  }
  const { bin, args } = invocation(
    ['thread', 'list', '--project', projectPath(opts), '--json'],
    opts,
  );
  const doc = await runJson(bin, args, opts.timeoutMs || 2000, opts.execFile);
  const rows = doc && Array.isArray(doc.threads) ? doc.threads : Array.isArray(doc) ? doc : [];
  for (const row of rows) {
    if (row && row.title === title) return { id: row.threadId || row.id || null, link: row.link || null };
  }
  return null;
}

// Current state of one thread, for refresh and reconciliation.
async function threadStatus(threadId, opts = {}) {
  if (!threadId) return null;
  const choice = transportChoice(opts);
  if (choice.transport === 'mcp') {
    try {
      return await t3mcp.status(String(threadId), mcpConn(opts));
    } catch (e) {
      noteFallback(opts, choice, e);
    }
  }
  const { bin, args } = invocation(['thread', 'show', String(threadId), '--json'], opts);
  const doc = await runJson(bin, args, opts.timeoutMs || 3000, opts.execFile);
  const thread = doc && doc.thread ? doc.thread : null;
  if (!thread) return null;
  return {
    id: thread.threadId || threadId,
    status: thread.status || null,
    link: thread.link || null,
    blocked: Boolean(thread.blockedOnThreadWait) || Number(thread.pendingRequestCount) > 0,
  };
}

// The last complete JSON object in the output, supporting strings and escapes.
function lastJsonObject(text) {
  const s = String(text == null ? '' : text);
  for (let end = s.length - 1; end >= 0; end--) {
    if (s[end] !== '}') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let start = end; start >= 0; start--) {
      const ch = s[start];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '}') {
        depth += 1;
      } else if (ch === '{') {
        depth -= 1;
        if (depth === 0) {
          try {
            const value = JSON.parse(s.slice(start, end + 1));
            if (value && typeof value === 'object' && !Array.isArray(value)) return value;
          } catch {
            // Not a whole object; keep scanning further left.
          }
          break;
        }
      }
    }
  }
  return null;
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function firstNumber(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    const n = number(obj[key]);
    if (n != null) return n;
  }
  return null;
}

// Tolerant read of the final `--wait --json` object. Anything unparseable is
// null, so a noisy log tail never fails a run.
function parseThreadResult(text) {
  const doc = lastJsonObject(text);
  if (!doc) return null;
  const thread = doc.thread && typeof doc.thread === 'object' ? doc.thread : null;
  const threadId = doc.threadId != null ? String(doc.threadId)
    : thread && thread.id != null ? String(thread.id)
      : doc.id != null ? String(doc.id) : null;
  const status = doc.status != null ? String(doc.status)
    : doc.state != null ? String(doc.state) : null;
  const usageDoc = doc.usage && typeof doc.usage === 'object' ? doc.usage : null;
  const promptTokens = firstNumber(usageDoc, ['promptTokens', 'prompt_tokens', 'inputTokens', 'input_tokens']);
  const completionTokens = firstNumber(usageDoc, ['completionTokens', 'completion_tokens', 'outputTokens', 'output_tokens']);
  const totalTokens = firstNumber(usageDoc, ['totalTokens', 'total_tokens']);
  const usage = promptTokens == null && completionTokens == null && totalTokens == null
    ? null
    : { promptTokens, completionTokens, totalTokens };
  const costDoc = doc.cost && typeof doc.cost === 'object' ? doc.cost : null;
  const costUsd = firstNumber(doc, ['costUsd', 'cost_usd'])
    ?? firstNumber(costDoc, ['usd', 'totalUsd', 'total_usd', 'amount']);
  return { threadId, status, usage, costUsd: costUsd == null ? null : costUsd };
}

async function main(argv = [], options = {}) {
  const out = options.stdout || process.stdout;
  const err = options.stderr || process.stderr;
  const sub = argv[0];
  if (sub === '-h' || sub === '--help') {
    out.write(`${USAGE}\n`);
    return 0;
  }
  if (sub !== 'capabilities') {
    err.write(`${USAGE}\n`);
    return 2;
  }
  let json = false;
  for (const arg of argv.slice(1)) {
    if (arg === '--json') json = true;
    else if (arg === '-h' || arg === '--help') {
      out.write(`${USAGE}\n`);
      return 0;
    } else {
      err.write(`roostr t3 capabilities: unknown option ${arg}\n${USAGE}\n`);
      return 2;
    }
  }
  const available = await isAvailable(options);
  const caps = capabilities(options);
  if (json) {
    out.write(`${JSON.stringify({ available, ...caps }, null, 2)}\n`);
    return 0;
  }
  out.write(`t3: ${available ? 'available' : 'not available'}\n`);
  if (!available) out.write('Install T3 Code or set T3_BIN_PATH.\n');
  out.write('Prerequisite: enable at least one provider once in Settings > Providers.\n');
  out.write('A disabled provider makes t3 thread start exit with:\n');
  out.write('  Provider instance "<id>" is disabled for project <id>\n');
  if (!caps.drivers.length) {
    out.write('\nNo providers or models were found in the T3 model manifest.\n');
    return 0;
  }
  for (const driver of caps.drivers) {
    out.write(`\n${driver.driver}\n`);
    for (const model of driver.models) {
      out.write(`  ${model.slug}  ${model.name}\n`);
      for (const option of model.options) {
        out.write(`    --option ${option.id}=${option.values.join('|')}\n`);
      }
    }
  }
  return 0;
}

module.exports = {
  USAGE,
  resolveBin,
  manifestPath,
  resetAvailabilityCache,
  version,
  supported,
  compareVersions,
  isAvailable,
  capabilities,
  opencodeModels,
  isGitWorktree,
  buildStartArgs,
  buildSendArgs,
  findThreadByTitle,
  threadStatus,
  parseThreadResult,
  main,
};

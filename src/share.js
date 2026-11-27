'use strict';
// Opt-in signed run sharing: contribute sanitized run metrics from the local
// orchestration ledger to the public leaderboard.
//
// Privacy line: only metrics leave the machine. The envelope carries the task
// as a SHA-256 hash, never the task text, prompt, path, repo or transcript.
// Sharing is off by default (`share.mode` defaults to `'off'`); `roostr share enable`
// (or ROOSTR_SHARE=on) turns it on, and `roostr share private <run-id>` keeps
// single runs back.
//
// Transport is fixed by docs/orchestration/public-routing-contract.md:
//   POST <url>/api/contribute, JSON, signed with HMAC-SHA256 over
//   "<key-id>.<unix-seconds>.<raw body>". Keys live in share.json (0600).
// Every I/O edge is injectable, `fetch` never comes from a dependency, and a
// failure never throws out of the CLI.

const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const ledger = require('./ledger');
const state = require('./state');
const stateDir = require('./state-dir');
const version = require('./version');
const pricing = require('./pricing');
const registry = require('./registry');

const SCHEMA = 1;
const WINDOW_DAYS = 30;
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60 * 1000;
const TERMINAL = ['pass', 'fail', 'blocked'];
const RETRIES = 2;
const RETRY_DELAY_MS = 250;
const MAX_QUEUE = 500;
const MAX_UPLOADED = 5000;
const TASK_LABEL_MAX = 80;

const RUN_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function keyPath() {
  return stateDir.resolvePath('share.json', ['ROOSTR_SHARE_KEY'], {
    dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'],
  });
}

function shareStatePath() {
  return stateDir.resolvePath('share-state.json', ['ROOSTR_SHARE_STATE'], {
    dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'],
  });
}

// ---- key material ----------------------------------------------------------

function newKey(now = Date.now()) {
  const id = crypto.randomUUID();
  // The id names the key; the secret is the signing material. A key minted
  // before the split still has secret === id and keeps working as a legacy key.
  const secret = crypto.randomBytes(32).toString('hex');
  return { id, secret, createdAt: new Date(now).toISOString() };
}

// Read the local key. `create` mints it the first time, on sync only, so a
// plain status never writes anything.
function loadKey(opts = {}) {
  const file = opts.keyFile || keyPath();
  const existing = state.readJson(file);
  if (existing && typeof existing.id === 'string' && typeof existing.secret === 'string') {
    return { key: existing, file, created: false };
  }
  if (!opts.create) return { key: null, file, created: false };
  const key = newKey(typeof opts.now === 'number' ? opts.now : Date.now());
  state.writeJson(file, key);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Backends without POSIX modes are fine.
  }
  return { key, file, created: true };
}

function secretBytes(secret) {
  return Buffer.from(String(secret), 'utf8');
}

// v1,<base64 HMAC-SHA256 over "<key-id>.<timestamp>.<raw body>">.
function sign(secret, keyId, timestamp, body) {
  const mac = crypto.createHmac('sha256', secretBytes(secret));
  mac.update(`${keyId}.${timestamp}.${body}`);
  return `v1,${mac.digest('base64')}`;
}

function headersFor(key, timestamp, body) {
  return {
    'content-type': 'application/json',
    'X-Roostr-Key': key.id,
    'X-Roostr-Key-Secret': key.secret,
    'X-Roostr-Timestamp': String(timestamp),
    'X-Roostr-Signature': sign(key.secret, key.id, timestamp, body),
  };
}

// ---- state -----------------------------------------------------------------

function emptyState() {
  return { private: [], uploaded: [], queue: [], lastError: null };
}

function readState(file) {
  const raw = state.readJson(file || shareStatePath());
  const out = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const name of ['private', 'uploaded', 'queue']) {
    if (Array.isArray(raw[name])) out[name] = raw[name].filter((v) => typeof v === 'string' && RUN_ID_RE.test(v));
  }
  if (raw.lastError && typeof raw.lastError === 'object') {
    out.lastError = {
      at: typeof raw.lastError.at === 'string' ? raw.lastError.at : null,
      error: typeof raw.lastError.error === 'string' ? raw.lastError.error.slice(0, 300) : null,
    };
  }
  return out;
}

function writeState(next, file) {
  const out = {
    private: [...new Set(next.private || [])],
    uploaded: [...new Set(next.uploaded || [])].slice(-MAX_UPLOADED),
    queue: [...new Set(next.queue || [])].slice(-MAX_QUEUE),
    lastError: next.lastError || null,
  };
  state.writeJson(file || shareStatePath(), out);
  return out;
}

// ---- envelope --------------------------------------------------------------

function hmacTask(task, secret) {
  const value = typeof task === 'string' ? task : '';
  if (!secret) return crypto.createHash('sha256').update(value).digest('hex');
  return crypto.createHmac('sha256', secretBytes(secret)).update(value).digest('hex');
}

function hashTask(task, secret) {
  return hmacTask(task, secret);
}

// The label is a title prefix, never the prompt body: control characters and
// newlines fold to one space, whitespace collapses, and the result stops at 80
// characters. Empty stays null so the envelope can leave the key out.
function taskLabelFrom(task) {
  if (typeof task !== 'string') return null;
  const line = task.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!line) return null;
  return Array.from(line).slice(0, TASK_LABEL_MAX).join('').trim();
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Only the reviewed name and hash travel, plus the local read flag as
// compliance evidence. The body of a SKILL.md never does.
function skillsFrom(spawn) {
  if (!Array.isArray(spawn.skills)) return [];
  const out = [];
  for (const s of spawn.skills) {
    if (!s || typeof s.name !== 'string' || !s.name) continue;
    const name = String(s.name).slice(0, 64);
    const hash = typeof s.hash === 'string' && /^[0-9a-f]{64}$/i.test(s.hash) ? s.hash.toLowerCase() : null;
    if (!hash) continue;
    out.push({ name, hash, read: s.read === true });
    if (out.length === 3) break;
  }
  return out;
}

// Keep the contract field order so a body is stable and inspectable.
function envelopeFor(spawn, outcome, deps = {}) {
  const host = deps.host || 'ovh';
  const taskLabel = deps.labels === true ? taskLabelFrom(spawn.task) : null;
  return {
    schema: SCHEMA,
    id: outcome.runId,
    at: outcome.at || spawn.at,
    host,
    tool: spawn.tool || spawn.recommendedTool || deps.tool || 'unknown',
    model: spawn.model || 'unknown',
    effort: spawn.effort || 'unknown',
    kind: spawn.kind || 'feature',
    outcome: outcome.outcome,
    rework: Math.max(0, Math.floor(finiteOrNull(outcome.rework) ?? 0)),
    durationMs: finiteOrNull(outcome.durationMs),
    ...costFrom(outcome, spawn, deps.row || null),
    taskHash: hmacTask(spawn.task, deps.secret),
    ...(taskLabel ? { taskLabel } : {}),
    skills: skillsFrom(spawn),
    source: `roostr/${version.VERSION}`,
  };
}

function tokenCount(row, keys) {
  if (!row || !row.usage) return null;
  for (const key of keys) {
    const n = finiteOrNull(row.usage[key]);
    if (n !== null) return n;
  }
  return null;
}

// Cost is the reported figure when the outcome has one, otherwise the offline
// pricing catalog applied to usage the run actually recorded. No usage, no cost.
// `costSource` says which of the two it was, so the board can tell a measured
// figure from an estimate instead of presenting both as the same number.
function costFrom(outcome, spawn, row) {
  const reported = finiteOrNull(outcome.cost);
  if (reported !== null) return { costUsd: reported, costSource: 'measured' };
  const input = tokenCount(row, ['input', 'promptTokens', 'prompt_tokens']) ?? 0;
  const output = tokenCount(row, ['output', 'completionTokens', 'completion_tokens']) ?? 0;
  const out = {};
  if (input + output > 0) out.tokens = { v: input + output, provenance: 'reported' };
  const est = input + output > 0 ? pricing.estimate(spawn.model, { input, output }) : null;
  if (est) {
    out.costUsd = est.cost;
    out.costSource = 'estimated';
  }
  return out;
}

function defaultHost(env) {
  const raw = env.ROOSTR_SHARE_HOST || env.ROOSTR_WEBHOOK_HOST || os.hostname() || 'ovh';
  return String(raw).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128) || 'ovh';
}

// Every eligible envelope, oldest ledger row first. Private, uploaded and older
// than the window are skipped, queued ids are put in front so a retry drains
// before fresh rows.
function pendingEnvelopes(opts = {}) {
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const cutoff = now - WINDOW_MS;
  const env = opts.env || process.env;
  const file = opts.ledgerFile || ledger.ledgerPath();
  const stored = opts.state || readState(opts.stateFile);
  const privateSet = new Set(stored.private);
  const uploaded = new Set(stored.uploaded);
  const entries = Array.isArray(opts.entries) ? opts.entries : ledger.readEntries(file);
  const rows = opts.rows || new Map((registry.listWorkers() || []).map((w) => [w.id, w]));
  const configuredTool = opts.config && opts.config.config ? opts.config.config.defaultTool : null;
  const spawns = new Map();
  const outcomes = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.event === 'spawn' && typeof entry.runId === 'string') spawns.set(entry.runId, entry);
    else if (entry.event === 'outcome' && typeof entry.runId === 'string' && !outcomes.has(entry.runId)) {
      outcomes.set(entry.runId, entry);
    }
  }

  const chosen = [];
  const keyInfo = opts.secret ? null : loadKey({ create: false, keyFile: opts.keyFile });
  const secret = opts.secret || (keyInfo && keyInfo.key ? keyInfo.key.secret : null);
  const seen = new Set();
  const push = (runId) => {
    if (seen.has(runId)) return;
    if (privateSet.has(runId) || uploaded.has(runId)) return;
    const spawn = spawns.get(runId);
    const outcome = outcomes.get(runId);
    if (!spawn || !outcome || !TERMINAL.includes(outcome.outcome)) return;
    const at = Date.parse(spawn.at || outcome.at || '');
    const row = rows.get(spawn.paneId);
    if (Number.isFinite(at) && at < cutoff) return;
    seen.add(runId);
    chosen.push(envelopeFor(spawn, outcome, {
      host: opts.host || defaultHost(env),
      tool: opts.tool || configuredTool,
      labels: opts.labels,
      secret,
      row,
    }));
  };

  for (const runId of stored.queue) push(runId);
  for (const runId of outcomes.keys()) push(runId);

  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0 ? Number(opts.limit) : chosen.length;
  return chosen.slice(0, limit);
}

// ---- upload ----------------------------------------------------------------

function is2xx(status) {
  return status >= 200 && status < 300;
}

async function deliver(url, key, envelope, opts) {
  const body = JSON.stringify(envelope);
  const timestamp = Math.floor((typeof opts.now === 'number' ? opts.now : Date.now()) / 1000);
  const headers = headersFor(key, timestamp, body);
  const fetchFn = opts.fetch || globalThis.fetch;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let last = { status: null, error: 'delivery failed' };
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAY_MS);
    let res;
    try {
      res = await fetchFn(url, { method: 'POST', headers, body });
    } catch (e) {
      last = { status: null, error: (e && e.message) || String(e) };
      continue;
    }
    const status = res && Number.isInteger(res.status) ? res.status : Number(res && res.status) || 0;
    if (status === 429) return { ok: false, stop: true, status, error: 'http 429' };
    if (res && (res.ok === true || is2xx(status))) return { ok: true, status };
    last = { status, error: `http ${status}` };
  }
  return { ok: false, stop: false, ...last };
}

async function sync(opts = {}) {
  const env = opts.env || process.env;
  const loaded = opts.config || config.loadRaw(config.configPath());
  const mode = config.SHARE_MODES.includes(String(env.ROOSTR_SHARE || '').toLowerCase())
    ? String(env.ROOSTR_SHARE).toLowerCase()
    : loaded.config.share.mode;
  const labels = effectiveLabelsFor(env, loaded);
  const url = String(opts.url || loaded.config.share.url || config.SHARE_URL).replace(/\/+$/, '');
  const stateFile = opts.stateFile || shareStatePath();
  const stored = readState(stateFile);
  const result = { mode, labels, url, dryRun: Boolean(opts.dryRun), sent: 0, failed: 0, stopped: false, pending: 0, envelopes: [] };

  try {
    const envelopes = pendingEnvelopes({ ...opts, labels, config: loaded, state: stored });
    result.envelopes = envelopes;
    result.pending = envelopes.length;
    if (mode === 'off' || opts.dryRun || envelopes.length === 0) {
      if (!opts.dryRun) writeState({ ...stored, queue: envelopes.map((e) => e.id) }, stateFile);
      return result;
    }
    const fetchFn = opts.fetch || globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      writeState({ ...stored, queue: envelopes.map((e) => e.id), lastError: { at: new Date().toISOString(), error: 'no fetch' } }, stateFile);
      result.failed = envelopes.length;
      return result;
    }

    const { key } = loadKey({ create: true, keyFile: opts.keyFile });
    const uploaded = new Set(stored.uploaded);
    const queue = [];
    for (let i = 0; i < envelopes.length; i++) {
      const envl = envelopes[i];
      const res = await deliver(`${url}/api/contribute`, key, envl, opts);
      if (res.ok) {
        uploaded.add(envl.id);
        result.sent++;
        continue;
      }
      result.failed++;
      stored.lastError = { at: new Date().toISOString(), error: res.error };
      if (res.stop) {
        result.stopped = true;
        queue.push(...envelopes.slice(i).map((e) => e.id));
        break;
      }
      queue.push(envl.id);
    }
    writeState({ ...stored, uploaded: [...uploaded], queue }, stateFile);
    return result;
  } catch (e) {
    // Recording a run must never fail because sharing did.
    result.error = (e && e.message) || String(e);
    try {
      writeState({ ...stored, lastError: { at: new Date().toISOString(), error: result.error } }, stateFile);
    } catch {
      // The state file itself is best effort.
    }
    return result;
  }
}

// ---- CLI -------------------------------------------------------------------

const USAGE = [
  'usage: roostr share status [--json]',
  '       roostr share enable | disable',
  '       roostr share disable-labels | enable-labels',
  '       roostr share private <run-id> | unprivate <run-id>',
  '       roostr share sync [--dry-run] [--limit N] [--json] [--if-enabled]',
  '       roostr share export [--json]',
  '',
  'Opt-in signed run sharing (off by default); enable with `roostr share enable`',
  'and keep individual runs back with `roostr share private <run-id>`.',
  'Only metrics leave the machine: the task travels as a SHA-256 hash and an',
  'optional 80 character title prefix that disable-labels turns off.',
].join('\n');

function maskSecret(secret) {
  if (typeof secret !== 'string' || !secret) return null;
  return secret.length >= 8 ? `••••${secret.slice(-4)}` : '••••';
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function effectiveModeFor(env, loaded) {
  const fromEnv = String(env.ROOSTR_SHARE || '').trim().toLowerCase();
  return config.SHARE_MODES.includes(fromEnv) ? fromEnv : loaded.config.share.mode;
}

function effectiveMode(loaded) {
  return effectiveModeFor(process.env, loaded);
}

function effectiveLabelsFor(env, loaded) {
  return config.labelsFromEnv(env.ROOSTR_SHARE_LABELS, loaded.config.share.taskLabels === true);
}

function effectiveLabels(loaded) {
  return effectiveLabelsFor(process.env, loaded);
}

function statusPayload(opts = {}) {
  const loaded = opts.config || config.loadRaw(config.configPath());
  const stateFile = opts.stateFile || shareStatePath();
  const stored = readState(stateFile);
  const keyInfo = loadKey({ create: false, keyFile: opts.keyFile });
  const pending = pendingEnvelopes({ ...opts, state: stored });
  return {
    mode: effectiveModeFor(opts.env || process.env, loaded),
    labels: effectiveLabelsFor(opts.env || process.env, loaded),
    url: loaded.config.share.url,
    keyId: keyInfo.key ? keyInfo.key.id : null,
    keySecret: keyInfo.key ? maskSecret(keyInfo.key.secret) : null,
    hasKeySecret: Boolean(keyInfo.key && keyInfo.key.secret),
    keyFile: keyInfo.file,
    pending: pending.length,
    uploaded: stored.uploaded.length,
    private: stored.private.length,
    queue: stored.queue.length,
    lastError: stored.lastError,
    warnings: (() => {
      const warnings = [];
      loaded.warnings.forEach((w) => warnings.push(w));
      if (keyInfo.key) {
        try {
          if (fs.statSync(keyInfo.file).mode & 0o077) warnings.push('share key file is readable by others');
        } catch {
          // Has just been read.
        }
      }
      return warnings;
    })(),
  };
}

function rotateLegacyKey(opts = {}) {
  const file = opts.keyFile || keyPath();
  const existing = state.readJson(file);
  if (!existing || typeof existing.id !== 'string' || typeof existing.secret !== 'string') {
    return { rotated: false, key: existing || null };
  }
  if (existing.secret !== existing.id) {
    return { rotated: false, key: existing };
  }
  const next = {
    ...existing,
    secret: crypto.randomBytes(32).toString('hex'),
    rotatedAt: new Date(typeof opts.now === 'number' ? opts.now : Date.now()).toISOString(),
  };
  state.writeJson(file, next);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Backends without POSIX modes are fine.
  }
  return { rotated: true, key: next };
}

function setMode(mode) {
  const loaded = config.loadRaw(config.configPath());
  const next = { ...loaded.config, share: { ...loaded.config.share, mode } };
  // saveConfig normalizes and writes atomically, and drops the mtime cache.
  const saved = config.saveConfig(next);
  return saved.config.share;
}

function setLabels(taskLabels) {
  const loaded = config.loadRaw(config.configPath());
  const next = { ...loaded.config, share: { ...loaded.config.share, taskLabels } };
  const saved = config.saveConfig(next);
  return saved.config.share;
}

function setPrivate(runId, makePrivate) {
  if (!RUN_ID_RE.test(String(runId))) throw new Error(`bad run id: ${runId}`);
  const file = shareStatePath();
  const next = state.updateJson(file, emptyState(), (prev) => {
    const current = readState(file);
    const out = { ...emptyState(), ...(prev && typeof prev === 'object' ? prev : {}), ...current };
    const set = new Set(out.private || []);
    if (makePrivate) set.add(runId);
    else set.delete(runId);
    out.private = [...set];
    return out;
  });
  return { runId, private: next.private.includes(runId), count: next.private.length };
}

async function main(argv = [], deps = {}) {
  const out = deps.stdout || process.stdout;
  const err = deps.stderr || process.stderr;
  const args = Array.isArray(argv) ? argv : [];
  const json = args.includes('--json');
  const sub = args[0] && !args[0].startsWith('-') ? args[0] : 'status';
  const opts = {
    env: deps.env || process.env,
    config: deps.config,
    keyFile: deps.keyFile,
    stateFile: deps.stateFile,
    ledgerFile: deps.ledgerFile,
    fetch: deps.fetch,
    sleep: deps.sleep,
    now: deps.now,
    host: deps.host,
  };

  try {
    if (sub === '-h' || sub === '--help' || args.includes('-h') || args.includes('--help')) {
      out.write(`${USAGE}\n`);
      return 0;
    }

    if (sub === 'status') {
      const payload = statusPayload(opts);
      if (json) {
        out.write(JSON.stringify(payload, null, 2) + '\n');
      } else {
        out.write(`mode:      ${payload.mode}\n`);
        out.write(`labels:    ${payload.labels ? 'on' : 'off'}\n`);
        out.write(`url:       ${payload.url}\n`);
        out.write(`key id:    ${payload.keyId || '(none yet, minted on first sync)'}\n`);
        out.write(`key secret: ${payload.keySecret || '(none yet)'}\n`);
        out.write(`pending:   ${payload.pending}\n`);
        out.write(`uploaded:  ${payload.uploaded}\n`);
        out.write(`private:   ${payload.private}\n`);
        if (payload.lastError) out.write(`last error: ${payload.lastError.at || '?'} ${payload.lastError.error || ''}\n`);
        for (const w of payload.warnings) out.write(`warning:   ${w}\n`);
      }
      return 0;
    }

    if (sub === 'enable' || sub === 'disable') {
      const mode = sub === 'enable' ? 'on' : 'off';
      const share = setMode(mode);
      const rot = sub === 'enable' ? rotateLegacyKey() : { rotated: false, key: null };
      if (json) {
        out.write(JSON.stringify({ mode: share.mode, url: share.url, ...(sub === 'enable' ? { keyRotated: rot.rotated } : {}) }) + '\n');
      } else {
        out.write(`share: ${share.mode} (${share.url})\n`);
        if (rot.rotated) out.write('share: rotated legacy key secret\n');
        if (sub === 'enable') {
          const sample = envelopeFor(
            { at: new Date().toISOString(), tool: 'claude', model: 'example-model', effort: 'medium', kind: 'feature', task: 'example task' },
            { runId: 'run-example', outcome: 'pass', durationMs: 12000, rework: 0 },
            { labels: false, secret: rot.key ? rot.key.secret : null },
          );
          out.write(`sample envelope:\n${JSON.stringify(sample, null, 2)}\n`);
        }
      }
      return 0;
    }

    if (sub === 'enable-labels' || sub === 'disable-labels') {
      const share = setLabels(sub === 'enable-labels');
      if (json) out.write(JSON.stringify({ taskLabels: share.taskLabels }) + '\n');
      else out.write(`share: task labels ${share.taskLabels ? 'on' : 'off'}\n`);
      return 0;
    }

    if (sub === 'private' || sub === 'unprivate') {
      const runId = args[1];
      if (!runId) {
        err.write(`usage: roostr share ${sub} <run-id>\n`);
        return 2;
      }
      const res = setPrivate(runId, sub === 'private');
      if (json) out.write(JSON.stringify(res) + '\n');
      else out.write(`share: ${res.runId} ${res.private ? 'private' : 'shared'} (${res.count} private)\n`);
      return 0;
    }

    if (sub === 'sync') {
      // A timer passes --if-enabled: off or nothing pending means a silent
      // exit 0, with no output and no state write.
      if (args.includes('--if-enabled')) {
        const loaded = opts.config || config.loadRaw(config.configPath());
        if (effectiveModeFor(opts.env || process.env, loaded) === 'off') return 0;
        const stored = readState(opts.stateFile || shareStatePath());
        if (pendingEnvelopes({ ...opts, config: loaded, state: stored }).length === 0) return 0;
      }
      const run = await sync({ ...opts, dryRun: args.includes('--dry-run'), limit: flagValue(args, '--limit') });
      const payload = {
        mode: run.mode,
        dryRun: run.dryRun,
        pending: run.pending,
        sent: run.sent,
        failed: run.failed,
        stopped: run.stopped,
        error: run.error || null,
      };
      if (json) {
        out.write(JSON.stringify({ ...payload, envelopes: run.dryRun ? run.envelopes : undefined }) + '\n');
      } else if (run.dryRun) {
        out.write(JSON.stringify(run.envelopes, null, 2) + '\n');
        out.write(`share: dry run, ${run.pending} envelope(s) would be sent\n`);
      } else if (run.mode === 'off') {
        out.write('share: off, nothing sent\n');
      } else {
        out.write(`share: sent ${run.sent}, failed ${run.failed}, pending ${run.pending - run.sent}${run.stopped ? ' (rate limited, kept queued)' : ''}\n`);
        if (run.error) err.write(`roostr share: ${run.error}\n`);
      }
      return run.error ? 1 : 0;
    }

    if (sub === 'export') {
      const loaded = opts.config || config.loadRaw(config.configPath());
      const envelopes = pendingEnvelopes({
        ...opts,
        config: loaded,
        labels: effectiveLabelsFor(opts.env || process.env, loaded),
      });
      out.write(JSON.stringify(envelopes, null, json ? 0 : 2) + '\n');
      return 0;
    }

    err.write(`roostr share: unknown subcommand ${sub}\n${USAGE}\n`);
    return 2;
  } catch (e) {
    err.write(`roostr share: ${e.message}\n`);
    return 1;
  }
}

module.exports = {
  SCHEMA,
  WINDOW_DAYS,
  RETRIES,
  TASK_LABEL_MAX,
  keyPath,
  shareStatePath,
  newKey,
  loadKey,
  sign,
  headersFor,
  hmacTask,
  hashTask,
  rotateLegacyKey,
  taskLabelFrom,
  skillsFrom,
  envelopeFor,
  pendingEnvelopes,
  readState,
  writeState,
  sync,
  statusPayload,
  setPrivate,
  setMode,
  setLabels,
  effectiveMode,
  effectiveModeFor,
  effectiveLabels,
  effectiveLabelsFor,
  main,
};

'use strict';
// Signed lifecycle webhooks for roostr.
//
// Every lifecycle event is delivered to one receiver as a Standard Webhooks v1
// signed POST so no agent has to poll the repo or the board. The module is
// dependency free, every I/O edge is injectable, and emit() never throws: a
// blocked receiver gets the retry ladder and, at the end, a dead-letter line.
//
// Envelope, event names, severity routing and the retry ladder are fixed by
// docs/orchestration/tasks/pkg-p3-webhook-emitter.md. The id is a monotonic
// ULID minted once and reused across every retry, so a receiver can dedupe.
//
// Privacy line: envelopes carry ids, state names and numbers, never prompts,
// transcripts or pane screens.

const crypto = require('node:crypto');
const fs = require('fs');
const path = require('path');
const stateDir = require('./state-dir');

const SPEC_VERSION = '1';

const EVENTS = [
  'worker.spawned',
  'worker.heartbeat',
  'worker.blocked',
  'worker.done',
  'worker.failed',
  'desk.blocked',
  'desk.idle',
  'gate.result',
  'acceptance.verdict',
  'smoke.verdict',
  'backup.result',
  'tag.cut',
  'package.finished',
  'pool.low',
];

const KINDS = ['worker', 'desk', 'gate', 'acceptance', 'smoke', 'backup', 'tag', 'package', 'pool'];
const STATUSES = ['working', 'waiting-approval', 'blocked', 'idle', 'done', 'failed'];
const SEVERITIES = ['info', 'notice', 'action', 'critical'];
const SEVERITY_RANK = { info: 0, notice: 1, action: 2, critical: 3 };
const VERDICTS = ['GO', 'NO-GO', 'pass', 'fail'];
const PROVENANCE = ['reported', 'estimated'];

// Default routing. A caller may raise severity for a failing result, but every
// event always has a sane floor.
const DEFAULT_SEVERITY = {
  'worker.spawned': 'info',
  'worker.heartbeat': 'info',
  'worker.blocked': 'action',
  'worker.done': 'notice',
  'worker.failed': 'action',
  'desk.blocked': 'action',
  'desk.idle': 'notice',
  'gate.result': 'notice',
  'acceptance.verdict': 'notice',
  'smoke.verdict': 'notice',
  'backup.result': 'info',
  'tag.cut': 'notice',
  'package.finished': 'notice',
  'pool.low': 'critical',
};

// 1 s, 5 s, 30 s, 2 min, 10 min, 30 min, then the dead letter. The first
// attempt is immediate, so there are seven attempts in total.
const RETRY_DELAYS_MS = [1000, 5000, 30000, 120000, 600000, 1800000];
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

const RATE_PER_MINUTE = 60;
const RATE_BURST = 20;
const HEARTBEAT_COALESCE_MS = 30000;
const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// Module state. Long lived by design: the token bucket, coalescing and dedupe
// windows span calls. Tests call reset() between cases.
const buckets = new Map();
const lastHeartbeatAt = new Map();
const seenIds = new Map();
let lastIdMs = -1;
let lastIdRandom = 0n;

function reset() {
  buckets.clear();
  lastHeartbeatAt.clear();
  seenIds.clear();
  lastIdMs = -1;
  lastIdRandom = 0n;
}

function encodeBase32(value, chars) {
  let n = value;
  let out = '';
  for (let i = 0; i < chars; i++) {
    out = CROCKFORD[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

// Monotonic ULID: 48 bit millisecond time plus 80 random bits. Two ids minted
// in the same millisecond increment the random part instead of repeating it.
function ulid(now = Date.now()) {
  let ms = Math.max(0, Math.floor(Number(now) || 0));
  if (ms === lastIdMs) {
    lastIdRandom += 1n;
    if (lastIdRandom > (1n << 80n) - 1n) {
      ms += 1;
      lastIdRandom = 0n;
    }
  } else {
    lastIdRandom = BigInt(`0x${crypto.randomBytes(10).toString('hex')}`);
  }
  lastIdMs = ms;
  return encodeBase32(BigInt(ms), 10) + encodeBase32(lastIdRandom, 16);
}

function isoAt(value, now) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date(now).toISOString();
}

function limit(value, max = 512) {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max) : s;
}

function intOrUndefined(value) {
  const n = Number(value);
  return Number.isInteger(n) ? n : undefined;
}

function meter(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('tokens and cost are null or { v, provenance }');
  const v = Number(value.v);
  if (!Number.isFinite(v) || v < 0) throw new Error('meter v must be a non-negative number');
  if (!PROVENANCE.includes(value.provenance)) throw new Error('meter provenance must be reported or estimated');
  return { v, provenance: value.provenance };
}

function checks(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error('checks must be an array');
  return value.map((c, i) => {
    if (!c || typeof c !== 'object') throw new Error(`checks[${i}] must be an object`);
    const name = limit(c.name, 200);
    if (!name) throw new Error(`checks[${i}].name is required`);
    if (!['pass', 'fail'].includes(c.verdict)) throw new Error(`checks[${i}].verdict must be pass or fail`);
    const out = { name, verdict: c.verdict };
    const exit = intOrUndefined(c.exit_code);
    if (exit !== undefined) out.exit_code = exit;
    const ev = limit(c.evidence_ref, 1024);
    if (ev) out.evidence_ref = ev;
    return out;
  });
}

// Build a validated envelope. Field order is the contract order so a raw body
// is stable for signing and for anyone reading the dead letter.
function envelope(input = {}, deps = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('envelope input must be an object');
  const event = limit(input.event, 64);
  if (!event || !EVENTS.includes(event)) throw new Error(`unknown event: ${event || '(missing)'}`);
  const kind = limit(input.kind, 16) || event.split('.')[0];
  if (!KINDS.includes(kind)) throw new Error(`unknown kind: ${kind}`);
  const severity = limit(input.severity, 16) || DEFAULT_SEVERITY[event];
  if (!SEVERITIES.includes(severity)) throw new Error(`unknown severity: ${severity}`);
  const host = limit(input.host, 128) || limit(deps.host, 128) || 'ovh';
  if (!host) throw new Error('host is required');
  const now = typeof deps.now === 'number' ? deps.now : Date.now();
  const status = limit(input.status, 32);
  if (status && !STATUSES.includes(status)) throw new Error(`unknown status: ${status}`);
  const verdict = limit(input.verdict, 8);
  if (verdict && !VERDICTS.includes(verdict)) throw new Error(`unknown verdict: ${verdict}`);
  const project = limit(input.project, 128);
  const runId = limit(input.run_id, 128);
  const parentId = limit(input.parent_id, 128);
  const workerId = limit(input.worker_id, 128);
  const paneId = limit(input.pane_id, 128);
  const agent = limit(input.agent, 64);
  const task = limit(input.task, 240);
  const model = limit(input.model, 128);
  const effort = limit(input.effort, 32);
  const evidenceRef = limit(input.evidence_ref, 1024);
  const note = limit(input.note, 2000);
  const exitCode = intOrUndefined(input.exit_code);
  const checkList = checks(input.checks);
  const tokens = meter(input.tokens);
  const cost = meter(input.cost);

  const env = {
    id: limit(input.id, 32) || ulid(now),
    spec_version: SPEC_VERSION,
    host,
    kind,
    event,
    severity,
    at: isoAt(input.at, now),
  };
  if (project) env.project = project;
  if (runId) env.run_id = runId;
  if (parentId) env.parent_id = parentId;
  if (workerId) env.worker_id = workerId;
  if (paneId) env.pane_id = paneId;
  if (agent) env.agent = agent;
  if (status) env.status = status;
  if (task) env.task = task;
  if (model) env.model = model;
  if (effort) env.effort = effort;
  env.tokens = tokens;
  env.cost = cost;
  if (verdict) env.verdict = verdict;
  if (exitCode !== undefined) env.exit_code = exitCode;
  if (checkList) env.checks = checkList;
  if (evidenceRef) env.evidence_ref = evidenceRef;
  if (note) env.note = note;
  return env;
}

// A Standard Webhooks secret is base64 after an optional `whsec_` prefix. A
// plain string without that prefix is used as raw UTF-8 bytes.
function secretKey(secret) {
  let s = String(secret).trim();
  if (s.startsWith('whsec_')) s = s.slice(6);
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(s) && s.length % 4 === 0) return Buffer.from(s, 'base64');
  return Buffer.from(s, 'utf8');
}

function sign(secret, id, timestamp, body) {
  const mac = crypto.createHmac('sha256', secretKey(secret));
  mac.update(`${id}.${timestamp}.${body}`);
  return `v1,${mac.digest('base64')}`;
}

function deadLetterPath(env) {
  const e = env || process.env;
  if (e.ROOSTR_WEBHOOK_DEAD_LETTER) return e.ROOSTR_WEBHOOK_DEAD_LETTER;
  for (const name of ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR']) {
    if (e[name]) return path.join(e[name], 'webhooks-dead-letter.jsonl');
  }
  return stateDir.resolvePath('webhooks-dead-letter.jsonl');
}

function appendDeadLetter(file, record) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Filesystems without POSIX modes are fine.
    }
    return true;
  } catch {
    return false;
  }
}

function readSecret(deps, env) {
  if (typeof deps.secret === 'string' && deps.secret.trim()) return { secret: deps.secret.trim() };
  if (env.ROOSTR_WEBHOOK_SECRET && env.ROOSTR_WEBHOOK_SECRET.trim()) return { secret: env.ROOSTR_WEBHOOK_SECRET.trim() };
  const file = deps.secretFile || env.ROOSTR_WEBHOOK_SECRET_FILE;
  if (!file) return { secret: '' };
  try {
    const secret = fs.readFileSync(file, 'utf8').trim();
    if (!secret) return { secret: '', reason: 'secret-file-empty' };
    const warnings = [];
    try {
      if (fs.statSync(file).mode & 0o077) warnings.push('secret-file-permissive');
    } catch {
      // The read already proved the file is reachable.
    }
    return { secret, warnings, secretFile: file };
  } catch {
    return { secret: '', reason: 'secret-unreadable' };
  }
}

function takeToken(host, now) {
  let bucket = buckets.get(host);
  if (!bucket) {
    bucket = { tokens: RATE_BURST, at: now };
    buckets.set(host, bucket);
  }
  const elapsed = Math.max(0, now - bucket.at);
  bucket.tokens = Math.min(RATE_BURST, bucket.tokens + (elapsed * RATE_PER_MINUTE) / 60000);
  bucket.at = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

function prune(now) {
  for (const [id, at] of seenIds) {
    if (now - at > DEDUPE_TTL_MS) seenIds.delete(id);
  }
}

function is2xx(status) {
  return status >= 200 && status < 300;
}

function isTerminal4xx(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

// Deliver one event. Returns a result object and never throws. A skipped
// result means nothing was sent: no config, disabled, duplicate, coalesced,
// below the severity floor, or rate limited.
async function emit(event, input = {}, deps = {}) {
  const env = deps.env || process.env;
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const fetchFn = deps.fetch || globalThis.fetch;
  const result = { ok: false, id: null, event, attempts: 0, status: null };

  try {
    const disabled = deps.disabled !== undefined ? Boolean(deps.disabled) : env.ROOSTR_WEBHOOK_DISABLED === '1';
    if (disabled) return { ...result, skipped: true, reason: 'disabled' };

    const url = String(deps.url !== undefined ? deps.url : (env.ROOSTR_WEBHOOK_URL || '')).trim();
    const host = String(deps.host !== undefined ? deps.host : (env.ROOSTR_WEBHOOK_HOST || 'ovh')).trim() || 'ovh';
    const secretInfo = readSecret(deps, env);
    if (!url) return { ...result, skipped: true, reason: 'not-configured' };
    if (!secretInfo.secret) return { ...result, skipped: true, reason: secretInfo.reason || 'not-configured' };
    if (typeof fetchFn !== 'function') return { ...result, skipped: true, reason: 'no-fetch' };

    const minSeverity = String(deps.minSeverity || env.ROOSTR_WEBHOOK_MIN_SEVERITY || 'info');
    if (!SEVERITIES.includes(minSeverity)) throw new Error(`unknown min severity: ${minSeverity}`);

    const at = nowFn();
    const envl = envelope({ host, ...input, event }, { now: at, host });
    result.id = envl.id;
    result.envelope = envl;

    if (SEVERITY_RANK[envl.severity] < SEVERITY_RANK[minSeverity]) {
      return { ...result, skipped: true, reason: 'below-min-severity' };
    }

    prune(at);
    if (seenIds.has(envl.id)) return { ...result, skipped: true, reason: 'duplicate' };

    if (event === 'worker.heartbeat') {
      const key = envl.worker_id || envl.pane_id || envl.id;
      const last = lastHeartbeatAt.get(key);
      if (last !== undefined && at - last < HEARTBEAT_COALESCE_MS) {
        return { ...result, skipped: true, reason: 'coalesced' };
      }
      lastHeartbeatAt.set(key, at);
    }

    if (!takeToken(envl.host, at)) return { ...result, skipped: true, reason: 'rate-limited' };
    seenIds.set(envl.id, at);

    const body = JSON.stringify(envl);
    const timestamp = String(Math.floor(at / 1000));
    const headers = {
      'content-type': 'application/json',
      'webhook-id': envl.id,
      'webhook-timestamp': timestamp,
      'webhook-signature': sign(secretInfo.secret, envl.id, timestamp, body),
      'user-agent': 'roostr-webhook/1',
    };

    let lastStatus = null;
    let lastError = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) await sleep(RETRY_DELAYS_MS[attempt - 2]);
      result.attempts = attempt;
      let res;
      try {
        res = await fetchFn(url, { method: 'POST', headers, body });
      } catch (err) {
        lastError = (err && err.message) || String(err);
        continue;
      }
      lastStatus = res && Number.isInteger(res.status) ? res.status : (res && res.status ? Number(res.status) : 0);
      if (res && (res.ok === true || is2xx(lastStatus))) {
        return { ...result, ok: true, status: lastStatus };
      }
      if (isTerminal4xx(lastStatus)) break;
      lastError = `http ${lastStatus}`;
    }

    result.status = lastStatus;
    result.error = lastError || 'delivery failed';
    const file = deps.deadLetter || deadLetterPath(env);
    result.deadLetter = { file, written: appendDeadLetter(file, {
      at: new Date(at).toISOString(),
      id: envl.id,
      event,
      attempts: result.attempts,
      last_status: lastStatus,
      error: result.error,
      envelope: envl,
    }) };
    return result;
  } catch (err) {
    return { ...result, error: (err && err.message) || String(err) };
  }
}

// ---- CLI -------------------------------------------------------------------

const USAGE = [
  'usage: roostr webhook <test|status> [--json]',
  '       roostr webhook test    emit one synthetic notice event',
  '       roostr webhook status  report configuration and the dead letter',
].join('\n');

function readDeadLetter(file, take = 5) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { count: 0, recent: [] };
  }
  const lines = text.split('\n').filter((l) => l.trim());
  const recent = [];
  let count = 0;
  for (const line of lines) {
    count++;
    try {
      const entry = JSON.parse(line);
      recent.push({
        at: entry.at,
        id: entry.id,
        event: entry.event,
        attempts: entry.attempts,
        status: entry.last_status,
        error: entry.error,
      });
    } catch {
      // A torn line still counts as an entry.
    }
  }
  return { count, recent: recent.slice(-take).reverse() };
}

async function mainWebhook(argv = [], deps = {}) {
  const out = deps.stdout || process.stdout;
  const err = deps.stderr || process.stderr;
  const args = Array.isArray(argv) ? argv : [];
  const sub = args[0] || 'status';
  const json = args.includes('--json');
  const env = deps.env || process.env;

  if (sub === '-h' || sub === '--help' || args.includes('-h') || args.includes('--help')) {
    out.write(`${USAGE}\n`);
    return 0;
  }

  if (sub === 'test') {
    const emitFn = deps.emit || emit;
    const res = await emitFn(
      'package.finished',
      { task: 'webhook test', note: 'synthetic notice event' },
      { env, ...(deps.emitDeps || {}) }
    );
    const payload = {
      ok: Boolean(res && res.ok),
      skipped: Boolean(res && res.skipped),
      reason: res && res.reason ? res.reason : null,
      status: res && res.status ? res.status : null,
      attempts: (res && res.attempts) || 0,
      id: (res && res.id) || null,
    };
    if (json) {
      out.write(JSON.stringify(payload) + '\n');
    } else if (payload.ok) {
      out.write(`webhook test: delivered status=${payload.status} attempts=${payload.attempts} id=${payload.id}\n`);
    } else if (payload.skipped) {
      out.write(`webhook test: skipped reason=${payload.reason} id=${payload.id || '-'}\n`);
    } else {
      out.write(`webhook test: failed status=${payload.status || '-'} attempts=${payload.attempts} id=${payload.id || '-'}\n`);
      if (res && res.error) err.write(`roostr webhook: ${res.error}\n`);
    }
    return payload.ok ? 0 : 1;
  }

  if (sub === 'status') {
    const disabled = env.ROOSTR_WEBHOOK_DISABLED === '1';
    const url = String(env.ROOSTR_WEBHOOK_URL || '').trim();
    const host = String(env.ROOSTR_WEBHOOK_HOST || 'ovh').trim() || 'ovh';
    const secretInfo = readSecret({ secretFile: deps.secretFile }, env);
    const file = deps.deadLetter || deadLetterPath(env);
    const dead = readDeadLetter(file);
    const payload = {
      configured: Boolean(url && secretInfo.secret),
      url: url || null,
      host,
      disabled,
      secretFile: secretInfo.secretFile || (env.ROOSTR_WEBHOOK_SECRET_FILE || null),
      warnings: secretInfo.warnings || [],
      deadLetter: { path: file, count: dead.count },
      recent: dead.recent,
    };
    if (json) {
      out.write(JSON.stringify(payload, null, 2) + '\n');
    } else {
      out.write(`configured: ${payload.configured ? 'yes' : 'no'}\n`);
      out.write(`host: ${payload.host}\n`);
      out.write(`disabled: ${disabled ? 'yes' : 'no'}\n`);
      out.write(`dead-letter: ${payload.deadLetter.count} entries at ${file}\n`);
      for (const w of payload.warnings) out.write(`warning: ${w}\n`);
      for (const r of payload.recent) {
        out.write(`  ${r.at || '?'} ${r.event || '?'} id=${r.id || '?'} attempts=${r.attempts || 0} status=${r.status || '-'} ${r.error || ''}\n`);
      }
    }
    return 0;
  }

  err.write(`roostr webhook: unknown subcommand ${sub}\n${USAGE}\n`);
  return 2;
}

module.exports = {
  SPEC_VERSION,
  EVENTS,
  KINDS,
  STATUSES,
  SEVERITIES,
  SEVERITY_RANK,
  VERDICTS,
  RETRY_DELAYS_MS,
  MAX_ATTEMPTS,
  RATE_PER_MINUTE,
  RATE_BURST,
  HEARTBEAT_COALESCE_MS,
  DEDUPE_TTL_MS,
  USAGE,
  reset,
  ulid,
  envelope,
  sign,
  emit,
  deadLetterPath,
  readSecret,
  mainWebhook,
};

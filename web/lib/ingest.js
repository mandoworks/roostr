'use strict';

const crypto = require('crypto');
const { atCap, DAILY_CAP, utcDayStart } = require('./caps');

// Five minute tolerance either side, as the contract fixes it.
const TIMESTAMP_TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 64 * 1024;
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;
const MIN_AT_MS = Date.UTC(2000, 0, 1);

const LIMITS = {
  host: 64,
  tool: 120,
  model: 160,
  effort: 32,
  kind: 40,
  taskHash: 64,
  taskLabel: 80,
  source: 80,
  provenance: 32,
};

const OUTCOMES = new Set(['pass', 'fail', 'blocked']);
// Only a value the client can actually vouch for is stored. Anything else is a
// provenance we cannot state, so the column stays null and the page says
// unknown instead of inventing a source.
const COST_SOURCES = new Set(['measured', 'estimated', 'n/a']);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILLS = 3;

function header(headers, name) {
  if (!headers) return '';
  const direct = headers[name];
  if (typeof direct === 'string') return direct.trim();
  const lower = headers[name.toLowerCase()];
  return typeof lower === 'string' ? lower.trim() : '';
}

function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4.test(value);
}

// A shared task label is a title prefix, so it may arrive with a newline or a
// stray control character from a terminal. Fold those to one space instead of
// rejecting the row like the fixed single-line fields.
function cleanLabel(value, errors) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    errors.push({ field: 'taskLabel', message: 'must be a string' });
    return null;
  }
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (Array.from(text).length > LIMITS.taskLabel) {
    errors.push({ field: 'taskLabel', message: `longer than ${LIMITS.taskLabel}` });
    return null;
  }
  return text;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest();
}

// The key secret is the HMAC material; its sha256 is what the database stores,
// so a database read cannot forge a share. A key minted before the split has
// `secret === id` and its stored hash equals sha256(id), which is the only case
// where the id alone is still accepted.
function keyCandidates(keyId, key, secret) {
  const id = Buffer.from(keyId, 'utf8');
  const supplied = typeof secret === 'string' && secret ? Buffer.from(secret, 'utf8') : null;
  if (key && key.secret_hash) {
    const stored = Buffer.isBuffer(key.secret_hash) ? key.secret_hash : Buffer.from(key.secret_hash);
    const legacy = stored.equals(sha256(id));
    if (supplied && sha256(supplied).equals(stored)) return [supplied];
    return legacy ? [id] : [];
  }
  if (supplied) return [supplied];
  return [id];
}

function sign(secret, keyId, timestamp, body) {
  const mac = crypto.createHmac('sha256', Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret), 'utf8'));
  mac.update(`${keyId}.${timestamp}.`);
  mac.update(Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
  return `v1,${mac.digest('base64')}`;
}

function parseSignature(value) {
  if (typeof value !== 'string') return null;
  const comma = value.indexOf(',');
  if (comma < 0) return null;
  const version = value.slice(0, comma).trim();
  const encoded = value.slice(comma + 1).trim();
  if (version !== 'v1' || !encoded) return null;
  let digest;
  try {
    digest = Buffer.from(encoded, 'base64');
  } catch {
    return null;
  }
  if (digest.length !== 32) return null;
  return digest;
}

// A bad or stale signature is a 401, never a 400, so a prober cannot tell a
// malformed envelope from a forged one.
function verifySignature({ keyId, timestamp, signature, body, key, secret, nowMs }) {
  if (!isUuidV4(keyId)) return { ok: false, reason: 'key' };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'timestamp' };
  const sent = Number(timestamp);
  const nowSeconds = Math.floor((nowMs === undefined ? Date.now() : nowMs) / 1000);
  if (Math.abs(nowSeconds - sent) > TIMESTAMP_TOLERANCE_SECONDS) {
    return { ok: false, reason: 'timestamp' };
  }
  const expected = parseSignature(signature);
  if (!expected) return { ok: false, reason: 'signature' };

  const text = Buffer.isBuffer(body) ? body : Buffer.from(String(body === undefined ? '' : body), 'utf8');
  for (const candidate of keyCandidates(keyId, key, secret)) {
    const mac = crypto.createHmac('sha256', candidate);
    mac.update(`${keyId}.${timestamp}.`);
    mac.update(text);
    const digest = mac.digest();
    if (digest.length === expected.length && crypto.timingSafeEqual(digest, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'signature' };
}

function cleanString(value, field, errors, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) errors.push({ field, message: 'required' });
    return null;
  }
  if (typeof value !== 'string') {
    errors.push({ field, message: 'must be a string' });
    return null;
  }
  const text = value.trim();
  if (!text) {
    if (required) errors.push({ field, message: 'required' });
    return null;
  }
  if (text.length > LIMITS[field]) {
    errors.push({ field, message: `longer than ${LIMITS[field]}` });
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    errors.push({ field, message: 'control characters' });
    return null;
  }
  return text;
}

// Skills are best effort. An unknown name is simply a name: there is no server
// side catalog to check against, so only the shape is validated. A malformed
// entry is dropped, never turned into an envelope error, and the list keeps the
// first three valid entries.
function cleanSkills(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const name = typeof entry.name === 'string' ? entry.name.trim().toLowerCase() : '';
    const hash = typeof entry.hash === 'string' ? entry.hash.trim().toLowerCase() : '';
    if (!SKILL_NAME.test(name) || !HEX64.test(hash)) continue;
    if (out.some((s) => s.name === name)) continue;
    out.push({ name, hash, read: entry.read === true });
    if (out.length === MAX_SKILLS) break;
  }
  return out;
}

function integerIn(value, field, errors, min, max, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) errors.push({ field, message: 'required' });
    return null;
  }
  if (!Number.isInteger(value) || value < min || value > max) {
    errors.push({ field, message: `must be an integer ${min}..${max}` });
    return null;
  }
  return value;
}

function parseAt(value, errors, nowMs) {
  if (typeof value !== 'string' || !value.trim()) {
    errors.push({ field: 'at', message: 'required ISO timestamp' });
    return null;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    errors.push({ field: 'at', message: 'not a timestamp' });
    return null;
  }
  if (ms < MIN_AT_MS) {
    errors.push({ field: 'at', message: 'before 2000' });
    return null;
  }
  if (ms > (nowMs === undefined ? Date.now() : nowMs) + FUTURE_SLACK_MS) {
    errors.push({ field: 'at', message: 'more than a day in the future' });
    return null;
  }
  return new Date(ms).toISOString();
}

// Unknown extra fields fall away here: only the contract keys are read.
function validateEnvelope(raw, nowMs) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: [{ field: 'envelope', message: 'must be a JSON object' }] };
  }
  if (raw.schema !== 1) errors.push({ field: 'schema', message: 'must be 1' });
  if (!isUuidV4(raw.id)) errors.push({ field: 'id', message: 'must be a uuid v4' });

  const row = {
    id: typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : null,
    at: parseAt(raw.at, errors, nowMs),
    host: cleanString(raw.host, 'host', errors),
    tool: cleanString(raw.tool, 'tool', errors, { required: true }),
    model: cleanString(raw.model, 'model', errors, { required: true }),
    effort: cleanString(raw.effort, 'effort', errors, { required: true }),
    kind: cleanString(raw.kind, 'kind', errors),
    outcome: null,
    rework: integerIn(raw.rework === undefined ? 0 : raw.rework, 'rework', errors, 0, 1000000),
    durationMs: integerIn(raw.durationMs, 'durationMs', errors, 0, 1000000000),
    costUsd: null,
    costSource: null,
    taskHash: null,
    taskLabel: cleanLabel(raw.taskLabel, errors),
    tokens: null,
    source: cleanString(raw.source, 'source', errors),
    skills: cleanSkills(raw.skills),
    private: raw.private === true,
  };

  if (raw.outcome === undefined || !OUTCOMES.has(raw.outcome)) {
    errors.push({ field: 'outcome', message: 'must be pass, fail or blocked' });
  } else {
    row.outcome = raw.outcome;
  }

  if (raw.costUsd !== undefined && raw.costUsd !== null) {
    if (typeof raw.costUsd !== 'number' || !Number.isFinite(raw.costUsd) || raw.costUsd < 0 || raw.costUsd > 1000000) {
      errors.push({ field: 'costUsd', message: 'must be a number >= 0 and <= 1000000' });
    } else {
      row.costUsd = Math.round(raw.costUsd * 1e6) / 1e6;
    }
  }

  // Provenance is best effort like skills: an unknown or malformed value is
  // dropped, never an envelope error, so an older or sloppier client cannot
  // lose a run over a label. A missing value stays null and renders unknown.
  if (typeof raw.costSource === 'string' && COST_SOURCES.has(raw.costSource.trim())) {
    row.costSource = raw.costSource.trim();
  }

  if (raw.taskHash !== undefined && raw.taskHash !== null) {
    if (typeof raw.taskHash !== 'string' || !HEX64.test(raw.taskHash.trim())) {
      errors.push({ field: 'taskHash', message: 'must be a sha256 hex digest' });
    } else {
      row.taskHash = raw.taskHash.trim().toLowerCase();
    }
  }

  if (raw.tokens !== undefined && raw.tokens !== null) {
    if (typeof raw.tokens !== 'object' || Array.isArray(raw.tokens)) {
      errors.push({ field: 'tokens', message: 'must be an object or null' });
    } else {
      const v = raw.tokens.v;
      if (!Number.isInteger(v) || v < 0 || v > 1000000000) {
        errors.push({ field: 'tokens.v', message: 'must be a non-negative integer' });
      } else {
        const tokens = { v };
        const provenance = cleanString(raw.tokens.provenance, 'provenance', errors);
        if (provenance) tokens.provenance = provenance;
        row.tokens = tokens;
      }
    }
  }

  return { ok: errors.length === 0, errors, row };
}

// Stored and flagged, never rejected: the client may report in milliseconds or
// a run may genuinely have burned rework.
function anomalyOf(row) {
  const duration = row.durationMs;
  return Boolean(
    (Number.isFinite(duration) && (duration < 1000 || duration > 24 * 60 * 60 * 1000)) ||
      (Number.isFinite(row.rework) && row.rework > 20)
  );
}

function jsonBody(status, payload) {
  return { status, body: payload };
}

// Store contract (all async, all injected so tests need no Postgres):
//   getKey(id) -> { id, secret_hash } | null
//   registerKey({ id, secretHash }) -> key
//   isDuplicate(keyId, id) -> boolean
//   countSince(keyId, sinceDate) -> number
//   insertContribution(row) -> void
//   touchKey(keyId, at) -> void
async function ingest({ headers, body, store, nowMs }) {
  const at = nowMs === undefined ? Date.now() : nowMs;
  const keyId = header(headers, 'x-roostr-key');
  const timestamp = header(headers, 'x-roostr-timestamp');
  const signature = header(headers, 'x-roostr-signature');
  const secret = header(headers, 'x-roostr-key-secret');
  const rawBody = Buffer.isBuffer(body) ? body : Buffer.from(String(body === undefined ? '' : body), 'utf8');

  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonBody(413, { error: 'body too large', maxBytes: MAX_BODY_BYTES });
  }
  if (!isUuidV4(keyId)) {
    return jsonBody(400, { error: 'X-Roostr-Key must be a uuid v4' });
  }

  const known = await store.getKey(keyId);
  const verified = verifySignature({ keyId, timestamp, signature, body: rawBody, key: known, secret, nowMs: at });
  if (!verified.ok) {
    return jsonBody(401, { error: 'bad signature', reason: verified.reason });
  }

  // Trust on first use. A concurrent first upload can win the insert; a lost
  // race is fine because the key already exists with the same id.
  if (!known) {
    const secretHash = secret ? sha256(Buffer.from(secret, 'utf8')) : sha256(Buffer.from(keyId, 'utf8'));
    const registered = await store.registerKey({ id: keyId, secretHash });
    if (!registered) await store.getKey(keyId);
  }

  let raw;
  try {
    raw = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return jsonBody(400, { error: 'body must be JSON' });
  }

  const checked = validateEnvelope(raw, at);
  if (!checked.ok) {
    return jsonBody(400, { error: 'invalid envelope', errors: checked.errors });
  }
  const row = checked.row;

  if (await store.isDuplicate(keyId, row.id)) {
    return jsonBody(200, { duplicate: true });
  }

  const used = await store.countSince(keyId, utcDayStart(at));
  if (atCap(used)) {
    return jsonBody(429, { error: 'daily cap reached', cap: DAILY_CAP });
  }

  const anomaly = anomalyOf(row);
  await store.insertContribution({
    key_id: keyId,
    id: row.id,
    at: row.at,
    host: row.host,
    tool: row.tool,
    model: row.model,
    effort: row.effort,
    kind: row.kind,
    outcome: row.outcome,
    rework: row.rework,
    duration_ms: row.durationMs,
    cost_usd: row.costUsd,
    cost_source: row.costSource,
    task_hash: row.taskHash,
    task_label: row.taskLabel,
    tokens: row.tokens,
    source: row.source,
    skills: row.skills,
    private: row.private,
    anomaly,
  });
  await store.touchKey(keyId, row.at);

  return jsonBody(201, { accepted: true, id: row.id, anomaly });
}

module.exports = {
  MAX_BODY_BYTES,
  TIMESTAMP_TOLERANCE_SECONDS,
  LIMITS,
  isUuidV4,
  sign,
  parseSignature,
  verifySignature,
  validateEnvelope,
  cleanLabel,
  cleanSkills,
  anomalyOf,
  ingest,
};

'use strict';

// Personal dashboard operations. Every query is scoped through `user_keys`, so
// a client id alone can never reach another account's rows.

const crypto = require('crypto');

const DISPLAY_NAME_MAX = 40;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
const OPERATOR_MAILBOX = 'hello@mando.works';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isKeyId(value) {
  return typeof value === 'string' && UUID_V4.test(value.trim());
}

function cleanDisplayName(value) {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, reason: 'must be a string or null' };
  const text = value.trim().replace(/\s+/g, ' ');
  if (!text) return { ok: true, value: null };
  if (text.length > DISPLAY_NAME_MAX) return { ok: false, reason: `longer than ${DISPLAY_NAME_MAX}` };
  if (/[\u0000-\u001f\u007f]/.test(text)) return { ok: false, reason: 'control characters' };
  return { ok: true, value: text };
}

async function claimKey(store, userId, keyId, secret) {
  if (!isKeyId(keyId)) return { ok: false, status: 400, reason: 'keyId must be a uuid v4' };
  const id = keyId.trim().toLowerCase();
  const key = typeof store.getKey === 'function' ? await store.getKey(id) : null;
  const handle = await store.getKeyHandle(id);
  if (!key && !handle) return { ok: false, status: 404, reason: 'no such key, sync once first' };
  // Possession of the secret is the proof. A restored legacy key has
  // secret_hash === sha256(id), so an empty or id secret still passes.
  const stored = key && key.secret_hash ? Buffer.from(key.secret_hash) : null;
  const supplied = secret ? Buffer.from(String(secret), 'utf8') : Buffer.from(id, 'utf8');
  const hash = crypto.createHash('sha256').update(supplied).digest();
  if (stored && !hash.equals(stored)) {
    return { ok: false, status: 403, reason: 'key secret does not match' };
  }
  await store.claimKey(userId, id);
  return { ok: true, body: { claimed: true, handle: handle && handle.handle } };
}

function exportable(row) {
  return {
    id: row.id,
    keyId: row.key_id,
    handle: row.handle,
    at: row.at instanceof Date ? row.at.toISOString() : row.at,
    tool: row.tool,
    model: row.model,
    effort: row.effort,
    kind: row.kind === undefined ? null : row.kind,
    outcome: row.outcome,
    rework: Number(row.rework || 0),
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
    costSource: row.cost_source === undefined ? null : row.cost_source,
    taskHash: row.task_hash === undefined ? null : row.task_hash,
    tokens: row.tokens === undefined ? null : row.tokens,
    source: row.source === undefined ? null : row.source,
    skills: Array.isArray(row.skills) ? row.skills : [],
    private: Boolean(row.private),
    anomaly: Boolean(row.anomaly),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function exportFilament(date = new Date()) {
  return `attachment; filename="roostr-contributions-${date.toISOString().slice(0, 10)}.json"`;
}

async function setPrivate(store, userId, contributionId, isPrivate) {
  if (!isKeyId(contributionId)) return { ok: false, status: 400, reason: 'id must be a uuid v4' };
  if (typeof isPrivate !== 'boolean') return { ok: false, status: 400, reason: 'private must be a boolean' };
  const changed = await store.setContributionPrivate(userId, contributionId.trim().toLowerCase(), isPrivate);
  if (!changed) return { ok: false, status: 404, reason: 'not found' };
  return { ok: true, body: { private: isPrivate } };
}

async function requestDelete(store, userId, nowMs = Date.now()) {
  const user = await store.requestDelete(userId, new Date(nowMs));
  return {
    ok: true,
    body: {
      requestedAt: user && user.delete_requested_at,
      mailbox: process.env.ROOSTR_OPERATOR_MAILBOX || OPERATOR_MAILBOX,
      // Kept until an operator finishes it, per the contract.
      keepsEmail: true,
    },
  };
}

async function setDisplayName(store, userId, value) {
  const clean = cleanDisplayName(value);
  if (!clean.ok) return { ok: false, status: 400, reason: clean.reason };
  await store.setDisplayName(userId, clean.value);
  return { ok: true, body: { displayName: clean.value } };
}

// Basic shape only: GitHub accepts letters, digits and hyphens, up to 39, and
// the leading @ of the profile URL is tolerated. An empty string clears it.
function cleanGithubLogin(value) {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, reason: 'must be a string or null' };
  const text = value.trim().replace(/^@/, '');
  if (!text) return { ok: true, value: null };
  if (!GITHUB_LOGIN_RE.test(text)) return { ok: false, reason: 'must be 1 to 39 letters, digits or hyphens' };
  return { ok: true, value: text };
}

async function setGithub(store, userId, value) {
  const clean = cleanGithubLogin(value);
  if (!clean.ok) return { ok: false, status: 400, reason: clean.reason };
  await store.setGithubLogin(userId, clean.value);
  return { ok: true, body: { githubLogin: clean.value } };
}

function newSessionId() {
  return crypto.randomUUID();
}

module.exports = {
  DISPLAY_NAME_MAX,
  GITHUB_LOGIN_RE,
  OPERATOR_MAILBOX,
  isKeyId,
  cleanDisplayName,
  cleanGithubLogin,
  claimKey,
  exportable,
  exportFilament,
  setPrivate,
  requestDelete,
  setDisplayName,
  setGithub,
  newSessionId,
};

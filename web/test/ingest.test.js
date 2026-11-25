'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');

const {
  MAX_BODY_BYTES,
  sign,
  parseSignature,
  verifySignature,
  validateEnvelope,
  anomalyOf,
  ingest,
} = require('../lib/ingest');
const { DAILY_CAP } = require('../lib/caps');

const KEY = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const OTHER_KEY = '9c8b7a65-4321-4fed-8cba-0987654321fe';
const NOW = Date.parse('2026-11-25T12:00:00.000Z');

function envelope(overrides = {}) {
  return {
    schema: 1,
    id: '11111111-2222-4333-8444-555555555555',
    at: '2026-11-25T11:30:00.000Z',
    host: 'ovh',
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    effort: 'low',
    kind: 'feature',
    outcome: 'pass',
    rework: 0,
    durationMs: 120000,
    costUsd: 0.04,
    taskHash: 'a'.repeat(64),
    tokens: { v: 1234, provenance: 'reported' },
    source: 'roostr/0.0.0',
    ...overrides,
  };
}

function createStore() {
  const keys = new Map();
  const rows = [];
  const counts = [];
  return {
    keys,
    rows,
    counts,
    async getKey(id) {
      return keys.get(id) || null;
    },
    async registerKey({ id, secretHash }) {
      if (keys.has(id)) return null;
      const key = { id, secret_hash: secretHash, handle: 'testhand-l3', verified: false };
      keys.set(id, key);
      return key;
    },
    async isDuplicate(keyId, id) {
      return rows.some((row) => row.key_id === keyId && row.id === id);
    },
    async countSince(keyId, since) {
      counts.push({ keyId, since });
      return rows.filter((row) => row.key_id === keyId).length;
    },
    async insertContribution(row) {
      rows.push(row);
    },
    async touchKey() {},
  };
}

function request({ keyId = KEY, timestamp = Math.floor(NOW / 1000), signature, body, nowMs = NOW } = {}) {
  const text = body === undefined ? JSON.stringify(envelope()) : body;
  return {
    nowMs,
    input: {
      headers: {
        'x-roostr-key': keyId,
        'x-roostr-timestamp': String(timestamp),
        'x-roostr-signature': signature === undefined ? sign(keyId, keyId, timestamp, text) : signature,
      },
      body: Buffer.from(text, 'utf8'),
      store: null,
    },
  };
}

async function send(store, options = {}) {
  const { input, nowMs } = request(options);
  return ingest({ ...input, store, nowMs });
}

test('accepts a valid signed envelope and stores it', async () => {
  const store = createStore();
  const result = await send(store);
  assert.equal(result.status, 201);
  assert.equal(result.body.accepted, true);
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].anomaly, false);
  assert.equal(store.rows[0].outcome, 'pass');
  assert.deepEqual([...store.keys.keys()], [KEY]);
});

test('a repeat is a 200 duplicate and is not counted', async () => {
  const store = createStore();
  await send(store);
  const result = await send(store);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { duplicate: true });
  assert.equal(store.rows.length, 1);
});

test('rejects a bad signature with 401', async () => {
  const store = createStore();
  const result = await send(store, { signature: `v1,${Buffer.alloc(32, 7).toString('base64')}` });
  assert.equal(result.status, 401);
  assert.equal(store.rows.length, 0);
});

test('rejects a malformed or missing signature with 401', async () => {
  const store = createStore();
  for (const signature of ['', 'v2,abc', 'nope', 'v1,']) {
    const result = await send(store, { signature });
    assert.equal(result.status, 401);
  }
});

test('accepts inside the five minute window and rejects outside it', async () => {
  const store = createStore();
  const inside = await send(store, { timestamp: Math.floor(NOW / 1000) - 299 });
  assert.equal(inside.status, 201);
  const stale = await send(store, { timestamp: Math.floor(NOW / 1000) - 301 });
  assert.equal(stale.status, 401);
  const future = await send(store, { timestamp: Math.floor(NOW / 1000) + 301 });
  assert.equal(future.status, 401);
});

test('a bad signature never registers the key', async () => {
  const store = createStore();
  await send(store, { signature: 'v1,' });
  assert.equal(store.keys.size, 0);
});

test('a legacy key (hash of id) still verifies with the id', async () => {
  const store = createStore();
  const secretHash = require('node:crypto').createHash('sha256').update(KEY).digest();
  store.keys.set(KEY, { id: KEY, secret_hash: secretHash, handle: 'testhand-l3' });
  const body = JSON.stringify(envelope());
  const timestamp = Math.floor(NOW / 1000);
  const signature = sign(KEY, KEY, timestamp, body);
  const result = await ingest({
    headers: {
      'x-roostr-key': KEY,
      'x-roostr-timestamp': String(timestamp),
      'x-roostr-signature': signature,
    },
    body: Buffer.from(body),
    store,
    nowMs: NOW,
  });
  assert.equal(result.status, 201);
});

test('a random key secret is the signing material and the id alone fails', async () => {
  const store = createStore();
  const secret = 'a'.repeat(64);
  const secretHash = require('node:crypto').createHash('sha256').update(secret).digest();
  store.keys.set(KEY, { id: KEY, secret_hash: secretHash });
  const body = JSON.stringify(envelope());
  const timestamp = Math.floor(NOW / 1000);
  const good = await ingest({
    headers: {
      'x-roostr-key': KEY,
      'x-roostr-key-secret': secret,
      'x-roostr-timestamp': String(timestamp),
      'x-roostr-signature': sign(secret, KEY, timestamp, body),
    },
    body: Buffer.from(body), store, nowMs: NOW,
  });
  assert.equal(good.status, 201);
  const idOnly = await ingest({
    headers: {
      'x-roostr-key': OTHER_KEY,
      'x-roostr-timestamp': String(timestamp),
      'x-roostr-signature': sign(OTHER_KEY, OTHER_KEY, timestamp, body),
    },
    body: Buffer.from(body), store, nowMs: NOW,
  });
  assert.equal(idOnly.status, 201);

  const bad = await ingest({
    headers: {
      'x-roostr-key': KEY,
      'x-roostr-timestamp': String(timestamp),
      'x-roostr-signature': sign(KEY, KEY, timestamp, body),
    },
    body: Buffer.from(body), store, nowMs: NOW,
  });
  assert.equal(bad.status, 401);
});

test('rejects a key that is not a uuid v4', async () => {
  const store = createStore();
  const result = await send(store, { keyId: 'not-a-uuid' });
  assert.equal(result.status, 400);
});

test('rejects a body over the size cap with 413', async () => {
  const store = createStore();
  const big = 'x'.repeat(MAX_BODY_BYTES + 10);
  const timestamp = Math.floor(NOW / 1000);
  const result = await ingest({
    headers: {
      'x-roostr-key': KEY,
      'x-roostr-timestamp': String(timestamp),
      'x-roostr-signature': sign(KEY, KEY, timestamp, big),
    },
    body: Buffer.from(big),
    store,
    nowMs: NOW,
  });
  assert.equal(result.status, 413);
});

test('envelope validation names every bad field', async () => {
  const result = validateEnvelope(
    envelope({ schema: 2, id: 'nope', at: 'never', outcome: 'maybe', tool: '' }),
    NOW
  );
  assert.equal(result.ok, false);
  const fields = result.errors.map((e) => e.field);
  for (const field of ['schema', 'id', 'at', 'outcome', 'tool']) assert.ok(fields.includes(field), field);
});

test('oversized strings and control characters are rejected', async () => {
  const long = validateEnvelope(envelope({ model: 'm'.repeat(161) }), NOW);
  assert.equal(long.ok, false);
  assert.equal(long.errors[0].field, 'model');
  const control = validateEnvelope(envelope({ host: 'ovh\nroot' }), NOW);
  assert.equal(control.ok, false);
  assert.equal(control.errors[0].field, 'host');
});

test('unknown extra fields are ignored', async () => {
  const result = validateEnvelope(envelope({ prompt: 'secret text', diff: '+++', extra: { deep: true } }), NOW);
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result.row, 'prompt'), false);
  assert.equal(Object.hasOwn(result.row, 'extra'), false);
});

test('cost, tokens and task hash are validated', async () => {
  const badCost = validateEnvelope(envelope({ costUsd: -1 }), NOW);
  assert.equal(badCost.ok, false);
  const badHash = validateEnvelope(envelope({ taskHash: 'xyz' }), NOW);
  assert.equal(badHash.ok, false);
  const badTokens = validateEnvelope(envelope({ tokens: { v: 'many' } }), NOW);
  assert.equal(badTokens.ok, false);
  const noTokens = validateEnvelope(envelope({ tokens: null }), NOW);
  assert.equal(noTokens.ok, true);
  assert.equal(noTokens.row.tokens, null);
});

test('cost provenance is stored on insert when it is a known value', async () => {
  for (const source of ['measured', 'estimated', 'n/a']) {
    const store = createStore();
    const result = await send(store, { body: JSON.stringify(envelope({ id: crypto.randomUUID(), costSource: source })) });
    assert.equal(result.status, 201, source);
    assert.equal(store.rows[0].cost_source, source);
  }

  const store = createStore();
  const padded = await send(store, { body: JSON.stringify(envelope({ id: crypto.randomUUID(), costSource: '  measured  ' })) });
  assert.equal(padded.status, 201);
  assert.equal(store.rows[0].cost_source, 'measured');
});

test('an unknown or malformed cost provenance is dropped, never a rejection', async () => {
  for (const costSource of ['guessed', 'MEASURED', 42, null, {}, ['measured']]) {
    const store = createStore();
    const result = await send(store, { body: JSON.stringify(envelope({ id: crypto.randomUUID(), costSource })) });
    assert.equal(result.status, 201, String(costSource));
    assert.equal(store.rows[0].cost_source, null, String(costSource));
    assert.equal(result.body.accepted, true);
  }

  const missing = validateEnvelope(envelope(), NOW);
  assert.equal(missing.ok, true);
  assert.equal(missing.row.costSource, null);
});

test('skills are stored by name and hash and unknown names never reject', async () => {
  const store = createStore();
  const result = await send(store, {
    body: JSON.stringify(
      envelope({
        skills: [
          { name: 'never-seen-before', hash: 'd'.repeat(64), read: true },
          { name: 'Bad Name', hash: 'e'.repeat(64) },
          { name: 'no-hash' },
          { name: 'code-review', hash: 'f'.repeat(64), read: false },
        ],
      })
    ),
  });
  assert.equal(result.status, 201);
  assert.deepEqual(store.rows[0].skills, [
    { name: 'never-seen-before', hash: 'd'.repeat(64), read: true },
    { name: 'code-review', hash: 'f'.repeat(64), read: false },
  ]);
});

test('a bad skills value is dropped and the envelope still ingests', async () => {
  const result = validateEnvelope(envelope({ skills: 'nope' }), NOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.row.skills, []);
  const tooMany = validateEnvelope(
    envelope({
      skills: ['a', 'b', 'c', 'd'].map((n) => ({ name: `skill-${n}`, hash: 'a'.repeat(64) })),
    }),
    NOW
  );
  assert.equal(tooMany.row.skills.length, 3);
});

test('duration and rework bounds set the anomaly flag', async () => {
  assert.equal(anomalyOf({ durationMs: 999, rework: 0 }), true);
  assert.equal(anomalyOf({ durationMs: 1000, rework: 0 }), false);
  assert.equal(anomalyOf({ durationMs: 24 * 60 * 60 * 1000, rework: 0 }), false);
  assert.equal(anomalyOf({ durationMs: 24 * 60 * 60 * 1000 + 1, rework: 0 }), true);
  assert.equal(anomalyOf({ durationMs: 5000, rework: 21 }), true);
  assert.equal(anomalyOf({ durationMs: 5000, rework: 20 }), false);
});

test('an anomalous row is stored and flagged, never rejected', async () => {
  const store = createStore();
  const result = await send(store, { body: JSON.stringify(envelope({ durationMs: 10, rework: 25 })) });
  assert.equal(result.status, 201);
  assert.equal(result.body.anomaly, true);
  assert.equal(store.rows[0].anomaly, true);
});

test('the daily cap answers 429 and counts from UTC midnight', async () => {
  const store = createStore();
  for (let i = 0; i < DAILY_CAP; i += 1) store.rows.push({ key_id: KEY, id: `filler-${i}` });
  const result = await send(store);
  assert.equal(result.status, 429);
  assert.equal(result.body.cap, DAILY_CAP);
  assert.equal(store.rows.length, DAILY_CAP);
  assert.equal(store.counts[0].since.toISOString(), '2026-11-25T00:00:00.000Z');
});

test('a duplicate at the cap is still a 200 duplicate', async () => {
  const store = createStore();
  for (let i = 0; i < DAILY_CAP; i += 1) store.rows.push({ key_id: KEY, id: `filler-${i}` });
  store.rows.push({ key_id: KEY, id: envelope().id });
  const result = await send(store);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { duplicate: true });
});

test('the cap is per key', async () => {
  const store = createStore();
  for (let i = 0; i < DAILY_CAP; i += 1) store.rows.push({ key_id: OTHER_KEY, id: `filler-${i}` });
  const result = await send(store);
  assert.equal(result.status, 201);
});

test('parseSignature round-trips the header format', () => {
  const digest = Buffer.alloc(32, 3);
  const parsed = parseSignature(`v1,${digest.toString('base64')}`);
  assert.deepEqual(parsed, digest);
  assert.equal(parseSignature('v1,short'), null);
});

test('verifySignature reports the failing part', () => {
  const body = Buffer.from('{}');
  assert.equal(verifySignature({ keyId: 'x', timestamp: '1', signature: '', body }).reason, 'key');
  assert.equal(verifySignature({ keyId: KEY, timestamp: 'abc', signature: '', body }).reason, 'timestamp');
  assert.equal(verifySignature({ keyId: KEY, timestamp: String(NOW / 1000), signature: '', body, nowMs: NOW }).reason, 'signature');
});

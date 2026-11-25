'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('crypto');

const limits = require('../lib/limits');
const responseCache = require('../lib/cache');
const auth = require('../lib/auth');
const session = require('../lib/session');
const { createServer, POOL_MAX } = require('../server');

const SECRET = Buffer.from('limits-test-secret-not-for-production', 'utf8');
const CACHE_CONTROL = 'public, max-age=15, stale-while-revalidate=30';

function clock(start = Date.UTC(2026, 10, 25, 12, 0, 0)) {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
  };
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function fakeStore({ user = null } = {}) {
  const calls = { leaderboard: 0, getSessionUser: 0 };
  return {
    calls,
    async leaderboard() {
      calls.leaderboard += 1;
      return [];
    },
    async getSessionUser() {
      calls.getSessionUser += 1;
      return user;
    },
    async getKey() {
      return null;
    },
    async listContributions() {
      return [];
    },
    async health() {
      return true;
    },
    async userTotals() {
      return { runs: 0, first_try_pass: 0, verified_runs: 0, anomaly_runs: 0, total_cost_usd: 0 };
    },
    async userBreakdown() {
      return [];
    },
    async recentContributions() {
      return [];
    },
    async claimedKeys() {
      return [];
    },
  };
}

function recordingLimiter() {
  const seen = [];
  return {
    seen,
    consume(key, rule, nowMs) {
      seen.push({ key, rule, nowMs });
      return { ok: true };
    },
  };
}

async function get(port, path, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test('a bucket serves the whole burst, then refuses with a retry hint', () => {
  const c = clock();
  const limiter = limits.createLimiter({ now: c.now });
  for (let i = 0; i < limits.ANON.burst; i += 1) {
    assert.equal(limiter.consume('ip:203.0.113.9', limits.ANON).ok, true);
  }
  const refused = limiter.consume('ip:203.0.113.9', limits.ANON);
  assert.equal(refused.ok, false);
  assert.ok(refused.retryAfter >= 1);
});

test('refill is proportional to the elapsed time, not a reset', () => {
  const c = clock();
  const limiter = limits.createLimiter({ now: c.now });
  for (let i = 0; i < limits.ANON.burst; i += 1) limiter.consume('ip:a', limits.ANON);
  c.advance(500); // exactly one token at two per second
  assert.equal(limiter.consume('ip:a', limits.ANON).ok, true);
  assert.equal(limiter.consume('ip:a', limits.ANON).ok, false);
});

test('an idle bucket is swept after fifteen minutes', () => {
  const c = clock();
  const limiter = limits.createLimiter({ now: c.now });
  limiter.consume('ip:a', limits.ANON);
  limiter.consume('ip:b', limits.ANON);
  c.advance(limits.IDLE_MS);
  limiter.sweep(c.now());
  assert.equal(limiter.buckets.size, 0);
});

test('the IP is the first forwarded hop, trimmed, with the socket as fallback', () => {
  assert.equal(
    limits.clientIp({ headers: { 'x-forwarded-for': '  203.0.113.9 , 10.0.0.1 ' }, socket: { remoteAddress: '10.1.1.1' } }),
    '203.0.113.9'
  );
  assert.equal(limits.clientIp({ headers: {}, socket: { remoteAddress: '10.1.1.1' } }), '10.1.1.1');
  assert.equal(limits.clientIp({ headers: {} }), 'unknown');
});

test('a spent anonymous bucket answers 429 with Retry-After and a JSON error', async () => {
  const limiter = limits.createLimiter();
  const server = createServer({ store: fakeStore(), limiter });
  const port = await once(server);
  try {
    for (let i = 0; i < limits.ANON.burst; i += 1) limiter.consume('ip:203.0.113.9', limits.ANON);
    const res = await get(port, '/api/leaderboard', { 'x-forwarded-for': '203.0.113.9' });
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) >= 1);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(JSON.parse(res.text).error, 'rate limited');
  } finally {
    server.close();
  }
});

test('signed-in callers draw on the user bucket and anonymous callers on the IP bucket', async () => {
  const userId = crypto.randomUUID();
  const user = { id: userId, handle: 'limits' };
  const store = fakeStore({ user });
  const limiter = recordingLimiter();
  const server = createServer({ store, sessionSecret: SECRET, limiter });
  const port = await once(server);
  const cookie = `roostr_user=${session.signSessionId(SECRET, userId)}`;
  try {
    assert.equal((await get(port, '/api/leaderboard', { cookie })).status, 200);
    assert.equal((await get(port, '/api/leaderboard')).status, 200);
    assert.deepEqual(limiter.seen.map((entry) => entry.rule), [limits.USER, limits.ANON]);
    assert.equal(limiter.seen[0].key, `user:${userId}`);
    assert.match(limiter.seen[1].key, /^ip:/);
  } finally {
    server.close();
  }
});

test('the contribution endpoint is limited per key, not per IP', async () => {
  const limiter = recordingLimiter();
  const server = createServer({ store: fakeStore(), limiter });
  const port = await once(server);
  const keyId = crypto.randomUUID();
  try {
    await fetch(`http://127.0.0.1:${port}/api/contribute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-roostr-key': keyId, 'x-forwarded-for': '203.0.113.9' },
      body: '{}',
    });
    assert.equal(limiter.seen.length, 1);
    assert.equal(limiter.seen[0].key, `key:${keyId}`);
    assert.equal(limiter.seen[0].rule, limits.CONTRIBUTE);
  } finally {
    server.close();
  }
});

test('a cache hit costs no store call and a different query is a different key', async () => {
  const store = fakeStore();
  const server = createServer({ store });
  const port = await once(server);
  try {
    const first = await get(port, '/api/leaderboard');
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), CACHE_CONTROL);

    const second = await get(port, '/api/leaderboard');
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('cache-control'), CACHE_CONTROL);
    assert.equal(store.calls.leaderboard, 1);

    const other = await get(port, '/api/leaderboard?effort=low');
    assert.equal(other.status, 200);
    assert.equal(store.calls.leaderboard, 2);
  } finally {
    server.close();
  }
});

test('auth and user pages stay uncached', async () => {
  const userId = crypto.randomUUID();
  const store = fakeStore({ user: { id: userId, handle: 'limits' } });
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  const cookie = `roostr_user=${session.signSessionId(SECRET, userId)}`;
  try {
    for (let i = 0; i < 2; i += 1) {
      const res = await get(port, '/user/', { cookie });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    assert.equal(store.calls.getSessionUser, 4); // limiter resolve plus the route, twice
  } finally {
    server.close();
  }
});

test('the cache serves fresh, then stale, then misses after the stale window', () => {
  const c = clock();
  const cache = responseCache.createCache({ now: c.now });
  const value = { status: 200, headers: {}, body: Buffer.from('x') };
  cache.write('/p?a=1', value);
  assert.equal(cache.read('/p?a=1').state, 'fresh');
  assert.equal(cache.read('/p?a=2').state, 'miss');
  c.advance(responseCache.TTL_MS + 1);
  assert.equal(cache.read('/p?a=1').state, 'stale');
  c.advance(responseCache.STALE_MS + 1);
  assert.equal(cache.read('/p?a=1').state, 'miss');
});

test('the cache holds a bounded number of entries', () => {
  const c = clock();
  const cache = responseCache.createCache({ now: c.now });
  const value = { status: 200, headers: {}, body: Buffer.from('x') };
  for (let i = 0; i < responseCache.MAX_ENTRIES; i += 1) {
    c.advance(1);
    cache.write(`/p?i=${i}`, value);
  }
  assert.equal(cache.entries.size, responseCache.MAX_ENTRIES);
  cache.write('/p?new', value);
  assert.equal(cache.entries.size, responseCache.MAX_ENTRIES);
  assert.equal(cache.read('/p?i=0').state, 'miss');
});

test('the public host beats the request host and RP_ID is the fallback', () => {
  const req = { headers: { host: 'evil.example', 'x-forwarded-proto': 'http' } };
  assert.equal(
    auth.originFrom(req, { ROOSTR_WEB_PUBLIC_HOST: 'roostr.example', ROOSTR_WEB_RP_ID: 'other.example' }),
    'https://roostr.example'
  );
  assert.equal(auth.originFrom(req, { ROOSTR_WEB_RP_ID: 'roostr.example' }), 'https://roostr.example');
  assert.equal(auth.originFrom(req, {}), 'http://evil.example');

  assert.equal(auth.rpFrom('evil.example:8970', undefined, { ROOSTR_WEB_PUBLIC_HOST: 'roostr.example' }), 'roostr.example');
  assert.equal(auth.rpFrom('evil.example:8970', undefined, {}), 'evil.example');
  assert.equal(auth.rpFrom('evil.example:8970', 'legacy.example', {}), 'legacy.example');
});

test('the pool concurrency stays at four', () => {
  assert.equal(POOL_MAX, 4);
});

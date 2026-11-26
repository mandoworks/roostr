'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('crypto');

const session = require('../lib/session');
const { createServer } = require('../server');

const SECRET = Buffer.from('board-test-secret', 'utf8');
const ROW_ID = '11111111-1111-4111-8111-111111111111';
const KEY_ONE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_TWO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeStore() {
  const users = new Map();
  const keys = new Map();
  const userKeys = new Set();
  const contributions = new Map();
  const sessions = new Map();
  let failing = false;

  function addUser(email) {
    const user = { id: crypto.randomUUID(), email, handle: 'user-handle', display_name: null };
    users.set(user.id, user);
    return user;
  }

  function addKey(id) {
    const key = { id, handle: `key-${id.slice(0, 4)}`, verified: false };
    keys.set(id, key);
    return key;
  }

  function owned(userId) {
    return new Set(
      [...userKeys].filter((v) => v.startsWith(`${userId}:`)).map((v) => v.split(':')[1])
    );
  }

  function addRow(keyId, id, fields = {}) {
    contributions.set(`${keyId}:${id}`, {
      id,
      key_id: keyId,
      at: new Date('2026-11-20T10:00:00.000Z'),
      tool: 'opencode',
      model: 'model-one',
      effort: 'low',
      kind: 'feature',
      outcome: 'pass',
      rework: 0,
      duration_ms: 65000,
      cost_usd: '0.100000',
      private: false,
      anomaly: false,
      ...fields,
    });
  }

  function ownRows(userId) {
    const set = owned(userId);
    return [...contributions.values()].filter((row) => set.has(row.key_id));
  }

  return {
    users,
    keys,
    userKeys,
    contributions,
    sessions,
    addUser,
    addKey,
    addRow,
    setFailing(value) {
      failing = true;
      return value;
    },
    async getUser(id) {
      return users.get(id) || null;
    },
    async createSession({ id, userId, expiresAt }) {
      sessions.set(id, { userId, expiresAt });
    },
    async getSessionUser(id, now) {
      const row = sessions.get(id);
      if (!row || row.expiresAt <= now) return null;
      return users.get(row.userId) || null;
    },
    async deleteSession(id) {
      sessions.delete(id);
    },
    async claimKey(userId, keyId) {
      userKeys.add(`${userId}:${keyId}`);
      const key = keys.get(keyId);
      if (key) key.verified = true;
    },
    async getKeyHandle(keyId) {
      return keys.get(keyId) || null;
    },
    async claimedKeys(userId) {
      return [...owned(userId)].map((id) => keys.get(id)).filter(Boolean);
    },
    async userTotals(userId) {
      if (failing) throw new Error('api down');
      const rows = ownRows(userId);
      const verified = new Set([...owned(userId)].filter((id) => keys.get(id) && keys.get(id).verified));
      return {
        runs: rows.length,
        first_try_pass: rows.filter((r) => r.outcome === 'pass' && r.rework === 0).length,
        rework: rows.reduce((sum, r) => sum + r.rework, 0),
        spend_usd: rows.reduce((sum, r) => sum + Number(r.cost_usd || 0), 0),
        verified_runs: rows.filter((r) => verified.has(r.key_id)).length,
      };
    },
    async userBreakdown(userId) {
      if (failing) throw new Error('api down');
      const groups = new Map();
      for (const row of ownRows(userId)) {
        const key = `${row.tool}\u0000${row.model}\u0000${row.effort}`;
        const group = groups.get(key) || {
          tool: row.tool,
          model: row.model,
          effort: row.effort,
          runs: 0,
          first_try_pass: 0,
          spend_usd: 0,
          rework: 0,
        };
        group.runs += 1;
        if (row.outcome === 'pass' && row.rework === 0) group.first_try_pass += 1;
        group.spend_usd += Number(row.cost_usd || 0);
        group.rework += row.rework;
        groups.set(key, group);
      }
      return [...groups.values()].sort((a, b) => b.runs - a.runs);
    },
    async recentContributions(userId) {
      if (failing) throw new Error('api down');
      return ownRows(userId).sort((a, b) => b.at - a.at);
    },
    async setContributionPrivate(userId, contributionId, isPrivate) {
      const set = owned(userId);
      for (const row of contributions.values()) {
        if (row.id === contributionId && set.has(row.key_id)) {
          row.private = isPrivate;
          return true;
        }
      }
      return false;
    },
    async leaderboard() {
      return [
        {
          tool: 'opencode',
          model: 'public-model',
          effort: 'low',
          runs: 40,
          first_try_pass: 20,
          anomaly_runs: 0,
          cost_runs: 40,
          total_cost_usd: 2,
          verified_runs: 10,
          last_at: '2026-11-25T11:00:00.000Z',
        },
      ];
    },
    async filterOptions() {
      return { efforts: ['low'], tools: ['opencode'] };
    },
    async health() {
      return true;
    },
  };
}

async function signedInFor(store, user) {
  const id = crypto.randomUUID();
  await store.createSession({ id, userId: user.id, expiresAt: new Date(Date.now() + 60000) });
  return `roostr_user=${session.signSessionId(SECRET, id)}`;
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function req(port, path, { cookie = '', method = 'GET', body } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (method !== 'GET') {
    headers['x-roostr-csrf'] = '1';
    headers.origin = `http://127.0.0.1:${port}`;
    headers['content-type'] = 'application/json';
  }
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    redirect: 'manual',
    body: method === 'GET' ? undefined : JSON.stringify(body === undefined ? {} : body),
  });
}

function ownedStore() {
  const store = makeStore();
  const owner = store.addUser('owner@example.com');
  const other = store.addUser('other@example.com');
  store.addKey(KEY_ONE);
  store.addKey(KEY_TWO);
  return { store, owner, other };
}

test('signed out renders the email form, the script and the rate limit', async () => {
  const { store } = ownedStore();
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await req(port, '/user/');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('data-state="signed-out"'));
    assert.ok(html.includes('data-form="email"'));
    assert.ok(html.includes('Five links per hour per address.'));
    assert.ok(html.includes('/user/board.js'));
    assert.ok(html.includes('/user/board.css'));
    assert.ok(html.includes('href="/leaderboard"'));

    const bare = await req(port, '/user');
    assert.equal(bare.status, 302);
    assert.equal(bare.headers.get('location'), '/user/');
  } finally {
    server.close();
  }
});

test('signed in totals equal the fixture, never another account rows', async () => {
  const { store, owner, other } = ownedStore();
  await store.claimKey(owner.id, KEY_ONE);
  await store.claimKey(other.id, KEY_TWO);
  store.addRow(KEY_ONE, ROW_ID, { cost_usd: '0.100000' });
  store.addRow(KEY_ONE, '11111111-1111-4111-8111-111111111112', { cost_usd: '0.100000' });
  store.addRow(KEY_ONE, '11111111-1111-4111-8111-111111111113', {
    outcome: 'fail',
    rework: 2,
    cost_usd: '0.050000',
  });
  store.addRow(KEY_ONE, '11111111-1111-4111-8111-111111111114', {
    outcome: 'blocked',
    rework: 1,
    cost_usd: null,
  });
  store.addRow(KEY_TWO, '22222222-2222-4222-8222-222222222222', {
    model: 'foreign-model',
    cost_usd: '9.000000',
  });

  const cookie = await signedInFor(store, owner);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const html = await (await req(port, '/user/', { cookie })).text();
    assert.ok(html.includes('data-state="signed-in"'));
    assert.ok(html.includes('<dt>Runs</dt><dd>4</dd>'));
    assert.ok(html.includes('<dt>First-try pass rate</dt><dd>50.0%</dd>'));
    assert.ok(html.includes('<dt>Rework</dt><dd>3</dd>'));
    assert.ok(html.includes('<dt>Spend</dt><dd>$0.2500</dd>'));
    // The board only counts claimed keys, so a signed share would always read
    // 100 percent; the stat is dropped rather than shown as noise.
    assert.equal(html.includes('Verified share'), false);
    assert.equal(html.includes('100.0%'), false);
    assert.ok(html.includes('key-aaaa'));
    assert.equal(html.includes('foreign-model'), false);
    assert.equal(html.includes('$9.0000'), false);
  } finally {
    server.close();
  }
});

test('the empty state names both commands and links to settings', async () => {
  const { store, owner } = ownedStore();
  await store.claimKey(owner.id, KEY_ONE);
  const cookie = await signedInFor(store, owner);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const html = await (await req(port, '/user/', { cookie })).text();
    assert.ok(html.includes('roostr share status'));
    assert.ok(html.includes('roostr share sync'));
    assert.ok(html.includes('href="/user/settings"'));
    assert.ok(html.includes('data-empty'));
  } finally {
    server.close();
  }
});

test('the recent table is capped at 50 rows', async () => {
  const { store, owner } = ownedStore();
  await store.claimKey(owner.id, KEY_ONE);
  for (let i = 0; i < 55; i += 1) {
    store.addRow(KEY_ONE, `33333333-3333-4333-8333-3333333333${String(i).padStart(2, '0')}`, {
      model: `run-${String(i).padStart(2, '0')}`,
      at: new Date(Date.now() - i * 60000),
    });
  }
  const cookie = await signedInFor(store, owner);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const html = await (await req(port, '/user/', { cookie })).text();
    assert.equal((html.match(/<tr class="run/g) || []).length, 50);
    const recent = html.slice(html.indexOf('Last 50 runs'));
    assert.ok(recent.includes('run-49'));
    assert.equal(recent.includes('run-50'), false);
    assert.ok(html.includes('Last 50 runs'));
  } finally {
    server.close();
  }
});

test('the board toggles private through the existing route and only for owned rows', async () => {
  const { store, owner, other } = ownedStore();
  await store.claimKey(owner.id, KEY_ONE);
  store.addRow(KEY_ONE, ROW_ID, { private: true });
  const cookie = await signedInFor(store, owner);
  const cookieOther = await signedInFor(store, other);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const html = await (await req(port, '/user/', { cookie })).text();
    assert.ok(html.includes('data-action="private"'));
    assert.ok(html.includes('Make public'));

    const res = await req(port, `/api/user/contribution/${ROW_ID}/private`, {
      cookie,
      method: 'POST',
      body: { private: false },
    });
    assert.equal(res.status, 200);
    assert.equal(store.contributions.get(`${KEY_ONE}:${ROW_ID}`).private, false);

    const foreign = await req(port, `/api/user/contribution/${ROW_ID}/private`, {
      cookie: cookieOther,
      method: 'POST',
      body: { private: true },
    });
    assert.equal(foreign.status, 404);
  } finally {
    server.close();
  }
});

test('the root redirects to the public leaderboard', async () => {
  const { store } = ownedStore();
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await req(port, '/');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/leaderboard');
  } finally {
    server.close();
  }
});

test('the public leaderboard stays at /leaderboard with the beta banner', async () => {
  const { store } = ownedStore();
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await req(port, '/leaderboard');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Public leaderboard'));
    assert.ok(html.includes('Beta.'));
    assert.ok(html.includes('href="/user/settings"'));
    assert.ok(html.includes('action="/leaderboard"'));
    assert.ok(html.includes('href="/leaderboard"'));

    const slash = await req(port, '/leaderboard/');
    assert.equal(slash.status, 302);
    assert.equal(slash.headers.get('location'), '/leaderboard');
  } finally {
    server.close();
  }
});

test('dynamic values are escaped on the board', async () => {
  const { store, owner } = ownedStore();
  await store.claimKey(owner.id, KEY_ONE);
  store.addRow(KEY_ONE, ROW_ID, {
    model: '<script>alert(1)</script>',
    tool: 'a&b',
    effort: '"low"',
  });
  const cookie = await signedInFor(store, owner);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const html = await (await req(port, '/user/', { cookie })).text();
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('a&amp;b'));
    assert.ok(html.includes('&quot;low&quot;'));
    assert.equal(html.includes('<script>alert'), false);
  } finally {
    server.close();
  }
});

test('a failing query renders an inline error, not a blank page', async () => {
  const { store, owner } = ownedStore();
  await store.claimKey(owner.id, KEY_ONE);
  store.setFailing(true);
  const cookie = await signedInFor(store, owner);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await req(port, '/user/', { cookie });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('data-tone="bad"'));
    assert.ok(html.includes('Could not load your runs.'));
    assert.ok(html.includes('href="/leaderboard"'));
    assert.ok(html.includes('href="/user/settings"'));
  } finally {
    server.close();
  }
});

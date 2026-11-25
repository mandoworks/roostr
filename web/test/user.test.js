'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('crypto');

const session = require('../lib/session');
const { createServer } = require('../server');

const SECRET = Buffer.from('test-secret-not-for-production', 'utf8');
const ROW_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ROW = '22222222-2222-4222-8222-222222222222';

function makeStore() {
  const users = new Map();
  const keys = new Map();
  const userKeys = new Set();
  const contributions = new Map();
  const sessions = new Map();
  const deletes = [];

  function addUser(email) {
    const user = {
      id: crypto.randomUUID(),
      email,
      handle: 'abcd-efgh',
      display_name: null,
      delete_requested_at: null,
    };
    users.set(user.id, user);
    return user;
  }

  function addKey(id) {
    const key = { id, handle: `key-${id.slice(0, 4)}` };
    keys.set(id, key);
    return key;
  }

  function addRow(keyId, id, fields = {}) {
    contributions.set(`${keyId}:${id}`, {
      id,
      key_id: keyId,
      at: new Date('2026-11-20T10:00:00.000Z'),
      tool: 'opencode',
      model: 'm',
      effort: 'low',
      kind: 'feature',
      outcome: 'pass',
      rework: 0,
      duration_ms: 120000,
      cost_usd: '0.010000',
      task_hash: 'a'.repeat(64),
      tokens: { v: 10 },
      source: 'roostr/0.0.0',
      private: false,
      anomaly: false,
      created_at: new Date('2026-11-20T10:00:00.000Z'),
      ...fields,
    });
  }

  return {
    users,
    keys,
    userKeys,
    contributions,
    sessions,
    deletes,
    async getUserByEmail(email) {
      return [...users.values()].find((u) => u.email === email) || null;
    },
    async getUser(id) {
      return users.get(id) || null;
    },
    async createUser(email) {
      return addUser(email);
    },
    async countEmailRequests() {
      return 0;
    },
    async recordEmailRequest() {},
    async createMagicToken() {},
    async consumeMagicToken() {
      return null;
    },
    async listPasskeys(userId) {
      return [{ credential_id: `c-${userId}`, transports: null, counter: 0 }];
    },
    async getPasskey() {
      return null;
    },
    async insertPasskey() {},
    async updatePasskeyCounter() {},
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
    async getKeyHandle(keyId) {
      return keys.get(String(keyId).toLowerCase()) || null;
    },
    async claimKey(userId, keyId) {
      userKeys.add(`${userId}:${keyId}`);
      const key = keys.get(keyId);
      if (key) key.verified = true;
    },
    async listContributions(userId) {
      const owned = new Set(
        [...userKeys].filter((v) => v.startsWith(`${userId}:`)).map((v) => v.split(':')[1])
      );
      return [...contributions.values()]
        .filter((row) => owned.has(row.key_id))
        .sort((a, b) => b.at - a.at)
        .map((row) => ({ ...row, handle: keys.get(row.key_id).handle }));
    },
    async setContributionPrivate(userId, contributionId, isPrivate) {
      const owned = new Set(
        [...userKeys].filter((v) => v.startsWith(`${userId}:`)).map((v) => v.split(':')[1])
      );
      for (const row of contributions.values()) {
        if (row.id === contributionId && owned.has(row.key_id)) {
          row.private = isPrivate;
          return true;
        }
      }
      return false;
    },
    async requestDelete(userId, at) {
      const user = users.get(userId);
      if (!user.delete_requested_at) user.delete_requested_at = at;
      deletes.push({ userId, at });
      return user;
    },
    async setDisplayName(userId, name) {
      users.get(userId).display_name = name;
    },
    async health() {
      return true;
    },
  };
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function signedIn(store) {
  const user = [...store.users.values()][0];
  const id = crypto.randomUUID();
  await store.createSession({ id, userId: user.id, expiresAt: new Date(Date.now() + 60000) });
  return `roostr_user=${session.signSessionId(SECRET, id)}`;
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
    body: method === 'GET' ? undefined : JSON.stringify(body === undefined ? {} : body),
  });
}

test('claiming a key attaches it and verifies it; a shared key serves both users', async () => {
  const store = makeStore();
  const one = await store.createUser('one@example.com');
  const two = await store.createUser('two@example.com');
  addKeyShared(store, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const cookieOne = await signedInFor(store, one);
  const cookieTwo = await signedInFor(store, two);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const claim = await req(port, '/api/user/claim-key', {
      cookie: cookieOne,
      method: 'POST',
      body: { keyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    });
    assert.equal(claim.status, 200);
    assert.deepEqual(await claim.json(), { claimed: true, handle: 'key-aaaa' });
    assert.equal(store.keys.get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').verified, true);

    const again = await req(port, '/api/user/claim-key', {
      cookie: cookieTwo,
      method: 'POST',
      body: { keyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    });
    assert.equal(again.status, 200);

    const unknown = await req(port, '/api/user/claim-key', {
      cookie: cookieOne,
      method: 'POST',
      body: { keyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    });
    assert.equal(unknown.status, 404);

    const bad = await req(port, '/api/user/claim-key', {
      cookie: cookieOne,
      method: 'POST',
      body: { keyId: 'nope' },
    });
    assert.equal(bad.status, 400);
  } finally {
    server.close();
  }
});

function addKeyShared(store, id) {
  store.keys.set(id, { id, handle: `key-${id.slice(0, 4)}` });
}

async function signedInFor(store, user) {
  const id = crypto.randomUUID();
  await store.createSession({ id, userId: user.id, expiresAt: new Date(Date.now() + 60000) });
  return `roostr_user=${session.signSessionId(SECRET, id)}`;
}

test('contributions are scoped to the claimed keys of the session user', async () => {
  const store = makeStore();
  const one = await store.createUser('one@example.com');
  const two = await store.createUser('two@example.com');
  addKeyShared(store, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  addKeyShared(store, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  store.contributions.set('a', {});
  store.contributions.clear();
  store.contributions.set('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:' + ROW_ID, {
    id: ROW_ID,
    key_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    at: new Date(),
    tool: 'opencode',
    model: 'one',
    effort: 'low',
    kind: null,
    outcome: 'pass',
    rework: 0,
    duration_ms: 1000,
    cost_usd: null,
    task_hash: null,
    tokens: null,
    source: null,
    private: false,
    anomaly: false,
    created_at: new Date(),
  });
  store.contributions.set('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:' + OTHER_ROW, {
    id: OTHER_ROW,
    key_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    at: new Date(),
    tool: 'opencode',
    model: 'two',
    effort: 'low',
    kind: null,
    outcome: 'fail',
    rework: 0,
    duration_ms: 1000,
    cost_usd: null,
    task_hash: null,
    tokens: null,
    source: null,
    private: false,
    anomaly: false,
    created_at: new Date(),
  });
  await store.claimKey(one.id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  await store.claimKey(two.id, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

  const cookieOne = await signedInFor(store, one);
  const cookieTwo = await signedInFor(store, two);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const listOne = await (await req(port, '/api/user/contributions', { cookie: cookieOne })).json();
    assert.deepEqual(
      listOne.contributions.map((r) => r.model),
      ['one']
    );
    const listTwo = await (await req(port, '/api/user/contributions', { cookie: cookieTwo })).json();
    assert.deepEqual(
      listTwo.contributions.map((r) => r.model),
      ['two']
    );
  } finally {
    server.close();
  }
});

test('a private toggle only reaches owned rows', async () => {
  const store = makeStore();
  const one = await store.createUser('one@example.com');
  const two = await store.createUser('two@example.com');
  addKeyShared(store, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const row = {
    id: ROW_ID,
    key_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    at: new Date(),
    tool: 't',
    model: 'm',
    effort: 'low',
    kind: null,
    outcome: 'pass',
    rework: 0,
    duration_ms: 1,
    cost_usd: null,
    task_hash: null,
    tokens: null,
    source: null,
    private: false,
    anomaly: false,
    created_at: new Date(),
  };
  store.contributions.set('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:' + ROW_ID, row);
  await store.claimKey(one.id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const cookieOne = await signedInFor(store, one);
  const cookieTwo = await signedInFor(store, two);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const hidden = await req(port, `/api/user/contribution/${ROW_ID}/private`, {
      cookie: cookieOne,
      method: 'POST',
      body: { private: true },
    });
    assert.equal(hidden.status, 200);

    const foreign = await req(port, `/api/user/contribution/${ROW_ID}/private`, {
      cookie: cookieTwo,
      method: 'POST',
      body: { private: false },
    });
    assert.equal(foreign.status, 404);

    const loose = await req(port, `/api/user/contribution/${ROW_ID}/private`, {
      cookie: cookieOne,
      method: 'POST',
      body: { private: 'yes' },
    });
    assert.equal(loose.status, 400);
  } finally {
    server.close();
  }
});

test('the export is an attachment with the owned rows only', async () => {
  const store = makeStore();
  const one = await store.createUser('one@example.com');
  addKeyShared(store, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  await store.claimKey(one.id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  store.contributions.set('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:' + ROW_ID, {
    id: ROW_ID,
    key_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    at: new Date('2026-11-20T10:00:00.000Z'),
    tool: 'opencode',
    model: 'm',
    effort: 'low',
    kind: 'feature',
    outcome: 'pass',
    rework: 0,
    duration_ms: 120000,
    cost_usd: '0.010000',
    cost_source: 'measured',
    task_hash: 'a'.repeat(64),
    tokens: { v: 10 },
    source: 'roostr/0.0.0',
    private: true,
    anomaly: false,
    created_at: new Date('2026-11-20T10:00:00.000Z'),
  });
  store.foldedForUser = async () => [{ tool: 'opencode', model: 'm', effort: 'low', runs: 3, first_try_pass: 2, cost_sum: '0.02', first_at: '2023-01-01T00:00:00Z', last_at: '2023-02-01T00:00:00Z' }];
  const cookie = await signedInFor(store, one);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await req(port, '/api/user/export', { cookie });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="roostr-contributions-\d{4}-\d{2}-\d{2}\.json"$/);
    const body = await res.json();
    assert.equal(body.handle, 'abcd-efgh');
    assert.ok(Array.isArray(body.contributions));
    assert.equal(body.contributions.length, 1);
    const row = body.contributions[0];
    assert.equal(row.id, ROW_ID);
    assert.equal(row.keyId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    assert.equal(row.handle, 'key-aaaa');
    assert.equal(row.private, true);
    assert.equal(body.retention.days, 730);
    assert.match(body.retention.note, /folded/);
    assert.equal(body.folded.length, 1);
    assert.equal(body.folded[0].runs, 3);
    assert.equal(body.retention.days, 730);
    assert.match(body.retention.note, /folded/);
    assert.equal(body.folded.length, 1);
    assert.equal(body.folded[0].runs, 3);
    assert.equal(row.costUsd, 0.01);
    assert.equal(row.costSource, 'measured');
    assert.deepEqual(row.tokens, { v: 10 });
  } finally {
    server.close();
  }
});

test('a delete request records the time, keeps the email and names a mailbox', async () => {
  const store = makeStore();
  const one = await store.createUser('keep@example.com');
  const cookie = await signedInFor(store, one);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await req(port, '/api/user/delete', { cookie, method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.mailbox, 'hello@mando.works');
    assert.equal(body.keepsEmail, true);
    assert.ok(one.delete_requested_at);
    assert.equal(store.users.get(one.id).email, 'keep@example.com');
    assert.equal(store.deletes.length, 1);
  } finally {
    server.close();
  }
});

test('the display name is stored trimmed and escaped on the page', async () => {
  const store = makeStore();
  const one = await store.createUser('name@example.com');
  const cookie = await signedInFor(store, one);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const saved = await req(port, '/api/user/display-name', {
      cookie,
      method: 'POST',
      body: { displayName: '  Ann   <b> & "Co"  ' },
    });
    assert.equal(saved.status, 200);
    assert.equal(one.display_name, 'Ann <b> & "Co"');

    const page = await (await req(port, '/user/settings', { cookie })).text();
    assert.ok(page.includes('role="status"'));
    assert.ok(page.includes('value="Ann &lt;b&gt; &amp; &quot;Co&quot;"'));
    assert.ok(page.includes('Ann &lt;b&gt;'));

    const tooLong = await req(port, '/api/user/display-name', {
      cookie,
      method: 'POST',
      body: { displayName: 'x'.repeat(41) },
    });
    assert.equal(tooLong.status, 400);

    const cleared = await req(port, '/api/user/display-name', {
      cookie,
      method: 'POST',
      body: { displayName: '' },
    });
    assert.equal(cleared.status, 200);
    assert.equal(one.display_name, null);
  } finally {
    server.close();
  }
});

test('the dashboard renders the claim form, runs and the export link', async () => {
  const store = makeStore();
  const one = await store.createUser('dash@example.com');
  const cookie = await signedInFor(store, one);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await req(port, '/user/settings', { cookie });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('data-state="signed-in"'));
    assert.ok(html.includes('Claim a share key'));
    assert.ok(html.includes('href="/api/user/export"'));
    assert.ok(html.includes('Request deletion'));
    assert.ok(html.includes('/user/settings.js'));
    assert.ok(html.includes('/user/settings.css'));
    assert.equal((await fetch(`http://127.0.0.1:${port}/user/settings.js`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/user/settings.css`)).status, 200);
  } finally {
    server.close();
  }
});

test('the display-name cleaner collapses whitespace and refuses controls', () => {
  const clean = require('../lib/user').cleanDisplayName;
  assert.deepEqual(clean('  a \t b  '), { ok: true, value: 'a b' });
  assert.deepEqual(clean('   '), { ok: true, value: null });
  assert.deepEqual(clean(null), { ok: true, value: null });
  assert.equal(clean(42).ok, false);
  assert.equal(clean('x'.repeat(41)).ok, false);
});

test('claiming a random-secret key needs the matching secret', async () => {
  const store = makeStore();
  const userRow = await store.createUser('proof@example.com');
  const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  store.keys.set(id, {
    id,
    handle: 'key-bbbb',
    secret_hash: crypto.createHash('sha256').update('right-secret').digest(),
  });
  store.getKey = async (keyId) => store.keys.get(keyId) || null;
  const cookie = await signedInFor(store, userRow);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const wrong = await req(port, '/api/user/claim-key', {
      cookie, method: 'POST', body: { keyId: id, secret: 'wrong' },
    });
    assert.equal(wrong.status, 403);
    const right = await req(port, '/api/user/claim-key', {
      cookie, method: 'POST', body: { keyId: id, secret: 'right-secret' },
    });
    assert.equal(right.status, 200);
  } finally {
    server.close();
  }
});

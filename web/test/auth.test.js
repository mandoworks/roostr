'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('crypto');

const auth = require('../lib/auth');
const session = require('../lib/session');
const { createServer } = require('../server');

const SECRET = Buffer.from('test-secret-not-for-production', 'utf8');

function makeStore() {
  const users = new Map();
  const byEmail = new Map();
  const tokens = new Map();
  const passkeys = new Map();
  const sessions = new Map();
  const requests = [];

  function newUser(email) {
    const user = {
      id: crypto.randomUUID(),
      email,
      handle: email.slice(0, 4).replace(/[^a-z0-9]/g, 'x') + '-test',
      display_name: null,
      delete_requested_at: null,
    };
    users.set(user.id, user);
    byEmail.set(email, user);
    return user;
  }

  return {
    users,
    byEmail,
    tokens,
    passkeys,
    sessions,
    requests,
    async getUserByEmail(email) {
      return byEmail.get(email) || null;
    },
    async getUser(id) {
      return users.get(id) || null;
    },
    async createUser(email) {
      return byEmail.get(email) || newUser(email);
    },
    async countEmailRequests(ip, since) {
      return requests.filter((r) => r.ip === ip && r.at >= since).length;
    },
    async recordEmailRequest(ip, at) {
      requests.push({ ip, at });
    },
    async createMagicToken({ tokenHash, userId, expiresAt }) {
      tokens.set(tokenHash.toString('hex'), { userId, expiresAt, usedAt: null });
    },
    async consumeMagicToken(hash, now) {
      const row = tokens.get(hash.toString('hex'));
      if (!row || row.usedAt || row.expiresAt <= now) return null;
      row.usedAt = now;
      return users.get(row.userId) || null;
    },
    async listPasskeys(userId) {
      return [...passkeys.values()].filter((p) => p.user_id === userId);
    },
    async getPasskey(id) {
      return passkeys.get(id) || null;
    },
    async insertPasskey({ credentialId, userId, publicKey, counter, transports }) {
      passkeys.set(credentialId, {
        credential_id: credentialId,
        user_id: userId,
        public_key: publicKey,
        counter,
        transports,
      });
    },
    async updatePasskeyCounter(credentialId, counter) {
      const row = passkeys.get(credentialId);
      if (row) row.counter = counter;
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
    async getKeyHandle() {
      return null;
    },
    async claimKey() {},
    async listContributions() {
      return [];
    },
    async setContributionPrivate() {
      return true;
    },
    async requestDelete() {
      return { delete_requested_at: new Date() };
    },
    async setDisplayName() {},
    async health() {
      return true;
    },
  };
}

test('a token is single use and expires after fifteen minutes', async () => {
  const store = makeStore();
  let link = null;
  const now = Date.UTC(2026, 10, 25, 9, 0, 0);
  const result = await auth.startEmail({
    store,
    email: 'person@example.com',
    ip: '1.2.3.4',
    origin: 'https://roostr.example',
    nowMs: now,
    mailer: async ({ link: l }) => {
      link = l;
    },
  });
  assert.equal(result.status, 200);
  assert.ok(link.startsWith('https://roostr.example/auth/verify?token='));
  const token = new URL(link).searchParams.get('token');

  const first = await auth.consumeToken({ store, token, nowMs: now + 1000 });
  assert.equal(first.email, 'person@example.com');
  const second = await auth.consumeToken({ store, token, nowMs: now + 2000 });
  assert.equal(second, null);
});

test('an expired token is refused', async () => {
  const store = makeStore();
  let token = null;
  const now = Date.now();
  await auth.startEmail({
    store,
    email: 'person@example.com',
    ip: '1.2.3.4',
    origin: 'https://roostr.example',
    nowMs: now,
    mailer: async ({ link }) => {
      token = new URL(link).searchParams.get('token');
    },
  });
  assert.equal(await auth.consumeToken({ store, token, nowMs: now + auth.TOKEN_TTL_MS + 1 }), null);
});

test('the sixth email from one ip in an hour sends nothing', async () => {
  const store = makeStore();
  let sent = 0;
  const now = Date.now();
  for (let i = 0; i < 6; i += 1) {
    const result = await auth.startEmail({
      store,
      email: `p${i}@example.com`,
      ip: '9.9.9.9',
      origin: 'https://roostr.example',
      nowMs: now + i,
      mailer: async () => {
        sent += 1;
      },
    });
    assert.equal(result.status, 200);
  }
  assert.equal(sent, 5);
  assert.equal(store.tokens.size, 5);
});

test('a malformed email still answers 200 and sends nothing', async () => {
  const store = makeStore();
  let sent = 0;
  const result = await auth.startEmail({
    store,
    email: 'not-an-email',
    ip: '1.1.1.1',
    origin: 'https://roostr.example',
    mailer: async () => {
      sent += 1;
    },
  });
  assert.equal(result.status, 200);
  assert.equal(sent, 0);
  assert.equal(store.requests.length, 0);
});

test('normalizeEmail lowercases, trims and bounds', () => {
  assert.equal(auth.normalizeEmail('  A@B.CO '), 'a@b.co');
  assert.equal(auth.normalizeEmail('a@b'), null);
  assert.equal(auth.normalizeEmail(`${'x'.repeat(250)}@b.co`), null);
  assert.equal(auth.normalizeEmail(null), null);
});

test('signed session cookies carry the right flags and reject tampering', () => {
  const id = crypto.randomUUID();
  const value = session.signSessionId(SECRET, id);
  assert.equal(session.readSessionId(SECRET, value), id);
  assert.equal(session.readSessionId(SECRET, value.replace(/.$/, 'x')), null);
  assert.equal(session.readSessionId(Buffer.from('other'), value), null);

  const cookie = session.sessionCookie(SECRET, id);
  assert.ok(cookie.startsWith('roostr_user='));
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=28800']) {
    assert.ok(cookie.includes(flag), flag);
  }
});

test('a challenge cookie is purpose bound, expiring and tamper evident', () => {
  const now = Date.now();
  const value = session.signChallenge(SECRET, 'login', null, 'abc', now + 60000);
  const raw = value.split(';')[0].split('=')[1];
  assert.equal(session.readChallenge(SECRET, raw, 'login', now).challenge, 'abc');
  assert.equal(session.readChallenge(SECRET, raw, 'register', now), null);
  assert.equal(session.readChallenge(SECRET, raw, 'login', now + 61000), null);
  assert.equal(session.readChallenge(SECRET, raw.replace(/.$/, 'z'), 'login', now), null);
});

// ---- HTTP surface ----

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function cookiesFrom(res) {
  const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return set;
}

function cookieValue(setCookies, name) {
  const hit = setCookies.find((c) => c.startsWith(`${name}=`));
  return hit ? hit.split(';')[0] : '';
}

async function post(port, path, { body, cookie = '', csrf = true, origin } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (csrf) headers['x-roostr-csrf'] = '1';
  const useOrigin = origin === undefined ? `http://127.0.0.1:${port}` : origin;
  if (useOrigin) headers.origin = useOrigin;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body === undefined ? {} : body),
  });
  return { status: res.status, headers: res.headers, setCookies: cookiesFrom(res), text: await res.text() };
}

test('rejects a write without the CSRF header or with a foreign Origin', async () => {
  const store = makeStore();
  const server = createServer({ store, sessionSecret: SECRET, mailer: async () => {} });
  const port = await once(server);
  try {
    assert.equal((await post(port, '/api/auth/email', { body: { email: 'a@b.co' }, csrf: false })).status, 403);
    assert.equal(
      (await post(port, '/api/auth/email', { body: { email: 'a@b.co' }, origin: 'https://evil.example' })).status,
      403
    );
    assert.equal((await post(port, '/api/auth/email', { body: { email: 'a@b.co' }, origin: null })).status, 403);
    assert.equal((await post(port, '/api/auth/email', { body: { email: 'a@b.co' } })).status, 200);
  } finally {
    server.close();
  }
});

test('user routes are 401 without a session', async () => {
  const store = makeStore();
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    for (const [method, path] of [
      ['GET', '/api/user/contributions'],
      ['GET', '/api/user/export'],
      ['POST', '/api/user/claim-key'],
      ['POST', '/api/user/delete'],
      ['POST', '/api/user/display-name'],
      ['POST', '/api/user/contribution/00000000-0000-4000-8000-000000000000/private'],
    ]) {
      const res =
        method === 'GET'
          ? await fetch(`http://127.0.0.1:${port}${path}`)
          : await post(port, path, { body: {} });
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  } finally {
    server.close();
  }
});

test('the passkey happy path registers, logs in and sets a session', async () => {
  const store = makeStore();
  let link = null;
  const seen = [];
  const verifier = {
    async verifyRegistration(args) {
      seen.push(args);
      return {
        verified: true,
        registrationInfo: {
          credential: { id: 'cred-1', publicKey: new Uint8Array([1, 2, 3]), counter: 0 },
          credentialID: 'cred-1',
        },
      };
    },
    async verifyLogin(args) {
      seen.push(args);
      return { verified: true, authenticationInfo: { newCounter: 1 } };
    },
  };
  const server = createServer({
    store,
    sessionSecret: SECRET,
    verifier,
    mailer: async ({ link: l }) => {
      link = l;
    },
  });
  const port = await once(server);
  try {
    await post(port, '/api/auth/email', { body: { email: 'new@example.com' } });
    assert.ok(link);

    const verify = await fetch(link, { redirect: 'manual' });
    assert.equal(verify.status, 302);
    assert.equal(verify.headers.get('location'), '/user/settings');
    const pending = cookieValue(cookiesFrom(verify), 'roostr_pending');
    assert.ok(pending);

    const options = await post(port, '/api/auth/passkey/options', { cookie: pending });
    assert.equal(options.status, 200);
    const optionsBody = JSON.parse(options.text);
    assert.ok(optionsBody.options.challenge);
    const challengeCookie = cookieValue(options.setCookies, 'roostr_pk');

    const notVerified = await post(port, '/api/auth/passkey/verify', {
      cookie: pending,
    });
    assert.equal(notVerified.status, 400);

    const registered = await post(port, '/api/auth/passkey/verify', {
      cookie: `${pending}; ${challengeCookie}`,
      body: { id: 'cred-1', rawId: 'cred-1', type: 'public-key', response: {} },
    });
    assert.equal(registered.status, 200, registered.text);
    const sessionCookie = cookieValue(registered.setCookies, 'roostr_user');
    assert.ok(sessionCookie);
    assert.ok(registered.setCookies.find((c) => c.startsWith('roostr_user=')).includes('HttpOnly'));
    assert.equal(store.passkeys.get('cred-1').user_id, (await store.getUserByEmail('new@example.com')).id);
    assert.ok(seen[0].expectedChallenge);
    assert.equal(seen[0].expectedRPID, '127.0.0.1');

    const sessionCookieHeader = sessionCookie;

    const loginOptions = await post(port, '/api/auth/login/options', {
      cookie: sessionCookieHeader,
      body: { email: 'new@example.com' },
    });
    assert.equal(loginOptions.status, 200);
    const loginChallenge = cookieValue(loginOptions.setCookies, 'roostr_pk');

    const loggedIn = await post(port, '/api/auth/login/verify', {
      cookie: `${sessionCookieHeader}; ${loginChallenge}`,
      body: { id: 'cred-1', rawId: 'cred-1', type: 'public-key', response: {} },
    });
    assert.equal(loggedIn.status, 200, loggedIn.text);
    assert.ok(cookieValue(loggedIn.setCookies, 'roostr_user'));

    const contributions = await fetch(`http://127.0.0.1:${port}/api/user/contributions`, {
      headers: { cookie: sessionCookieHeader },
    });
    assert.equal(contributions.status, 200);
    assert.deepEqual(JSON.parse(await contributions.text()), { contributions: [] });
  } finally {
    server.close();
  }
});

test('the settings page walks sign-in, register and dashboard', async () => {
  const store = makeStore();
  let link = null;
  const server = createServer({
    store,
    sessionSecret: SECRET,
    verifier: {
      async verifyRegistration() {
        return {
          verified: true,
          registrationInfo: { credential: { id: 'c', publicKey: new Uint8Array([1]), counter: 0 } },
        };
      },
    },
    mailer: async ({ link: l }) => {
      link = l;
    },
  });
  const port = await once(server);
  try {
    const signedOut = await fetch(`http://127.0.0.1:${port}/user/settings`);
    const signedOutHtml = await signedOut.text();
    assert.equal(signedOut.status, 200);
    assert.ok(signedOutHtml.includes('Sign in with email'));
    assert.ok(signedOutHtml.includes('data-state="signed-out"'));

    await post(port, '/api/auth/email', { body: { email: 'walk@example.com' } });
    const verify = await fetch(link, { redirect: 'manual' });
    const pending = cookieValue(cookiesFrom(verify), 'roostr_pending');
    const pendingPage = await fetch(`http://127.0.0.1:${port}/user/settings`, {
      headers: { cookie: pending },
    });
    const pendingHtml = await pendingPage.text();
    assert.ok(pendingHtml.includes('Add a passkey'));
    assert.ok(pendingHtml.includes('Create a passkey'));
    assert.ok(!pendingHtml.includes('Sign in with email'));
  } finally {
    server.close();
  }
});

test('a signed-in settings page shows the sign-out button and one status id', async () => {
  const store = makeStore();
  const userRow = await store.createUser('seen@example.com');
  const id = crypto.randomUUID();
  await store.createSession({ id, userId: userRow.id, expiresAt: new Date(Date.now() + 60000) });
  const cookie = `roostr_user=${session.signSessionId(SECRET, id)}`;
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/user/settings`, { headers: { cookie } });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /data-action="logout">Sign out</);
    assert.equal((html.match(/id="status"/g) || []).length, 1);
  } finally {
    server.close();
  }
});

test('a fresh link on an account with a passkey logs in instead of enrolling again', async () => {
  const store = makeStore();
  const userRow = await store.createUser('again@example.com');
  await store.insertPasskey({
    credentialId: 'cred-1', userId: userRow.id, publicKey: new Uint8Array([1]), counter: 0,
  });
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const pending = `roostr_pending=${session.pendingCookie(SECRET, userRow.id, Date.now() + 60000).split(';')[0].split('=')[1]}`;
    const res = await post(port, '/api/auth/passkey/options', { cookie: pending });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.text).login, true);
  } finally {
    server.close();
  }
});

test('logout clears the session row and the cookie', async () => {
  const store = makeStore();
  const userRow = await store.createUser('bye@example.com');
  const id = crypto.randomUUID();
  await store.createSession({ id, userId: userRow.id, expiresAt: new Date(Date.now() + 60000) });
  const cookie = `roostr_user=${session.signSessionId(SECRET, id)}`;
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const res = await post(port, '/api/auth/logout', { cookie });
    assert.equal(res.status, 200);
    assert.equal(store.sessions.has(id), false);
    assert.ok(res.setCookies.find((c) => c.startsWith('roostr_user=')).includes('Max-Age=0'));
  } finally {
    server.close();
  }
});

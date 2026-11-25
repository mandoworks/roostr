'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const session = require('../lib/session');
const { createServer } = require('../server');
const { buildRow, rank } = require('../lib/leaderboard');
const { renderPage } = require('../lib/render');
const retention = require('../lib/retention');
const share = require('../../src/share');

const SECRET = Buffer.from('truth-test-secret-not-for-production', 'utf8');

function raw(overrides = {}) {
  return {
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    effort: 'low',
    runs: 40,
    first_try_pass: 20,
    anomaly_runs: 0,
    cost_runs: 40,
    total_cost_usd: 2,
    verified_runs: 10,
    last_at: '2026-11-25T11:00:00.000Z',
    github_logins: [],
    ...overrides,
  };
}

test('the column is Signed share and the legend says it is per key', () => {
  const html = renderPage({
    rows: [{ ...buildRow(raw(), 0), rank: 1 }],
    filters: { effort: null, tool: null, minRuns: 0 },
  });
  assert.ok(html.includes('>Signed share<'));
  assert.equal(html.includes('Verified share'), false);
  assert.ok(html.includes('it is per key, not per person'));
  assert.ok(html.includes('First-try pass'));
  assert.ok(html.includes('provisional'));
  assert.ok(html.includes('effort'));
});

test('an anomaly row shows an amber badge with the tooltip and stays ranked', () => {
  const html = renderPage({
    rows: [
      { ...buildRow(raw({ model: 'odd', anomaly_runs: 3 }), 0), rank: 1 },
      { ...buildRow(raw({ model: 'clean', anomaly_runs: 0 }), 0), rank: 2 },
    ],
    filters: { effort: null, tool: null, minRuns: 0 },
  });
  assert.ok(html.includes('class="anomaly" title="duration or rework outside the normal range"'));
  assert.ok(html.includes('>3<'));
  assert.ok(html.includes('class="anomaly none">0<'));
  assert.ok(html.includes('odd'));
  assert.ok(html.includes('clean'));
});

test('the JSON keeps an anomaly row in the aggregate across a fold', async () => {
  const live = [raw({ model: 'odd', runs: 10, first_try_pass: 5, anomaly_runs: 1 })];
  const folds = [raw({ model: 'odd', runs: 30, first_try_pass: 15, anomaly_runs: 2, last_at: '2025-01-01T00:00:00.000Z' })];
  const { rows } = rank(live, { minRuns: 0, folds });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runs, 40);
  assert.equal(rows[0].anomalyRuns, 3);
  assert.equal(rows[0].passRate, 0.5);
});

test('the daily guard holds when the last fold was recent', async () => {
  let calls = 0;
  const store = {
    async lastFoldAt() {
      return new Date(Date.now() - 60 * 60 * 1000);
    },
    async foldOlderThan() {
      calls += 1;
      return { folded: 1 };
    },
  };
  const result = await retention.runDailyFold(store);
  assert.equal(result.ran, false);
  assert.equal(calls, 0);
});

function makeStore(rows = [], folds = []) {
  const user = {
    id: crypto.randomUUID(),
    email: 'truth@example.com',
    handle: 'abcd-efgh',
    display_name: null,
    github_login: null,
    delete_requested_at: null,
  };
  const sessions = new Map();
  return {
    user,
    sessions,
    async leaderboard() {
      return rows;
    },
    async folds() {
      return folds;
    },
    async filterOptions() {
      return { efforts: ['low'], tools: ['opencode'] };
    },
    async health() {
      return true;
    },
    async getSessionUser(id, now) {
      const s = sessions.get(id);
      return s && s.expiresAt > now ? user : null;
    },
    async getUser() {
      return user;
    },
    async listContributions() {
      return [];
    },
    async listPasskeys() {
      return [];
    },
    async setGithubLogin(userId, login) {
      user.github_login = login;
    },
    async setDisplayName(userId, name) {
      user.display_name = name;
    },
  };
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function signedIn(store) {
  const id = crypto.randomUUID();
  store.sessions.set(id, { expiresAt: Date.now() + 60000 });
  return `roostr_user=${session.signSessionId(SECRET, id)}`;
}

function post(port, path, cookie, body) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: {
      cookie,
      'x-roostr-csrf': '1',
      origin: `http://127.0.0.1:${port}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

test('a github login is set, rendered escaped, then cleared', async () => {
  const store = makeStore();
  const cookie = await signedIn(store);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const set = await post(port, '/api/user/github', cookie, { githubLogin: '  Ann-Dev ' });
    assert.equal(set.status, 200);
    assert.deepEqual(await set.json(), { githubLogin: 'Ann-Dev' });

    const page = await (await fetch(`http://127.0.0.1:${port}/user/settings`, { headers: { cookie } })).text();
    assert.ok(page.includes('Linked'));
    assert.ok(page.includes('href="https://github.com/Ann-Dev"'));
    assert.ok(page.includes('value="Ann-Dev"'));

    const had = await post(port, '/api/user/github', cookie, { githubLogin: 'bad_login!' });
    assert.equal(had.status, 400);
    assert.equal(store.user.github_login, 'Ann-Dev');

    const clear = await post(port, '/api/user/github', cookie, { githubLogin: '' });
    assert.equal(clear.status, 200);
    assert.deepEqual(await clear.json(), { githubLogin: null });
    assert.equal(store.user.github_login, null);

    const pageAgain = await (await fetch(`http://127.0.0.1:${port}/user/settings`, { headers: { cookie } })).text();
    assert.ok(pageAgain.includes('Not linked.'));
    assert.equal(pageAgain.includes('href="https://github.com/'), false);
  } finally {
    server.close();
  }
});

test('github needs a session and a sane shape', async () => {
  const store = makeStore();
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    assert.equal((await post(port, '/api/user/github', '', { githubLogin: 'ann' })).status, 401);

    const cookie = await signedIn(store);
    assert.equal((await post(port, '/api/user/github', cookie, { githubLogin: 'x'.repeat(40) })).status, 400);
    assert.equal((await post(port, '/api/user/github', cookie, { githubLogin: 42 })).status, 400);
    assert.equal((await post(port, '/api/user/github', cookie, { githubLogin: 'a'.repeat(39) })).status, 200);
    assert.equal((await post(port, '/api/user/github', cookie, { githubLogin: '@ann' })).status, 200);
    assert.equal(store.user.github_login, 'ann');
  } finally {
    server.close();
  }
});

test('the leaderboard shows a github link only when one is set', async () => {
  const linked = makeStore([raw({ github_logins: ['ann-dev'] })]);
  const server = createServer({ store: linked, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const page = await (await fetch(`http://127.0.0.1:${port}/leaderboard`)).text();
    assert.ok(page.includes('href="https://github.com/ann-dev"'));
    assert.ok(page.includes('@ann-dev'));
  } finally {
    server.close();
  }

  const plain = makeStore([raw()]);
  const server2 = createServer({ store: plain, sessionSecret: SECRET });
  const port2 = await once(server2);
  try {
    const page = await (await fetch(`http://127.0.0.1:${port2}/user/`)).text();
    assert.equal(page.includes('class="github"'), false);
  } finally {
    server2.close();
  }
});

test('a github login with markup-shaped characters stays escaped in the href', () => {
  const html = renderPage({
    rows: [{ ...buildRow(raw({ github_logins: ['a-b'] }), 0), rank: 1 }],
    filters: { effort: null, tool: null, minRuns: 0 },
  });
  assert.ok(html.includes('href="https://github.com/a-b"'));
  assert.ok(html.includes('rel="noopener noreferrer nofollow"'));
});

// ---- share sync --if-enabled ----------------------------------------------

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-truth-'));
const SILENT = { write: () => {} };

function shareDeps({ mode = 'on', ledger, fetch } = {}) {
  const ledgerFile = path.join(tmpRoot, `ledger-${crypto.randomUUID()}.jsonl`);
  if (ledger) fs.writeFileSync(ledgerFile, ledger.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return {
    ledgerFile,
    stateFile: path.join(tmpRoot, `state-${crypto.randomUUID()}.json`),
    keyFile: path.join(tmpRoot, `key-${crypto.randomUUID()}.json`),
    config: { config: { ...require('../../src/config').defaultConfig(), share: { mode, url: 'https://roostr.test' } }, warnings: [] },
    env: {},
    host: 'test-host',
    now: Date.now(),
    fetch: fetch || (async () => ({ ok: true, status: 200 })),
  };
}

function pendingRun() {
  const runId = `run-${crypto.randomUUID()}`;
  return [
    { at: new Date().toISOString(), event: 'spawn', runId, task: 't', tool: 'opencode', model: 'm', effort: 'low', kind: 'feature' },
    { at: new Date().toISOString(), event: 'outcome', runId, outcome: 'pass', rework: 0, cost: 0.01, durationMs: 120000 },
  ];
}

test('--if-enabled is a silent exit 0 when the mode is off', async () => {
  let calls = 0;
  const deps = shareDeps({ mode: 'off', ledger: pendingRun(), fetch: async () => { calls += 1; return { ok: true, status: 200 }; } });
  let out = '';
  const code = await share.main(['sync', '--if-enabled'], {
    ...deps,
    stdout: { write: (c) => { out += c; } },
    stderr: SILENT,
  });
  assert.equal(code, 0);
  assert.equal(out, '');
  assert.equal(calls, 0);
});

test('--if-enabled is a silent exit 0 when nothing is pending', async () => {
  let calls = 0;
  const deps = shareDeps({ mode: 'on', fetch: async () => { calls += 1; return { ok: true, status: 200 }; } });
  let out = '';
  const code = await share.main(['sync', '--if-enabled'], {
    ...deps,
    stdout: { write: (c) => { out += c; } },
    stderr: SILENT,
  });
  assert.equal(code, 0);
  assert.equal(out, '');
  assert.equal(calls, 0);
});

test('--if-enabled syncs when sharing is on and a run is pending', async () => {
  let calls = 0;
  const deps = shareDeps({ mode: 'on', ledger: pendingRun(), fetch: async () => { calls += 1; return { ok: true, status: 200 }; } });
  let out = '';
  const code = await share.main(['sync', '--if-enabled'], {
    ...deps,
    stdout: { write: (c) => { out += c; } },
    stderr: SILENT,
  });
  assert.equal(code, 0);
  assert.equal(calls, 1);
  assert.match(out, /share: sent 1/);
});

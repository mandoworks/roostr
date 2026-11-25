'use strict';

// Readability and clickability package: card markup, every link target, the
// ownership-scoped run detail page, the public patterns page, escaping and the
// script-free guarantee.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('crypto');

const { renderPage, escapeHtml } = require('../lib/render');
const { buildRow } = require('../lib/leaderboard');
const { buildModelPage, MIN_SAMPLE } = require('../lib/model-page');
const { renderModelPage } = require('../lib/render-model');
const { renderSignedIn, renderRunDetail } = require('../lib/render-user');
const { renderPatternsPage } = require('../lib/render-patterns');
const { recentFrom, totalsFrom } = require('../lib/user-board');
const session = require('../lib/session');
const { createServer } = require('../server');

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const ROW_ID = '11111111-1111-4111-8111-111111111111';
const KEY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_KEY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SECRET = Buffer.from('ui-readability-secret', 'utf8');

// ---- fixtures --------------------------------------------------------------

function raw(overrides = {}) {
  const runs = overrides.runs === undefined ? 40 : overrides.runs;
  const passed = overrides.passed === undefined ? 22 : overrides.passed;
  return {
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    effort: 'low',
    kind: 'feature',
    runs,
    first_try_pass: overrides.first_try_pass === undefined ? 20 : overrides.first_try_pass,
    passed,
    failed: overrides.failed === undefined ? Math.max(0, runs - passed) : overrides.failed,
    blocked: overrides.blocked === undefined ? 0 : overrides.blocked,
    anomaly_runs: 0,
    cost_runs: runs,
    total_cost_usd: runs * 0.01,
    median_duration_ms: 60000,
    last_at: '2026-11-25T11:00:00.000Z',
    prior_runs: Math.floor(runs / 2),
    prior_first_try_pass: Math.floor(passed / 2),
    recent_runs: Math.ceil(runs / 2),
    recent_first_try_pass: passed - Math.floor(passed / 2),
    ...overrides,
  };
}

function ledgerRow(overrides = {}) {
  return {
    id: ROW_ID,
    key_id: KEY_ID,
    at: '2026-11-20T10:00:00.000Z',
    host: 'ovh',
    tool: 'opencode',
    model: 'model-one',
    effort: 'low',
    kind: 'feature',
    task_label: 'Fix the login timeout',
    outcome: 'pass',
    rework: 1,
    duration_ms: 65000,
    session: 'sess-1',
    log_path: '/var/log/roostr/run.log',
    thread_link: 'https://t3.example/thread/1',
    tokens: { v: 1234 },
    cost_usd: '0.100000',
    private: false,
    anomaly: true,
    verified: false,
    ...overrides,
  };
}

function template() {
  return '<!doctype html><body data-state="{{state}}"><main>{{main}}</main></body>';
}

function renderBoard(rows) {
  return renderSignedIn({
    template: template(),
    userRow: { handle: 'h' },
    data: { totals: totalsFrom({ runs: rows.length }), breakdown: [], recent: rows, keys: [] },
  });
}

function boardStore() {
  const users = new Map();
  const contributions = new Map();
  const sessions = new Map();
  const owner = { id: crypto.randomUUID(), email: 'owner@example.com', handle: 'owner' };
  const other = { id: crypto.randomUUID(), email: 'other@example.com', handle: 'other' };
  users.set(owner.id, owner);
  users.set(other.id, other);
  contributions.set(`${KEY_ID}:${ROW_ID}`, { ...ledgerRow(), key_id: KEY_ID });
  const claimed = new Map([[KEY_ID, owner.id]]);

  return {
    owner,
    other,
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
    async getContribution(userId, id) {
      const row = contributions.get(`${KEY_ID}:${id}`) || null;
      if (!row || claimed.get(row.key_id) !== userId) return null;
      return row;
    },
    async claimedKeys() {
      return [];
    },
    async userTotals() {
      return {};
    },
    async userBreakdown() {
      return [];
    },
    async recentContributions() {
      return [];
    },
    async leaderboard() {
      return [];
    },
    async folds() {
      return [];
    },
    async filterOptions() {
      return { efforts: [], tools: [] };
    },
    async health() {
      return true;
    },
  };
}

function patternStore(rows = []) {
  return {
    async patterns() {
      return rows;
    },
    async filterOptions() {
      return { efforts: ['low'], tools: ['opencode'] };
    },
    async health() {
      return true;
    },
  };
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function get(port, path, cookie = '') {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: cookie ? { cookie } : {},
    redirect: 'manual',
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function cookieFor(store, user) {
  const sessionId = crypto.randomUUID();
  await store.createSession({ id: sessionId, userId: user.id, expiresAt: new Date(Date.now() + 60000) });
  return `roostr_user=${session.signSessionId(SECRET, sessionId)}`;
}

function page(overrides = {}) {
  return buildModelPage({
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    patternRows: [raw()],
    minRuns: MIN_SAMPLE,
    nowMs: NOW,
    generatedAt: '2026-11-25T12:00:00.000Z',
    ...overrides,
  });
}

function tableCells(html) {
  return html.match(/<td [^>]*>/g) || [];
}

// ---- card markup -----------------------------------------------------------

test('every server-rendered table is wrapped in .table-wrap, never .scroll', () => {
  const pages = [
    renderPage({ rows: [{ ...buildRow(raw(), 0), rank: 1 }], filters: { minRuns: 0 } }),
    renderModelPage(page()),
    renderBoard([recentFrom(ledgerRow())]),
    renderPatternsPage({ buckets: [patternBucket()], filters: { minRuns: 20 } }),
  ];
  for (const html of pages) {
    assert.ok(html.includes('class="table-wrap"'));
    assert.equal(html.includes('class="scroll"'), false);
  }
});

test('every data cell carries a data-label for card mode', () => {
  const pages = [
    renderPage({ rows: [{ ...buildRow(raw(), 0), rank: 1 }], filters: { minRuns: 0 } }),
    renderModelPage(page()),
    renderBoard([recentFrom(ledgerRow())]),
    renderPatternsPage({
      buckets: [patternBucket()],
      filters: { minRuns: 20 },
    }),
  ];
  for (const html of pages) {
    const cells = tableCells(html);
    assert.ok(cells.length > 0);
    for (const cell of cells) assert.ok(cell.includes('data-label='), cell);
  }
});

test('numeric cells stay right-aligned by class and the model name wraps anywhere', () => {
  const html = renderPage({
    rows: [{ ...buildRow(raw({ model: 'a'.repeat(120) }), 0), rank: 1 }],
    filters: { minRuns: 0 },
  });
  assert.ok(html.includes('<td data-label="Run count" class="num">'));
  assert.ok(html.includes('class="model"'));
});

// ---- leaderboard links -----------------------------------------------------

test('the leaderboard model, tool and effort cells link to their pages', () => {
  const row = { ...buildRow(raw(), 0), rank: 1, href: '/m/opencode/explabs%2Fdeepseek-v4.1-flash' };
  const html = renderPage({ rows: [row], filters: { minRuns: 0 } });
  assert.ok(html.includes('href="/m/opencode/explabs%2Fdeepseek-v4.1-flash"'));
  assert.ok(html.includes('href="/leaderboard?tool=opencode&amp;effort=low"'));
  assert.ok(html.includes('<td data-label="Tool"><a class="row-link"'));
  assert.ok(html.includes('<td data-label="Effort"><a class="row-link"'));
});

// ---- model page links ------------------------------------------------------

test('model effort and kind rows link to the filtered leaderboard', () => {
  const html = renderModelPage(page());
  assert.ok(html.includes('href="/leaderboard?tool=opencode&amp;effort=low"'));
  assert.ok(html.includes('href="/leaderboard?tool=opencode&amp;kind=feature"'));
});

test('the model header links to the patterns page for the tool', () => {
  const html = renderModelPage(page());
  assert.ok(html.includes('href="/patterns?tool=opencode"'));
});

// ---- user board links ------------------------------------------------------

test('the board task label links to the run detail page', () => {
  const html = renderBoard([recentFrom(ledgerRow())]);
  assert.ok(html.includes(`href="/user/run/${ROW_ID}"`));
  assert.ok(html.includes('Fix the login timeout'));
});

test('a run without a label still links to its detail page', () => {
  const html = renderBoard([recentFrom(ledgerRow({ task_label: null }))]);
  assert.ok(html.includes(`href="/user/run/${ROW_ID}"`));
  assert.ok(html.includes('(no label)'));
});

// ---- run detail ------------------------------------------------------------

test('the run detail page renders the full row, log path, resume command and t3 link', async () => {
  const store = boardStore();
  const cookie = await cookieFor(store, store.owner);
  const server = createServer({ store, sessionSecret: SECRET, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, `/user/run/${ROW_ID}`, cookie);
    assert.equal(res.status, 200);
    for (const fragment of [
      'Fix the login timeout',
      'opencode',
      'ovh',
      'model-one',
      'feature',
      '1m 5s',
      '1,234',
      '$0.1000',
      'anomaly',
      'unsigned',
      '/var/log/roostr/run.log',
      'opencode --session sess-1',
      'https://t3.example/thread/1',
      'Back to the board',
    ]) {
      assert.ok(res.text.includes(fragment), fragment);
    }
    assert.ok(res.text.includes('href="/m/opencode/model-one"'));
  } finally {
    server.close();
  }
});

test('another account gets a 404 for the same row', async () => {
  const store = boardStore();
  const cookie = await cookieFor(store, store.other);
  const server = createServer({ store, sessionSecret: SECRET, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, `/user/run/${ROW_ID}`, cookie);
    assert.equal(res.status, 404);
    assert.ok(res.text.includes('Run not found'));
    assert.ok(res.text.includes('href="/user/"'));
  } finally {
    server.close();
  }
});

test('an unknown or malformed id is a 404 and a signed-out request redirects to the board', async () => {
  const store = boardStore();
  const cookie = await cookieFor(store, store.owner);
  const server = createServer({ store, sessionSecret: SECRET, now: () => NOW });
  const port = await once(server);
  try {
    const unknown = await get(port, `/user/run/${crypto.randomUUID()}`, cookie);
    assert.equal(unknown.status, 404);
    const malformed = await get(port, '/user/run/not-a-uuid', cookie);
    assert.equal(malformed.status, 404);
    const signedOut = await get(port, `/user/run/${ROW_ID}`);
    assert.equal(signedOut.status, 302);
    assert.equal(signedOut.headers.get('location'), '/user/');
  } finally {
    server.close();
  }
});

test('a row with no session says the resume command is not recorded', async () => {
  const store = boardStore();
  store.getContribution = async () => ({ ...ledgerRow(), session: null });
  const cookie = await cookieFor(store, store.owner);
  const server = createServer({ store, sessionSecret: SECRET, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, `/user/run/${ROW_ID}`, cookie);
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('not recorded'));
  } finally {
    server.close();
  }
});

test('the detail page escapes a label with markup', () => {
  const html = renderRunDetail({ row: { ...ledgerRow(), task_label: '<b>a&b</b>' } });
  assert.ok(html.includes('&lt;b&gt;a&amp;b&lt;/b&gt;'));
  assert.equal(html.includes('<b>a&b</b>'), false);
});

// ---- patterns page ---------------------------------------------------------

function patternBucket(overrides = {}) {
  return {
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    effort: 'low',
    kind: 'feature',
    runs: 40,
    firstTryPass: 20,
    passed: 22,
    failed: 15,
    blocked: 3,
    passRate: 0.5,
    wilsonLow: 0.352,
    wilsonHigh: 0.648,
    costPerPass: 0.1,
    anomalyRuns: 1,
    confidence: 'high',
    provisional: false,
    rank: 0,
    ...overrides,
  };
}

test('the patterns page renders the insight sentences and the full bucket table', () => {
  const html = renderPatternsPage({
    buckets: [patternBucket()],
    sentences: ['opencode / model has the highest Wilson lower bound: 20 of 40.'],
    filters: { kind: null, effort: null, tool: null, minRuns: 20 },
  });
  assert.ok(html.includes('highest Wilson lower bound'));
  for (const column of ['Runs', 'Passed', 'Failed', 'Blocked', 'Pass rate', '95% interval', 'Cost/pass']) {
    assert.ok(html.includes(column), column);
  }
  assert.ok(html.includes('>40<'));
  assert.ok(html.includes('>22<'));
  assert.ok(html.includes('>15<'));
  assert.ok(html.includes('>3<'));
  assert.ok(html.includes('50.0%'));
  assert.ok(html.includes('35.2-64.8%'));
});

test('every bucket links to its model page and filter', () => {
  const html = renderPatternsPage({
    buckets: [patternBucket()],
    sentences: [],
    filters: { kind: null, effort: null, tool: null, minRuns: 20 },
  });
  assert.ok(html.includes('href="/m/opencode/explabs%2Fdeepseek-v4.1-flash"'));
  assert.ok(html.includes('href="/patterns?tool=opencode&amp;effort=low&amp;kind=feature"'));
  assert.ok(html.includes('href="/patterns?effort=low&amp;tool=opencode&amp;kind=feature"'));
});

test('provisional buckets follow the ranked table and keep their badge', () => {
  const html = renderPatternsPage({
    buckets: [
      patternBucket(),
      patternBucket({ model: 'rare', provisional: true, rank: null }),
    ],
    sentences: [],
    filters: { kind: null, effort: null, tool: null, minRuns: 20 },
  });
  assert.ok(html.includes('provisional-tag'));
  assert.ok(html.indexOf('>#1<') < html.indexOf('provisional-tag'));
});

test('the empty state names every active filter', () => {
  const html = renderPatternsPage({
    buckets: [],
    sentences: [],
    filters: { kind: 'bug', effort: 'high', tool: 'opencode', minRuns: 20 },
  });
  assert.ok(html.includes('kind &quot;bug&quot;'));
  assert.ok(html.includes('effort &quot;high&quot;'));
  assert.ok(html.includes('tool &quot;opencode&quot;'));
  assert.ok(html.includes('No pattern bucket matches'));
});

test('the patterns page serves 200 and renders the store rows', async () => {
  const store = patternStore([raw()]);
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, '/patterns?kind=feature&effort=low&tool=opencode');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('Patterns'));
    assert.ok(res.text.includes('explabs/deepseek-v4.1-flash'));
    assert.ok(res.text.includes('Wilson lower bound'));
    const trailing = await get(port, '/patterns/');
    assert.equal(trailing.status, 302);
  } finally {
    server.close();
  }
});

test('the patterns page is a 405 on a non-GET', async () => {
  const server = createServer({ store: patternStore(), now: () => NOW });
  const port = await once(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/patterns`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${port}`, 'x-roostr-csrf': '1' },
    });
    assert.equal(res.status, 405);
  } finally {
    server.close();
  }
});

// ---- script-free and escaping ----------------------------------------------

test('no public page carries an inline script or handler', () => {
  const pages = [
    renderPage({ rows: [{ ...buildRow(raw(), 0), rank: 1 }], filters: { minRuns: 0 } }),
    renderModelPage(page()),
    renderPatternsPage({ buckets: [patternBucket()], sentences: ['a sentence.'], filters: { minRuns: 20 } }),
    renderRunDetail({ row: ledgerRow() }),
  ];
  for (const html of pages) {
    assert.equal(html.includes('<script'), false);
    assert.equal(html.includes(' onclick='), false);
  }
});

test('a model and kind with markup are escaped in text and encoded in links', () => {
  const model = 'explabs/<b>x</b>&y';
  const html = renderPatternsPage({
    buckets: [patternBucket({ model, kind: 'a&b' })],
    sentences: [],
    filters: { minRuns: 20 },
  });
  assert.ok(html.includes('explabs/&lt;b&gt;x&lt;/b&gt;&amp;y'));
  assert.ok(html.includes('/m/opencode/explabs%2F%3Cb%3Ex%3C%2Fb%3E%26y'));
  assert.ok(html.includes('a&amp;b'));
  assert.equal(html.includes('<b>x</b>'), false);
});

test('escapeHtml still covers the five characters', () => {
  assert.equal(escapeHtml('<b>&"\''), '&lt;b&gt;&amp;&quot;&#39;');
});

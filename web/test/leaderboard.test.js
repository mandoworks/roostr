'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  DEFAULT_MIN_RUNS,
  confidenceFor,
  buildRow,
  rank,
  parseFilters,
} = require('../lib/leaderboard');
const { escapeHtml, renderPage } = require('../lib/render');
const { createServer, aggregateQuery } = require('../server');

function raw(overrides = {}) {
  return {
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    effort: 'low',
    runs: 40,
    first_try_pass: 20,
    anomaly_runs: 1,
    cost_runs: 40,
    total_cost_usd: 2,
    verified_runs: 10,
    last_at: '2026-11-25T11:00:00.000Z',
    ...overrides,
  };
}

test('buildRow derives the ratios and labels', () => {
  const row = buildRow(raw(), DEFAULT_MIN_RUNS);
  assert.equal(row.passRate, 0.5);
  assert.equal(row.avgCostUsd, 0.05);
  assert.equal(row.costPerPass, 0.1);
  assert.equal(row.verifiedShare, 0.25);
  assert.equal(row.confidence, 'high');
  assert.equal(row.provisional, false);
});

test('a zero-pass row has no cost per pass', () => {
  const row = buildRow(raw({ first_try_pass: 0 }), 0);
  assert.equal(row.passRate, 0);
  assert.equal(row.costPerPass, null);
  assert.equal(row.confidence, 'high');
});

test('k-anonymity withholds buckets with fewer than 5 installs when install_count is provided', () => {
  const { rows, provisional } = rank([
    raw({ model: 'small-installs', install_count: 4, runs: 50 }),
    raw({ model: 'exact-threshold', install_count: 5, runs: 40 }),
    raw({ model: 'omitted-count', runs: 30 }),
  ]);
  assert.deepEqual(rows.map((r) => r.model).sort(), ['exact-threshold', 'omitted-count']);
  assert.deepEqual(provisional, []);
});

test('confidence thresholds match the local stats', () => {
  assert.equal(confidenceFor(0), 'low');
  assert.equal(confidenceFor(2), 'low');
  assert.equal(confidenceFor(3), 'medium');
  assert.equal(confidenceFor(9), 'medium');
  assert.equal(confidenceFor(10), 'high');
});

test('ranking is Wilson lower bound desc, then cost per pass asc, then runs desc', () => {
  const { rows } = rank(
    [
      raw({ model: 'a', first_try_pass: 10, total_cost_usd: 5 }),
      raw({ model: 'b', first_try_pass: 30, total_cost_usd: 9 }),
      raw({ model: 'c', first_try_pass: 10, total_cost_usd: 1 }),
      raw({ model: 'd', first_try_pass: 15, total_cost_usd: 7.5, runs: 60, anomaly_runs: 0 }),
    ],
    { minRuns: 0 }
  );
  assert.deepEqual(rows.map((r) => r.model), ['b', 'd', 'c', 'a']);
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, 3, 4]);
});

test('a small perfect row does not outrank a large strong row', () => {
  const { rows } = rank(
    [raw({ model: 'two-of-two', runs: 2, first_try_pass: 2 }), raw({ model: 'many-strong', runs: 200, first_try_pass: 180 })],
    { minRuns: 0 }
  );
  assert.deepEqual(rows.map((r) => r.model), ['many-strong', 'two-of-two']);
});

test('a null cost per pass sorts last inside the same Wilson bound', () => {
  const { rows } = rank(
    [
      raw({ model: 'no-cost', first_try_pass: 20, cost_runs: 0, total_cost_usd: 0 }),
      raw({ model: 'cost', first_try_pass: 20, cost_runs: 40, total_cost_usd: 2 }),
    ],
    { minRuns: 0 }
  );
  assert.deepEqual(rows.map((r) => r.model), ['cost', 'no-cost']);
});

test('provisional rows always come after the table, whatever their pass rate', () => {
  const { rows, provisional } = rank(
    [raw({ model: 'few-perfect', runs: 5, first_try_pass: 5 }), raw({ model: 'many-weak', runs: 40, first_try_pass: 8 })],
    { minRuns: 20 }
  );
  assert.deepEqual(rows.map((r) => r.model), ['many-weak']);
  assert.deepEqual(provisional.map((r) => r.model), ['few-perfect']);
  assert.equal(provisional[0].provisional, true);
  assert.equal(provisional[0].rank, null);
});

test('minRuns 0 ranks everything', () => {
  const { rows, provisional } = rank([raw({ runs: 1, first_try_pass: 1 })], { minRuns: 0 });
  assert.equal(rows.length, 1);
  assert.equal(provisional.length, 0);
});

test('parseFilters defaults and bounds minRuns', () => {
  assert.deepEqual(parseFilters(new URLSearchParams()), {
    kind: null,
    effort: null,
    tool: null,
    minRuns: DEFAULT_MIN_RUNS,
    handle: null,
  });
  assert.equal(parseFilters(new URLSearchParams('minRuns=0')).minRuns, 0);
  assert.equal(parseFilters(new URLSearchParams('minRuns=abc')).minRuns, DEFAULT_MIN_RUNS);
  assert.equal(parseFilters(new URLSearchParams('minRuns=-3')).minRuns, DEFAULT_MIN_RUNS);
  assert.equal(parseFilters(new URLSearchParams('effort=low&tool=opencode')).effort, 'low');
  assert.equal(parseFilters(new URLSearchParams(`effort=${'x'.repeat(200)}`)).effort, null);
});

test('parseFilters accepts a kind and rejects an overlong one', () => {
  assert.equal(parseFilters(new URLSearchParams('kind=feature')).kind, 'feature');
  assert.equal(parseFilters(new URLSearchParams('kind=%20bug%20')).kind, 'bug');
  assert.equal(parseFilters(new URLSearchParams(`kind=${'x'.repeat(200)}`)).kind, null);
  assert.deepEqual(parseFilters(new URLSearchParams('kind=feature&effort=low&tool=opencode&minRuns=50')), {
    kind: 'feature',
    effort: 'low',
    tool: 'opencode',
    minRuns: 50,
    handle: null,
  });
  assert.equal(parseFilters(new URLSearchParams('handle=abcd-efgh')).handle, 'abcd-efgh');
});

test('a kind filter binds the live query and excludes every fold bucket', () => {
  const live = aggregateQuery({ kind: 'feature', effort: null, tool: null, minRuns: 20 });
  assert.ok(live.text.includes('pc.kind = $1'));
  assert.deepEqual(live.params, ['feature']);

  const liveAll = aggregateQuery({ kind: 'feature', effort: 'low', tool: 'opencode', minRuns: 20 });
  assert.deepEqual(liveAll.params, ['feature', 'low', 'opencode']);

  const folds = aggregateQuery({ kind: 'feature', effort: null, tool: null, minRuns: 20 }, { folds: true });
  assert.ok(folds.text.includes('where false'));
  assert.deepEqual(folds.params, []);

  const plainFolds = aggregateQuery({ kind: null, effort: null, tool: 'opencode', minRuns: 20 }, { folds: true });
  assert.ok(plainFolds.text.includes('tool = $1'));
  assert.deepEqual(plainFolds.params, ['opencode']);
});

test('the page carries every column and the beta banner', () => {
  const html = renderPage({
    rows: [{ ...buildRow(raw(), 0), rank: 1 }],
    filters: { effort: null, tool: null, minRuns: 0 },
  });
  for (const column of [
    'Run count',
    'Pass rate',
    'Cost/pass',
    'Signed share',
    'Anomalies',
    'Last run',
  ]) {
    assert.ok(html.includes(column), column);
  }
  assert.equal(html.includes('Confidence'), false);
  assert.ok(html.includes('Beta.'));
  assert.ok(html.includes('Sign in'));
  assert.ok(html.includes('href="/style.css"'));
  assert.ok(html.includes('action="/user/"'));
});

test('the empty state changes when filters are active', () => {
  const plain = renderPage({ rows: [], provisional: [] });
  assert.ok(plain.includes('No run has been shared yet'));
  const filtered = renderPage({ rows: [], filters: { effort: 'low', tool: null, minRuns: 20 } });
  assert.ok(filtered.includes('No run matches these filters'));
});

test('the provisional block renders after the table', () => {
  const html = renderPage({
    rows: [{ ...buildRow(raw(), 0), rank: 1 }],
    provisional: [buildRow(raw({ model: 'rare', runs: 2 }), 20)],
    filters: { effort: null, tool: null, minRuns: 20 },
  });
  assert.ok(html.includes('Provisional (under 20 runs)'));
  assert.ok(html.indexOf('Ranked runs') < html.indexOf('Provisional (under 20 runs)'));
});

test('every dynamic value is escaped', () => {
  assert.equal(escapeHtml('<b>&"\''), '&lt;b&gt;&amp;&quot;&#39;');
  const html = renderPage({
    rows: [{ ...buildRow(raw({ model: '<script>alert(1)</script>', tool: 'a&b' }), 0), rank: 1 }],
    filters: { effort: '<img src=x onerror=1>', tool: null, minRuns: 0 },
    options: { efforts: ['<img src=x onerror=1>'], tools: [] },
  });
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('a&amp;b'));
  assert.ok(html.includes('&lt;img src=x onerror=1&gt;'));
  assert.equal(html.includes('<script>alert'), false);
});

test('filter options are sorted and keep the active value', () => {
  const html = renderPage({
    rows: [],
    filters: { effort: 'zzz', tool: 'beta', minRuns: 20 },
    options: { efforts: ['high', 'low'], tools: ['alpha', 'beta'] },
  });
  assert.ok(html.includes('value="zzz" selected'));
  assert.ok(html.indexOf('value="high"') < html.indexOf('value="low"'));
  assert.ok(html.includes('value="beta" selected'));
});

function fakeStore(rows = []) {
  return {
    async leaderboard() {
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
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function get(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test('the server redirects / and serves the page, JSON and health', async () => {
  const server = createServer({ store: fakeStore([raw()]) });
  const port = await once(server);
  try {
    const root = await get(port, '/');
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), '/leaderboard');

    const plural = await get(port, '/leaderboards');
    assert.equal(plural.status, 301);
    assert.equal(plural.headers.get('location'), '/leaderboard');

    const summary = await get(port, '/arena/global-summary.json');
    assert.equal(summary.status, 200);
    assert.equal(JSON.parse(summary.text).schema, 1);

    const page = await get(port, '/leaderboard');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Public leaderboard'));
    assert.ok(page.headers.get('content-security-policy').includes("default-src 'none'"));
    assert.equal(page.headers.get('x-frame-options'), 'DENY');

    const json = await get(port, '/api/leaderboard?minRuns=0');
    assert.equal(json.status, 200);
    const body = JSON.parse(json.text);
    assert.equal(body.rows.length, 1);
    assert.equal(body.rows[0].rank, 1);

    const health = await get(port, '/api/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.text), { ok: true, db: 'up', schema: 'ok', queued: 0 });

    const missing = await get(port, '/nope');
    assert.equal(missing.status, 404);
    assert.ok(missing.text.includes('href="/leaderboard"'));
  } finally {
    server.close();
  }
});

test('a down database makes health a 503', async () => {
  const server = createServer({
    store: {
      async health() {
        throw new Error('down');
      },
    },
  });
  const port = await once(server);
  try {
    const health = await get(port, '/api/healthz');
    assert.equal(health.status, 503);
    assert.equal(JSON.parse(health.text).db, 'down');
  } finally {
    server.close();
  }
});

test('a reachable database with a missing schema makes health a 503', async () => {
  const server = createServer({
    store: {
      async health() {
        return { schema: 'missing' };
      },
    },
  });
  const port = await once(server);
  try {
    const health = await get(port, '/api/healthz');
    assert.equal(health.status, 503);
    assert.deepEqual(JSON.parse(health.text), { ok: false, db: 'up', schema: 'missing', queued: 0 });
  } finally {
    server.close();
  }
});

test('cost per pass divides by costed passes, not every pass', () => {
  const row = buildRow({
    tool: 't', model: 'm', effort: 'low', runs: 10, first_try_pass: 10,
    cost_runs: 5, cost_passes: 5, total_cost_usd: 5, anomaly_runs: 0,
    verified_runs: 0, github_logins: [],
  }, 0);
  assert.equal(row.costPerPass, 1);
});

test('a large perfect sample outranks a small perfect one', () => {
  const { rows } = rank([
    raw({ model: 'small', runs: 5, first_try_pass: 5 }),
    raw({ model: 'large', runs: 200, first_try_pass: 200 }),
  ], { minRuns: 0 });
  assert.deepEqual(rows.map((r) => r.model), ['large', 'small']);
});

test('a signed-in visitor gets a board link instead of a sign-in prompt', () => {
  const html = renderPage({ rows: [], provisional: [], signedIn: true });
  assert.ok(html.includes('href="/user/"'));
  assert.equal(html.includes('>Sign in<'), false);
  assert.ok(renderPage({ rows: [] }).includes('>Sign in<'));
});

test('the filter form carries a Kind select and keeps the active kind', () => {
  const html = renderPage({
    rows: [],
    filters: { kind: 'bug', effort: null, tool: null, minRuns: 20 },
    options: { efforts: ['low'], tools: ['opencode'], kinds: ['feature', 'bug'] },
  });
  assert.ok(html.includes('<select id="filter-kind" name="kind">'));
  assert.ok(html.includes('value="bug" selected'));
  assert.ok(html.indexOf('value="bug" selected') < html.indexOf('value="feature"'));
  assert.ok(html.includes('>All kinds</option>'));
});

test('a kind filter link returns only that kind', async () => {
  const rows = [
    raw({ model: 'feature-model', kind: 'feature' }),
    raw({ model: 'bug-model', kind: 'bug' }),
  ];
  const store = {
    async leaderboard(filters) {
      return rows.filter((row) => !filters.kind || row.kind === filters.kind);
    },
    async folds() {
      return [];
    },
    async filterOptions() {
      return { efforts: ['low'], tools: ['opencode'], kinds: ['bug', 'feature'] };
    },
    async health() {
      return true;
    },
  };
  const server = createServer({ store });
  const port = await once(server);
  try {
    const page = await get(port, '/leaderboard?kind=feature&minRuns=0');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('feature-model'));
    assert.equal(page.text.includes('bug-model'), false);
    assert.ok(page.text.includes('value="feature" selected'));

    const json = await get(port, '/api/leaderboard?kind=feature&minRuns=0');
    const body = JSON.parse(json.text);
    assert.equal(body.filters.kind, 'feature');
    assert.deepEqual(body.rows.map((row) => row.model), ['feature-model']);

    const bug = await get(port, '/leaderboard?kind=bug&minRuns=0');
    assert.ok(bug.text.includes('bug-model'));
    assert.equal(bug.text.includes('feature-model'), false);
  } finally {
    server.close();
  }
});

test('minRuns=50 labels the provisional block under 50 runs', async () => {
  const store = {
    async leaderboard() {
      return [raw({ model: 'rare', runs: 10, first_try_pass: 5 })];
    },
    async folds() {
      return [];
    },
    async filterOptions() {
      return { efforts: ['low'], tools: ['opencode'], kinds: [] };
    },
    async health() {
      return true;
    },
  };
  const server = createServer({ store });
  const port = await once(server);
  try {
    const page = await get(port, '/leaderboard?minRuns=50');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Provisional (under 50 runs)'));
    assert.ok(page.text.includes('Provisional rows are under 50 runs'));
  } finally {
    server.close();
  }
});

'use strict';

// Public numbers never lie: a missing cost is null and renders n/a, a null cost
// never wins a tie, a provisional row never outranks a sufficient one, and every
// model page states its own data quality.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { buildRow, rank } = require('../lib/leaderboard');
const { buildBucket } = require('../lib/patterns');
const { formatCost, renderPage } = require('../lib/render');
const { buildModelPage, effortRows, kindRows } = require('../lib/model-page');
const { renderModelPage } = require('../lib/render-model');
const { createServer } = require('../server');

const TOOL = 'opencode';
const MODEL = 'explabs/deepseek-v4.1-flash';

function raw(overrides = {}) {
  return {
    tool: TOOL,
    model: MODEL,
    effort: 'low',
    kind: 'feature',
    runs: 40,
    first_try_pass: 20,
    passed: 20,
    failed: 20,
    blocked: 0,
    anomaly_runs: 0,
    cost_runs: 40,
    total_cost_usd: 2,
    verified_runs: 0,
    median_duration_ms: 60000,
    last_at: '2026-11-25T11:00:00.000Z',
    ...overrides,
  };
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function get(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, text: await res.text() };
}

function fakeStore({ rows = [raw()] } = {}) {
  return {
    async leaderboard() {
      return rows;
    },
    async folds() {
      return [];
    },
    async filterOptions() {
      return { efforts: ['low'], tools: [TOOL] };
    },
    async modelPatterns() {
      return rows;
    },
    async modelRecent() {
      return [];
    },
    async modelWeeks() {
      return [];
    },
    async modelContributors() {
      return [];
    },
    async health() {
      return true;
    },
  };
}

// ---- null costs ------------------------------------------------------------

test('a row whose runs all lack a cost keeps both cost fields null', () => {
  const row = buildRow(raw({ cost_runs: 0, total_cost_usd: 0 }), 0);
  assert.equal(row.avgCostUsd, null);
  assert.equal(row.costPerPass, null);
});

test('an all-null-cost page renders n/a, never zero', () => {
  const row = buildRow(raw({ cost_runs: 0, total_cost_usd: 0 }), 0);
  const html = renderPage({
    rows: [{ ...row, rank: 1 }],
    filters: { effort: null, tool: null, minRuns: 0 },
  });
  assert.ok(html.includes('>n/a<'));
  assert.equal(html.includes('$0.0000'), false);
});

test('a zero cost is a real value and renders $0.0000', () => {
  const row = buildRow(raw({ cost_runs: 40, total_cost_usd: 0 }), 0);
  assert.equal(row.avgCostUsd, 0);
  assert.equal(row.costPerPass, 0);
  assert.equal(formatCost(row.costPerPass), '$0.0000');
  assert.equal(formatCost(null), 'n/a');
  assert.equal(formatCost(undefined), 'n/a');
});

test('a mixed-cost row renders its coverage and the cost definition', () => {
  const row = buildRow(
    raw({ runs: 40, first_try_pass: 20, cost_runs: 12, cost_passes: 6, total_cost_usd: 3 }),
    0
  );
  assert.equal(row.costRuns, 12);
  assert.equal(row.costPerPass, 0.5);
  const html = renderPage({ rows: [{ ...row, rank: 1 }], filters: { minRuns: 0 } });
  assert.ok(html.includes('12/40'));
  assert.ok(html.includes('total cost divided by costed first-try passes'));
  assert.ok(html.includes('no costed run'));
});

test('a no-cost row pairs n/a with a zero coverage', () => {
  const row = buildRow(raw({ cost_runs: 0, total_cost_usd: 0 }), 0);
  const html = renderPage({ rows: [{ ...row, rank: 1 }], filters: { minRuns: 0 } });
  assert.ok(html.includes('>n/a<span'));
  assert.ok(html.includes('0/40'));
});

test('a bucket follows the same null cost rules', () => {
  const bucket = buildBucket(raw({ cost_runs: 0, total_cost_usd: 0 }), 0);
  assert.equal(bucket.avgCostUsd, null);
  assert.equal(bucket.costPerPass, null);
  const zero = buildBucket(raw({ cost_runs: 40, total_cost_usd: 0 }), 0);
  assert.equal(zero.avgCostUsd, 0);
  assert.equal(zero.costPerPass, 0);
});

// ---- ranking ---------------------------------------------------------------

test('a null cost sorts last when the Wilson bound is otherwise equal', () => {
  const { rows } = rank(
    [
      raw({ model: 'no-cost', first_try_pass: 20, cost_runs: 0, total_cost_usd: 0 }),
      raw({ model: 'cost', first_try_pass: 20, cost_runs: 40, total_cost_usd: 2 }),
    ],
    { minRuns: 0 }
  );
  assert.deepEqual(rows.map((r) => r.model), ['cost', 'no-cost']);
});

test('a provisional row never outranks a sufficient row and keeps rank null', () => {
  const { rows, provisional } = rank(
    [raw({ model: 'few-perfect', runs: 2, first_try_pass: 2 }), raw({ model: 'many-weak', runs: 40, first_try_pass: 8 })],
    { minRuns: 20 }
  );
  assert.deepEqual(rows.map((r) => r.model), ['many-weak']);
  assert.deepEqual(provisional.map((r) => r.model), ['few-perfect']);
  assert.equal(provisional[0].rank, null);

  const html = renderPage({
    rows,
    provisional,
    filters: { effort: null, tool: null, minRuns: 20 },
  });
  const start = html.indexOf('Provisional (under');
  assert.ok(start > -1);
  assert.ok(html.slice(start).includes('>n/a<'));
});

// ---- quality line ----------------------------------------------------------

function page(overrides = {}) {
  return buildModelPage({
    tool: TOOL,
    model: MODEL,
    patternRows: [raw()],
    nowMs: Date.parse('2026-11-25T12:00:00.000Z'),
    ...overrides,
  });
}

test('the quality line counts each problem as a share of runs', () => {
  const html = renderModelPage(
    page({
      patternRows: [
        raw({ runs: 10, anomaly_runs: 2, cost_runs: 10 }),
        raw({ runs: 10, anomaly_runs: 0, cost_runs: 8 }),
      ],
    })
  );
  assert.ok(html.includes('2 anomalies (10.0%)'));
  assert.ok(html.includes('0 unknown tool (0.0%)'));
  assert.ok(html.includes('2 no cost (10.0%)'));
  assert.equal(html.includes('quality-amber'), false);
});

test('a share above ten percent makes the quality line amber', () => {
  const html = renderModelPage(
    page({
      patternRows: [
        raw({ runs: 10, tool: 'unknown', cost_runs: 5 }),
        raw({ runs: 10, cost_runs: 10 }),
      ],
    })
  );
  assert.ok(html.includes('10 unknown tool (50.0%)'));
  assert.ok(html.includes('5 no cost (25.0%)'));
  assert.ok(html.includes('quality-amber'));
});

// ---- effort and kind rows --------------------------------------------------

test('effort and kind rows keep null costs and render n/a', () => {
  const rows = [
    raw({ effort: 'low', kind: 'feature', cost_runs: 0, total_cost_usd: 0 }),
    raw({ effort: 'low', kind: 'bug', cost_runs: 0, total_cost_usd: 0 }),
  ];
  for (const row of [...effortRows(rows, 0), ...kindRows(rows, 0)]) {
    assert.equal(row.avgCostUsd, null);
    assert.equal(row.costPerPass, null);
  }
  const html = renderModelPage(page({ patternRows: rows }));
  assert.ok(html.includes('>n/a<'));
  assert.equal(html.includes('$0.0000'), false);
});

// ---- JSON types ------------------------------------------------------------

test('the JSON surfaces keep a null cost as JSON null', async () => {
  const store = fakeStore({ rows: [raw({ cost_runs: 0, total_cost_usd: 0 })] });
  const server = createServer({ store });
  const port = await once(server);
  try {
    const board = JSON.parse((await get(port, '/api/leaderboard?minRuns=0')).text);
    assert.equal(board.rows[0].avgCostUsd, null);
    assert.equal(board.rows[0].costPerPass, null);

    const api = JSON.parse((await get(port, '/api/model/opencode/explabs%2Fdeepseek-v4.1-flash')).text);
    assert.equal(api.efforts[0].avgCostUsd, null);
    assert.equal(api.efforts[0].costPerPass, null);
    assert.equal(api.kinds[0].avgCostUsd, null);
    assert.equal(api.kinds[0].costPerPass, null);
  } finally {
    server.close();
  }
});

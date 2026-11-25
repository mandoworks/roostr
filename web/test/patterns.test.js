'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  MIN_SAMPLE,
  confidenceFor,
  wilsonInterval,
  buildBucket,
  compareBuckets,
  rankBuckets,
  kindCoverage,
  buildInsights,
  parseFilters,
} = require('../lib/patterns');
const { createServer, patternQuery } = require('../server');

// Known values for a two-sided 95% Wilson score interval. The 0/10 and 10/10
// cases pin the clamped edges; 5/10 and 50/100 pin the interior arithmetic.
test('wilson interval matches known values and clamps to the unit range', () => {
  const five = wilsonInterval(5, 10);
  assert.equal(five.low, 0.2366);
  assert.equal(five.high, 0.7634);

  const fifty = wilsonInterval(50, 100);
  assert.equal(fifty.low, 0.4038);
  assert.equal(fifty.high, 0.5962);

  assert.deepEqual(wilsonInterval(0, 10), { low: 0, high: 0.2775 });
  assert.deepEqual(wilsonInterval(10, 10), { low: 0.7225, high: 1 });
  assert.deepEqual(wilsonInterval(0, 0), { low: 0, high: 1 });
});

function raw(overrides = {}) {
  return {
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    effort: 'low',
    kind: 'feature',
    runs: 40,
    first_try_pass: 20,
    anomaly_runs: 1,
    cost_runs: 40,
    total_cost_usd: 2,
    median_duration_ms: 12000.4,
    prior_runs: 20,
    prior_first_try_pass: 8,
    recent_runs: 20,
    recent_first_try_pass: 12,
    ...overrides,
  };
}

test('buildBucket derives every contract field', () => {
  const bucket = buildBucket(raw(), MIN_SAMPLE);
  assert.equal(bucket.passRate, 0.5);
  assert.equal(bucket.wilsonLow, 0.352);
  assert.equal(bucket.wilsonHigh, 0.648);
  assert.equal(bucket.avgCostUsd, 0.05);
  assert.equal(bucket.costPerPass, 0.1);
  assert.equal(bucket.medianDurationMs, 12000);
  assert.equal(bucket.anomalyRuns, 1);
  assert.equal(bucket.provisional, false);
  assert.equal(bucket.confidence, 'high');
  assert.equal(bucket.rank, null);
  assert.deepEqual(bucket.trend, { direction: 'up', delta: 0.2, recentRuns: 20, priorRuns: 20 });
});

test('a zero-pass bucket has no cost per pass and a zero-duration bucket is null', () => {
  const bucket = buildBucket(raw({ first_try_pass: 0, total_cost_usd: 0, median_duration_ms: null }), 0);
  assert.equal(bucket.costPerPass, null);
  assert.equal(bucket.medianDurationMs, null);
  assert.equal(bucket.passRate, 0);
  assert.equal(bucket.provisional, false);
});

test('confidence thresholds match the leaderboard', () => {
  assert.equal(confidenceFor(0), 'low');
  assert.equal(confidenceFor(2), 'low');
  assert.equal(confidenceFor(3), 'medium');
  assert.equal(confidenceFor(9), 'medium');
  assert.equal(confidenceFor(10), 'high');
});

test('rank uses the Wilson lower bound, never the raw pass rate', () => {
  const { buckets } = rankBuckets(
    [
      raw({ model: 'two-of-two', runs: 2, first_try_pass: 2 }),
      raw({ model: 'many-strong', runs: 200, first_try_pass: 180 }),
    ],
    { minRuns: 0 }
  );
  assert.deepEqual(buckets.map((bucket) => bucket.model), ['many-strong', 'two-of-two']);
  assert.deepEqual(buckets.map((bucket) => bucket.rank), [0, 1]);
});

test('buckets never mix effort or kind', () => {
  const rows = [
    raw({ effort: 'low', kind: 'feature' }),
    raw({ effort: 'high', kind: 'feature' }),
    raw({ effort: 'low', kind: 'bug' }),
    raw({ effort: 'low', kind: 'feature' }),
  ];
  const { buckets } = rankBuckets(rows, { minRuns: 0 });
  assert.equal(buckets.length, 3);
  assert.deepEqual(
    buckets.map((bucket) => [bucket.effort, bucket.kind]),
    [
      ['low', 'feature'],
      ['low', 'bug'],
      ['high', 'feature'],
    ]
  );
  const feature = buckets.find((bucket) => bucket.kind === 'feature' && bucket.effort === 'low');
  assert.equal(feature.runs, 80);
  assert.equal(feature.kind, 'feature');
  assert.equal(feature.effort, 'low');
});

test('provisional buckets sort after the ranked table and keep rank null', () => {
  const { buckets, sufficient, provisional } = rankBuckets(
    [
      raw({ model: 'few-perfect', runs: 2, first_try_pass: 2 }),
      raw({ model: 'many-weak', runs: 40, first_try_pass: 8 }),
      raw({ model: 'also-few', runs: 5, first_try_pass: 5 }),
    ],
    { minRuns: 20 }
  );
  assert.deepEqual(buckets.map((bucket) => bucket.model), ['many-weak', 'also-few', 'few-perfect']);
  assert.deepEqual(sufficient.map((bucket) => bucket.rank), [0]);
  assert.equal(provisional.length, 2);
  assert.ok(provisional.every((bucket) => bucket.rank === null));
  assert.ok(buckets[2].wilsonLow <= buckets[1].wilsonLow);
});

test('the comparator falls back to cost, runs and the full bucket key', () => {
  const a = buildBucket(raw({ model: 'a', first_try_pass: 10, total_cost_usd: 1 }), 0);
  const b = buildBucket(raw({ model: 'b', first_try_pass: 10, total_cost_usd: 2 }), 0);
  assert.ok(compareBuckets(a, b) < 0);
  const noCost = buildBucket(raw({ model: 'c', first_try_pass: 0 }), 0);
  assert.ok(compareBuckets(a, noCost) < 0);
});

test('parseFilters keeps the sample at or above MIN_SAMPLE and bounds input', () => {
  assert.deepEqual(parseFilters(new URLSearchParams()), {
    kind: null,
    effort: null,
    tool: null,
    minRuns: MIN_SAMPLE,
  });
  assert.equal(parseFilters(new URLSearchParams('minRuns=5')).minRuns, MIN_SAMPLE);
  assert.equal(parseFilters(new URLSearchParams('minRuns=40')).minRuns, 40);
  assert.equal(parseFilters(new URLSearchParams('minRuns=abc')).minRuns, MIN_SAMPLE);
  assert.equal(parseFilters(new URLSearchParams('minRuns=-4')).minRuns, MIN_SAMPLE);
  assert.equal(parseFilters(new URLSearchParams(`kind=${'x'.repeat(200)}`)).kind, null);
  const filters = parseFilters(new URLSearchParams('kind=feature&effort=low&tool=opencode'));
  assert.deepEqual(filters, { kind: 'feature', effort: 'low', tool: 'opencode', minRuns: MIN_SAMPLE });
});

test('kindCoverage counts sufficient kinds per model and never counts a null kind', () => {
  const rows = [
    raw({ model: 'one-trick', kind: 'feature', runs: 40 }),
    raw({ model: 'many', kind: 'feature', runs: 25 }),
    raw({ model: 'many', kind: 'bug', runs: 5 }),
    raw({ model: 'many', kind: 'docs', runs: 20 }),
    raw({ model: 'many', kind: null, runs: 30 }),
  ];
  const coverage = kindCoverage(rows, MIN_SAMPLE);
  assert.deepEqual(
    coverage.map((entry) => [entry.model, entry.sufficientKinds, entry.totalKinds]),
    [
      ['many', 2, 4],
      ['one-trick', 1, 1],
    ]
  );
  const nullKind = coverage[0].kinds.find((item) => item.kind === null);
  assert.equal(nullKind.sufficient, true);
});

test('insights name the sample and interval for best, cheapest and worst', () => {
  const rows = [
    raw({ model: 'best', effort: 'low', kind: 'feature', runs: 200, first_try_pass: 180, total_cost_usd: 20 }),
    raw({ model: 'cheap', effort: 'high', kind: 'feature', runs: 100, first_try_pass: 80, total_cost_usd: 1 }),
    raw({ model: 'worst', effort: 'low', kind: 'bug', runs: 100, first_try_pass: 30, total_cost_usd: 3 }),
  ];
  const { buckets } = rankBuckets(rows, { minRuns: MIN_SAMPLE });
  const sentences = buildInsights(buckets, MIN_SAMPLE);
  assert.ok(sentences.length <= 5);
  assert.ok(sentences.some((line) => line.includes('best') && line.includes('n=200') && line.includes('95% interval')));
  assert.ok(sentences.some((line) => line.includes('cheapest') && line.includes('n=100')));
  assert.ok(sentences.some((line) => line.includes('worst') && line.includes('n=100')));
  assert.ok(sentences.some((line) => line.includes('overlap')));
  assert.ok(sentences.some((line) => line.includes('Insufficient data')));
});

test('the insufficient-data path is explicit and still bounded', () => {
  const rows = [
    raw({ model: 'tiny-a', runs: 2, first_try_pass: 2 }),
    raw({ model: 'tiny-b', runs: 4, first_try_pass: 0 }),
  ];
  const { buckets } = rankBuckets(rows, { minRuns: MIN_SAMPLE });
  const sentences = buildInsights(buckets, MIN_SAMPLE);
  assert.ok(sentences.length <= 5);
  assert.ok(sentences[0].includes('No bucket reaches the 20-run sample'));
  const list = sentences.find((line) => line.includes('Insufficient data (under 20 runs)'));
  assert.ok(list.includes('tiny-a'));
  assert.ok(list.includes('tiny-b'));
  assert.ok(list.includes('n=2'));
  assert.ok(list.includes('95% interval'));
});

test('an empty database yields empty buckets and a clear insight list', () => {
  const { buckets, sufficient, provisional } = rankBuckets([], { minRuns: MIN_SAMPLE });
  assert.deepEqual(buckets, []);
  assert.deepEqual(sufficient, []);
  assert.deepEqual(provisional, []);
  assert.deepEqual(kindCoverage([], MIN_SAMPLE), []);
  const sentences = buildInsights([], MIN_SAMPLE);
  assert.equal(sentences.length, 2);
  assert.ok(sentences[0].includes('No bucket reaches'));
  assert.ok(sentences[1].includes('Insufficient data'));
});

test('patternQuery binds every filter as a parameter and keeps the bucket key', () => {
  const { text, params } = patternQuery({ kind: 'feature', effort: 'low', tool: 'opencode', minRuns: 20 });
  assert.deepEqual(params, ['feature', 'low', 'opencode']);
  assert.ok(text.includes('kind = $1'));
  assert.ok(text.includes('effort = $2'));
  assert.ok(text.includes('tool = $3'));
  assert.ok(text.includes('group by tool, model, effort, kind'));
  assert.ok(text.includes('nullif(kind, \'\') as kind'));
});

function fakeStore(rows) {
  const seen = [];
  return {
    seen,
    async patterns(filters) {
      seen.push(filters);
      return rows;
    },
  };
}

function once(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function get(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test('the patterns endpoint filters, ranks and reports coverage', async () => {
  const store = fakeStore([
    raw({ model: 'strong', runs: 200, first_try_pass: 180 }),
    raw({ model: 'tiny', runs: 2, first_try_pass: 2 }),
  ]);
  const server = createServer({ store });
  const port = await once(server);
  try {
    const res = await get(port, '/api/patterns?kind=feature&effort=low&tool=opencode&minRuns=50');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=15, stale-while-revalidate=30');
    const body = JSON.parse(res.text);
    assert.deepEqual(body.filters, { kind: 'feature', effort: 'low', tool: 'opencode', minRuns: 50 });
    assert.equal(store.seen[0].kind, 'feature');
    assert.equal(store.seen[0].effort, 'low');
    assert.equal(store.seen[0].tool, 'opencode');
    assert.deepEqual(body.buckets.map((bucket) => [bucket.model, bucket.rank]), [
      ['strong', 0],
      ['tiny', null],
    ]);
    assert.equal(body.buckets[1].provisional, true);
    assert.equal(body.kindCoverage.length, 2);
  } finally {
    server.close();
  }
});

test('the insights endpoint returns bounded sentences with samples and intervals', async () => {
  const server = createServer({
    store: fakeStore([
      raw({ model: 'strong', runs: 200, first_try_pass: 180 }),
      raw({ model: 'tiny', runs: 2, first_try_pass: 2 }),
    ]),
  });
  const port = await once(server);
  try {
    const res = await get(port, '/api/patterns/insights');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.ok(body.sentences.length <= 5);
    assert.ok(body.sentences.some((line) => line.includes('n=200')));
    assert.ok(body.sentences.some((line) => line.includes('Insufficient data')));
  } finally {
    server.close();
  }
});

test('the empty database is a 200 with empty arrays', async () => {
  const server = createServer({ store: fakeStore([]) });
  const port = await once(server);
  try {
    const patternsRes = await get(port, '/api/patterns');
    assert.equal(patternsRes.status, 200);
    const body = JSON.parse(patternsRes.text);
    assert.deepEqual(body.buckets, []);
    assert.deepEqual(body.kindCoverage, []);

    const insightsRes = await get(port, '/api/patterns/insights?kind=feature');
    assert.equal(insightsRes.status, 200);
    const insight = JSON.parse(insightsRes.text);
    assert.ok(insight.sentences.length <= 5);
    assert.ok(insight.sentences.join(' ').includes('Insufficient data'));
  } finally {
    server.close();
  }
});

test('a non-GET patterns route is a 405', async () => {
  const server = createServer({ store: fakeStore([]) });
  const port = await once(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/patterns`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${port}`, 'x-roostr-csrf': '1' },
    });
    assert.equal(res.status, 405);
  } finally {
    server.close();
  }
});

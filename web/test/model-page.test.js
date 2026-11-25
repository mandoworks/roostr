'use strict';

// Public per-model page: path encoding, 404s, the effort/kind split, the
// provisional tail, the SVG trend, contributors, escaping and the run cap.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  MIN_SAMPLE,
  parseModelPath,
  modelPath,
  buildWeeks,
  totalsFrom,
  effortRows,
  kindRows,
  recentRows,
  contributorsFrom,
  buildModelPage,
  MAX_RECENT_RUNS,
  TREND_WEEKS,
  MAX_CONTRIBUTORS,
} = require('../lib/model-page');
const { renderModelPage, renderNotFound, trendSvg } = require('../lib/render-model');
const { createServer, patternQuery } = require('../server');

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const TOOL = 'opencode';
const MODEL = 'explabs/deepseek-v4.1-flash';

function raw(overrides = {}) {
  const runs = overrides.runs === undefined ? 25 : overrides.runs;
  const passed = overrides.passed === undefined ? 20 : overrides.passed;
  const failed = overrides.failed === undefined ? Math.max(0, runs - passed) : overrides.failed;
  return {
    tool: TOOL,
    model: MODEL,
    effort: 'low',
    kind: 'feature',
    outcome: 'pass',
    runs,
    first_try_pass: overrides.first_try_pass === undefined ? passed : overrides.first_try_pass,
    passed,
    failed,
    blocked: overrides.blocked === undefined ? Math.max(0, runs - passed - failed) : overrides.blocked,
    anomaly_runs: 0,
    verified_runs: 0,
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

function week(offset, runs, pass) {
  const start = new Date(Date.parse('2026-11-23T00:00:00.000Z') - offset * 7 * 86400000);
  return { week_start: start.toISOString(), runs, first_try_pass: pass };
}

function recentRow(overrides = {}) {
  return {
    id: `row-${Math.random().toString(36).slice(2)}`,
    at: '2026-11-25T11:00:00.000Z',
    task_label: 'Fix the login timeout',
    kind: 'feature',
    effort: 'low',
    outcome: 'pass',
    duration_ms: 65000,
    cost_usd: 0.1,
    anomaly: false,
    verified: false,
    handle: null,
    ...overrides,
  };
}

function fakeStore({ rows = [raw()], recent = [], weeks = [], contributors = [] } = {}) {
  return {
    seen: [],
    async modelPatterns(tool, model) {
      this.seen.push([tool, model]);
      return rows;
    },
    async modelRecent() {
      return recent;
    },
    async modelWeeks() {
      return weeks;
    },
    async modelContributors() {
      return contributors;
    },
  };
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function get(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, headers: res.headers, text: await res.text() };
}

function section(html, id) {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, `section ${id}`);
  const next = html.indexOf('<section', start);
  return html.slice(start, next === -1 ? undefined : next);
}

function page(overrides = {}) {
  return buildModelPage({
    tool: TOOL,
    model: MODEL,
    patternRows: [raw()],
    minRuns: MIN_SAMPLE,
    nowMs: NOW,
    generatedAt: '2026-11-25T12:00:00.000Z',
    ...overrides,
  });
}

// ---- path ------------------------------------------------------------------

test('both segments decode, including an encoded slash, space and ampersand', () => {
  assert.deepEqual(parseModelPath('/m/opencode/explabs%2Fdeepseek-v4.1-flash'), {
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
  });
  assert.deepEqual(parseModelPath('/api/model/my%20tool/a%26b'), { tool: 'my tool', model: 'a&b' });
  assert.equal(parseModelPath('/m/opencode'), null);
  assert.equal(parseModelPath('/m/opencode/a/b'), null);
  assert.equal(parseModelPath('/m/opencode/%E0%A4%A'), null);
  assert.equal(parseModelPath('/m//model'), null);
  assert.equal(parseModelPath('/other/opencode/model'), null);
});

test('modelPath and apiPath encode each segment', () => {
  assert.equal(modelPath('open code', 'a/b'), '/m/open%20code/a%2Fb');
  assert.equal(modelPath('opencode', 'explabs/x'), '/m/opencode/explabs%2Fx');
});

test('a model page 200s for a known pair and shows the decoded name', async () => {
  const store = fakeStore();
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, '/m/opencode/explabs%2Fdeepseek-v4.1-flash');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('explabs/deepseek-v4.1-flash'));
    assert.deepEqual(store.seen, [[TOOL, MODEL]]);
  } finally {
    server.close();
  }
});

test('an unknown pair is a 404 on the page and on the API', async () => {
  const store = fakeStore({ rows: [] });
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const pageRes = await get(port, '/m/nope/nope');
    assert.equal(pageRes.status, 404);
    assert.ok(pageRes.text.includes('No public run'));

    const apiRes = await get(port, '/api/model/nope/nope');
    assert.equal(apiRes.status, 404);
    assert.deepEqual(JSON.parse(apiRes.text), { error: 'unknown model' });
  } finally {
    server.close();
  }
});

test('a non-GET model path is a 405', async () => {
  const server = createServer({ store: fakeStore(), now: () => NOW });
  const port = await once(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/m/opencode/model`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${port}`, 'x-roostr-csrf': '1' },
    });
    assert.equal(res.status, 405);
  } finally {
    server.close();
  }
});

// ---- split -----------------------------------------------------------------

test('effort rows sum kinds and kind rows sum efforts, never mixed', () => {
  const rows = [
    raw({ effort: 'low', kind: 'feature', runs: 10, passed: 8, failed: 2, blocked: 0 }),
    raw({ effort: 'low', kind: 'bug', runs: 10, passed: 5, failed: 5, blocked: 0 }),
    raw({ effort: 'high', kind: 'feature', runs: 20, passed: 10, failed: 8, blocked: 2 }),
  ];

  const efforts = effortRows(rows, MIN_SAMPLE);
  assert.equal(efforts.length, 2);
  const low = efforts.find((row) => row.effort === 'low');
  assert.equal(low.runs, 20);
  assert.equal(low.passed, 13);
  assert.equal(low.failed, 7);
  assert.equal(low.blocked, 0);
  assert.ok(efforts.every((row) => row.kind === null));

  const kinds = kindRows(rows, MIN_SAMPLE);
  assert.equal(kinds.length, 2);
  const feature = kinds.find((row) => row.kind === 'feature');
  assert.equal(feature.runs, 30);
  assert.equal(feature.passed, 18);
  assert.equal(feature.failed, 10);
  assert.equal(feature.blocked, 2);
  assert.ok(kinds.every((row) => row.effort === '*'));
});

test('the rendered effort and kind tables carry only their own dimension', () => {
  const html = renderModelPage(
    page({
      patternRows: [
        raw({ effort: 'low', kind: 'feature' }),
        raw({ effort: 'high', kind: 'bug' }),
      ],
    })
  );
  const effort = section(html, 'effort-heading');
  const kind = section(html, 'kind-heading');
  assert.ok(effort.includes('>low<'));
  assert.ok(effort.includes('>high<'));
  assert.equal(effort.includes('>feature<'), false);
  assert.equal(effort.includes('>bug<'), false);
  assert.ok(kind.includes('>feature<'));
  assert.ok(kind.includes('>bug<'));
  assert.equal(kind.includes('>low<'), false);
  assert.equal(kind.includes('>high<'), false);
});

test('each table has exactly one header per cell', () => {
  const html = renderModelPage(
    page({ patternRows: [raw({ effort: 'low', kind: 'feature' }), raw({ effort: 'high', kind: 'bug' })] })
  );
  for (const heading of ['effort-heading', 'kind-heading']) {
    const block = section(html, heading);
    const head = /<thead>([\s\S]*?)<\/thead>/.exec(block);
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(block);
    assert.ok(head && body, `${heading} has a table`);
    const headers = (head[1].match(/<th /g) || []).length;
    const firstRow = /<tr>([\s\S]*?)<\/tr>/.exec(body[1]);
    const cells = (firstRow[1].match(/<td /g) || []).length;
    assert.equal(cells, headers, `${heading}: ${cells} cells for ${headers} headers`);
  }
});

// ---- provisional -----------------------------------------------------------

test('provisional rows follow the sufficient rows in both tables', () => {
  const rows = [
    raw({ effort: 'high', kind: 'feature', runs: 2, passed: 2, failed: 0 }),
    raw({ effort: 'low', kind: 'bug', runs: 25, passed: 10, failed: 15 }),
  ];
  const data = page({ patternRows: rows });
  assert.deepEqual(data.efforts.map((row) => [row.effort, row.provisional, row.rank]), [
    ['low', false, 0],
    ['high', true, null],
  ]);
  assert.deepEqual(data.kinds.map((row) => [row.kind, row.provisional, row.rank]), [
    ['bug', false, 0],
    ['feature', true, null],
  ]);
  const html = renderModelPage(data);
  assert.ok(section(html, 'effort-heading').includes('1 provisional row'));
  assert.ok(section(html, 'kind-heading').includes('1 provisional row'));
  assert.ok(html.includes('provisional-tag'));
});

test('a provisional 100 percent row still ranks after a sufficient weak row', () => {
  const data = page({
    patternRows: [
      raw({ effort: 'high', runs: 2, passed: 2, failed: 0 }),
      raw({ effort: 'low', runs: 40, passed: 2, failed: 38 }),
    ],
  });
  assert.deepEqual(data.efforts.map((row) => row.effort), ['low', 'high']);
});

// ---- integers and interval -------------------------------------------------

test('every count is an integer and pass/fail/blocked add up to runs', async () => {
  const store = fakeStore({
    rows: [raw({ runs: 20, passed: 12, failed: 6, blocked: 2, first_try_pass: 10 })],
  });
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, '/api/model/opencode/explabs%2Fdeepseek-v4.1-flash');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.equal(Number.isInteger(body.totals.runs), true);
    assert.equal(Number.isInteger(body.totals.passed), true);
    assert.equal(body.totals.runs, 20);
    assert.equal(body.totals.passed, 12);
    assert.equal(body.totals.failed, 6);
    assert.equal(body.totals.blocked, 2);
    assert.equal(body.totals.passed + body.totals.failed + body.totals.blocked, body.totals.runs);
    assert.ok(body.totals.wilsonLow < body.totals.passRate);
    assert.ok(body.totals.wilsonHigh > body.totals.passRate);
    for (const row of [...body.efforts, ...body.kinds]) {
      assert.equal(Number.isInteger(row.passed), true);
      assert.equal(Number.isInteger(row.failed), true);
      assert.equal(Number.isInteger(row.blocked), true);
      assert.equal(row.passed + row.failed + row.blocked, row.runs);
    }

    const html = (await get(port, '/m/opencode/explabs%2Fdeepseek-v4.1-flash')).text;
    assert.ok(html.includes('<dt>PASS</dt><dd>12</dd>'));
    assert.ok(html.includes('<dt>FAIL</dt><dd>6</dd>'));
    assert.ok(html.includes('<dt>BLOCKED</dt><dd>2</dd>'));
    assert.ok(html.includes('>12<'));
    assert.ok(html.includes('>6<'));
    assert.ok(html.includes('>2<'));
  } finally {
    server.close();
  }
});

// ---- trend -----------------------------------------------------------------

test('the trend is a fixed twelve-week series oldest first with run counts', () => {
  const weeks = [week(0, 10, 8), week(5, 4, 2)];
  const series = buildWeeks(weeks, NOW);
  assert.equal(series.length, TREND_WEEKS);
  assert.equal(series[0].week, '2026-09-07');
  assert.equal(series[TREND_WEEKS - 1].week, '2026-11-23');
  assert.equal(series[TREND_WEEKS - 1].runs, 10);
  assert.equal(series[TREND_WEEKS - 1].passRate, 0.8);
  assert.equal(series[TREND_WEEKS - 1 - 5].runs, 4);
  assert.equal(series[0].runs, 0);

  const svg = trendSvg(series);
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('role="img"'));
  assert.equal((svg.match(/<g class="week"/g) || []).length, TREND_WEEKS);
  assert.equal((svg.match(/<rect class="bar"/g) || []).length, 2);
  assert.equal((svg.match(/<text class="count"/g) || []).length, TREND_WEEKS);
  assert.ok(svg.includes('>10</text>'));
  assert.ok(svg.includes('data-week="2026-11-23"'));
});

// ---- contributors ----------------------------------------------------------

test('contributors are de-duplicated, counted and capped at five by runs', () => {
  const rows = [
    { handle: 'alpha', runs: 10 },
    { handle: 'beta', runs: 9 },
    { handle: 'gamma', runs: 8 },
    { handle: 'delta', runs: 7 },
    { handle: 'epsilon', runs: 6 },
    { handle: 'zeta', runs: 5 },
    { handle: 'eta', runs: 4 },
    { handle: 'alpha', runs: 10 },
  ];
  const result = contributorsFrom(rows);
  assert.equal(result.count, 7);
  assert.equal(result.top.length, MAX_CONTRIBUTORS);
  assert.deepEqual(result.top.map((row) => row.handle), ['alpha', 'beta', 'gamma', 'delta', 'epsilon']);
});

test('the page reports the contributor count and links every top handle', () => {
  const html = renderModelPage(
    page({ contributors: [{ handle: 'alpha', runs: 10 }, { handle: 'beta', runs: 8 }] })
  );
  const panel = section(html, 'contributors-heading');
  assert.ok(panel.includes('2</strong> distinct handles'));
  assert.ok(panel.includes('>alpha</a>'));
  assert.ok(panel.includes('/leaderboard?tool=opencode'));
});

// ---- escaping --------------------------------------------------------------

test('a model name with markup is escaped in text and encoded in links', async () => {
  const model = 'explabs/<b>x</b>&y';
  const store = fakeStore({ rows: [raw({ model })] });
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, `/m/opencode/${encodeURIComponent(model)}`);
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('explabs/&lt;b&gt;x&lt;/b&gt;&amp;y'));
    assert.equal(res.text.includes('explabs/<b>x</b>&y'), false);
    assert.ok(res.text.includes('/m/opencode/explabs%2F%3Cb%3Ex%3C%2Fb%3E%26y'));
  } finally {
    server.close();
  }
});

test('a task label with markup is escaped', () => {
  const html = renderModelPage(
    page({ recent: [recentRow({ task_label: '<b>a&b</b>', handle: 'a<b' })] })
  );
  assert.ok(html.includes('&lt;b&gt;a&amp;b&lt;/b&gt;'));
  assert.ok(html.includes('a&lt;b'));
});

// ---- recent rows -----------------------------------------------------------

test('recent rows are capped at fifty and newest first', async () => {
  const rows = Array.from({ length: 60 }, (_, index) =>
    recentRow({
      id: `row-${index}`,
      at: new Date(NOW - index * 60000).toISOString(),
      task_label: `run-${String(index).padStart(2, '0')}`,
    })
  );
  const store = fakeStore({ recent: rows, rows: [raw({ runs: 60 })] });
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, '/api/model/opencode/explabs%2Fdeepseek-v4.1-flash');
    const body = JSON.parse(res.text);
    assert.equal(body.recent.length, MAX_RECENT_RUNS);
    assert.equal(body.recent[0].taskLabel, 'run-00');
    assert.equal(body.recent[MAX_RECENT_RUNS - 1].taskLabel, 'run-49');
    assert.equal(body.recent.some((row) => row.taskLabel === 'run-50'), false);
  } finally {
    server.close();
  }
});

test('recentRows slices a longer list and keeps a null label as null', () => {
  const rows = Array.from({ length: 55 }, () => recentRow({ task_label: null }));
  const sliced = recentRows(rows);
  assert.equal(sliced.length, MAX_RECENT_RUNS);
  assert.equal(sliced[0].taskLabel, null);
});

// ---- API / empty -----------------------------------------------------------

test('the API returns header counts, both splits, weeks and recent rows', async () => {
  const store = fakeStore({
    rows: [raw({ runs: 25, passed: 20, failed: 5 })],
    weeks: [week(0, 3, 2)],
    contributors: [{ handle: 'alpha', runs: 3 }],
    recent: [recentRow()],
  });
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, '/api/model/opencode/explabs%2Fdeepseek-v4.1-flash');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type').includes('application/json'), true);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=15, stale-while-revalidate=30');
    const body = JSON.parse(res.text);
    assert.equal(body.tool, TOOL);
    assert.equal(body.model, MODEL);
    assert.equal(body.minRuns, MIN_SAMPLE);
    assert.equal(body.totals.runs, 25);
    assert.equal(body.efforts.length, 1);
    assert.equal(body.kinds.length, 1);
    assert.equal(body.weeks.length, TREND_WEEKS);
    assert.equal(body.contributors.count, 1);
    assert.equal(body.recent.length, 1);
    assert.equal(body.generatedAt, '2026-11-25T12:00:00.000Z');
  } finally {
    server.close();
  }
});

test('a model with no public row still gets a complete empty page body', () => {
  const totals = totalsFrom([]);
  assert.equal(totals.runs, 0);
  assert.equal(totals.passed, 0);
  assert.equal(totals.failed, 0);
  assert.equal(totals.blocked, 0);
  assert.equal(totals.wilsonLow, 0);
  assert.equal(totals.wilsonHigh, 1);

  const html = renderModelPage(page({ patternRows: [] }));
  assert.ok(html.includes('No public run for this model yet.'));
  assert.ok(html.includes('<dt>PASS</dt><dd>0</dd>'));
  assert.ok(html.includes('No row is provisional.'));
  assert.ok(html.includes('No handle is set'));
});

test('the leaderboard links each model name to its encoded model page', async () => {
  const row = {
    tool: TOOL,
    model: MODEL,
    effort: 'low',
    runs: 30,
    first_try_pass: 20,
    anomaly_runs: 0,
    cost_runs: 30,
    total_cost_usd: 1,
    verified_runs: 0,
    last_at: '2026-11-25T11:00:00.000Z',
    github_logins: [],
  };
  const store = {
    async leaderboard() {
      return [row];
    },
    async folds() {
      return [];
    },
    async filterOptions() {
      return { efforts: ['low'], tools: [TOOL] };
    },
  };
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const res = await get(port, '/leaderboard');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('href="/m/opencode/explabs%2Fdeepseek-v4.1-flash"'));
  } finally {
    server.close();
  }
});

test('the patterns endpoint passes an optional model filter through', () => {
  const query = patternQuery({ tool: TOOL, model: MODEL, minRuns: MIN_SAMPLE });
  assert.deepEqual(query.params, [TOOL, MODEL]);
  assert.ok(query.text.includes('model = $2'));
});

test('the not-found page names both segments and links back', () => {
  const html = renderNotFound('open<code>', 'a&b');
  assert.ok(html.includes('open&lt;code&gt;'));
  assert.ok(html.includes('a&amp;b'));
  assert.ok(html.includes('href="/leaderboard"'));
});

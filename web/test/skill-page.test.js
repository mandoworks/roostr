'use strict';

// Public skill page: path encoding, the same-kind delta, compliance, the
// provisional and no-evidence states, the JSON twin, 404s and escaping.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  MIN_EVIDENCE,
  parseSkillPath,
  skillPath,
  apiPath,
  kindComparisons,
  buildSkillPage,
  indexFrom,
  load,
} = require('../lib/skill-page');
const { renderSkillPage, renderSkillIndex, renderNotFound, signedPoints } = require('../lib/render-skill');
const { skillsFrom } = require('../lib/user-board');
const { createServer } = require('../server');

const NOW = Date.parse('2026-11-25T12:00:00.000Z');

function counts(overrides = {}) {
  const runs = overrides.runs === undefined ? 25 : overrides.runs;
  const pass = overrides.first_try_pass === undefined ? 20 : overrides.first_try_pass;
  return {
    kind: 'feature',
    runs,
    first_try_pass: pass,
    passed: overrides.passed === undefined ? pass : overrides.passed,
    failed: overrides.failed === undefined ? Math.max(0, runs - pass) : overrides.failed,
    blocked: 0,
    cost_runs: overrides.cost_runs === undefined ? runs : overrides.cost_runs,
    total_cost_usd: overrides.total_cost_usd === undefined ? runs * 0.02 : overrides.total_cost_usd,
    attached_read: overrides.attached_read === undefined ? Math.floor(runs / 2) : overrides.attached_read,
    ...overrides,
  };
}

function baseline(overrides = {}) {
  const runs = overrides.runs === undefined ? 50 : overrides.runs;
  return {
    kind: 'feature',
    runs,
    first_try_pass: overrides.first_try_pass === undefined ? 25 : overrides.first_try_pass,
    cost_runs: runs,
    total_cost_usd: runs * 0.04,
    ...overrides,
  };
}

function page(overrides = {}) {
  return buildSkillPage({
    name: 'code-review',
    totals: counts(),
    kinds: [counts()],
    baselines: [baseline()],
    minRuns: MIN_EVIDENCE,
    generatedAt: '2026-11-25T12:00:00.000Z',
    ...overrides,
  });
}

// ---- path ------------------------------------------------------------------

test('the name segment decodes and rejects bad slugs', () => {
  assert.equal(parseSkillPath('/s/code-review'), 'code-review');
  assert.equal(parseSkillPath('/api/skill/Code-Review'), 'code-review');
  assert.equal(parseSkillPath('/s/%63ode-review'), 'code-review');
  assert.equal(parseSkillPath('/s/a%2Fb'), null);
  assert.equal(parseSkillPath('/s/Bad Name'), null);
  assert.equal(parseSkillPath('/s'), null);
  assert.equal(parseSkillPath('/other/code-review'), null);
  assert.equal(skillPath('code-review'), '/s/code-review');
  assert.equal(apiPath('code-review'), '/api/skill/code-review');
});

// ---- delta -----------------------------------------------------------------

test('the baseline subtracts the attached rows so the two sides never overlap', () => {
  const rows = kindComparisons(
    [counts({ kind: 'feature', runs: 10, first_try_pass: 8 })],
    [baseline({ kind: 'feature', runs: 50, first_try_pass: 25 })]
  );
  assert.equal(rows[0].baselineRuns, 40);
  assert.equal(rows[0].baselineFirstTryPass, 17);
  assert.equal(rows[0].delta, 0.375);
});

test('a positive delta on enough runs is listed as a kind where it helps', () => {
  const data = page();
  assert.equal(data.state, 'evidence');
  assert.equal(data.kinds[0].delta, 0.6);
  assert.equal(data.helps.length, 1);
  assert.equal(data.helps[0].kind, 'feature');
});

test('a kind can be ranked without being helpful', () => {
  const data = page({
    kinds: [counts({ runs: 25, first_try_pass: 10 })],
    baselines: [baseline()],
  });
  assert.ok(data.kinds[0].delta < 0);
  assert.deepEqual(data.helps, []);
});

test('a negative or missing baseline says so instead of inventing a delta', () => {
  const rows = kindComparisons([counts({ kind: 'feature', runs: 3 })], [baseline({ kind: 'feature', runs: 3 })]);
  assert.equal(rows[0].baselineRuns, 0);
  assert.equal(rows[0].delta, null);
});

test('twenty attached samples leave the provisional state', () => {
  assert.equal(page({ totals: counts({ runs: 20 }) }).state, 'evidence');
  assert.equal(page({ totals: counts({ runs: 19 }) }).state, 'provisional');
  assert.equal(page({ totals: counts({ runs: 0 }), kinds: [], baselines: [] }).state, 'no-evidence');
});

test('compliance is reads over attached uses', () => {
  const data = page({ totals: counts({ runs: 10, attached_read: 6 }) });
  assert.equal(data.totals.compliance, 0.6);
});

test('the signed delta formatter keeps the sign and the unit', () => {
  assert.equal(signedPoints(0.1234), '+12.3 pp');
  assert.equal(signedPoints(-0.05), '-5.0 pp');
  assert.equal(signedPoints(null), 'n/a');
});

// ---- index and recent input ------------------------------------------------

test('the index sorts by use and clamps a read count above the uses', () => {
  const rows = indexFrom([
    { name: 'b-skill', uses: 2, reads: 9, last_at: '2026-11-20T00:00:00.000Z' },
    { name: 'a-skill', uses: 5, reads: 3, last_at: '2026-11-21T00:00:00.000Z' },
    { name: 'Bad Name', uses: 1 },
  ]);
  assert.deepEqual(rows.map((row) => row.name), ['a-skill', 'b-skill']);
  assert.equal(rows[1].compliance, 1);
});

test('a bad skills column is normalised to the safe shape', () => {
  assert.deepEqual(skillsFrom('[{"name":"code-review","hash":"a","read":true},{"name":"Bad Name"}]'), [
    { name: 'code-review', hash: 'a', read: true },
  ]);
  assert.deepEqual(skillsFrom('not json'), []);
});

// ---- render ----------------------------------------------------------------

test('the page carries the facts, compliance and the same-kind delta', () => {
  const html = renderSkillPage(page());
  assert.match(html, /Attached runs/);
  assert.match(html, /Compliance/);
  assert.match(html, /Pass delta vs same kind/);
  assert.match(html, /\+60\.0 pp/);
  assert.match(html, /provisional/);
});

test('a no-evidence page says so and does not fake a number', () => {
  const data = page({ totals: counts({ runs: 0 }), kinds: [], baselines: [] });
  const html = renderSkillPage(data);
  assert.match(html, /No evidence yet/);
  assert.match(html, /no evidence/);
});

test('the skill name and task label are escaped', () => {
  const data = page({ name: 'code-review' });
  data.recent = [
    {
      id: 'x',
      at: '2026-11-25T00:00:00.000Z',
      taskLabel: '<b>&</b>',
      tool: 'opencode',
      model: 'm',
      kind: 'feature',
      effort: 'low',
      outcome: 'pass',
      durationMs: 1,
      costUsd: 0,
      anomaly: false,
      read: true,
      signed: false,
      handle: null,
    },
  ];
  const html = renderSkillPage(data);
  assert.match(html, /&lt;b&gt;&amp;&lt;\/b&gt;/);
});

test('the index page links each skill and the not-found page names the slug', () => {
  const html = renderSkillIndex([{ name: 'code-review', uses: 4, compliance: 0.5, lastAt: null }], 'now');
  assert.match(html, /href="\/s\/code-review"/);
  assert.match(renderNotFound('code-review'), /code-review/);
});

// ---- routes ----------------------------------------------------------------

function fakeStore({ known = true } = {}) {
  return {
    seen: [],
    async skillKnown(name) {
      this.seen.push(['known', name]);
      return known;
    },
    async skillTotals() {
      return counts();
    },
    async skillKinds() {
      return [counts()];
    },
    async skillBaselines(kinds) {
      this.seen.push(['baselines', kinds]);
      return [baseline()];
    },
    async skillRecent() {
      return [];
    },
    async skillContributors() {
      return [];
    },
    async skillIndex() {
      return [{ name: 'code-review', uses: 4, reads: 2, last_at: null }];
    },
  };
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function get(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, text: await res.text() };
}

test('the page and JSON twin both render for a known skill', async () => {
  const store = fakeStore();
  const server = createServer({ store, now: () => NOW });
  const port = await once(server);
  try {
    const pageRes = await get(port, '/s/code-review');
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.text, /code-review/);
    const apiRes = await get(port, '/api/skill/code-review');
    assert.equal(apiRes.status, 200);
    assert.equal(JSON.parse(apiRes.text).name, 'code-review');
    assert.deepEqual(store.seen.find((entry) => entry[0] === 'baselines')[1], ['feature']);
  } finally {
    server.close();
  }
});

test('an unknown skill is a 404 on both paths', async () => {
  const server = createServer({ store: fakeStore({ known: false }), now: () => NOW });
  const port = await once(server);
  try {
    assert.equal((await get(port, '/s/nope')).status, 404);
    assert.equal((await get(port, '/api/skill/nope')).status, 404);
  } finally {
    server.close();
  }
});

test('the skills index lists names and the JSON twin is stable', async () => {
  const server = createServer({ store: fakeStore(), now: () => NOW });
  const port = await once(server);
  try {
    const pageRes = await get(port, '/skills');
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.text, /code-review/);
    const apiRes = await get(port, '/api/skills');
    assert.equal(apiRes.status, 200);
    assert.equal(JSON.parse(apiRes.text).skills[0].name, 'code-review');
  } finally {
    server.close();
  }
});

test('load returns null only for an unknown name', async () => {
  assert.equal(await load(fakeStore({ known: false }), 'nope'), null);
  const data = await load(fakeStore(), 'code-review', { nowMs: NOW });
  assert.equal(data.name, 'code-review');
});

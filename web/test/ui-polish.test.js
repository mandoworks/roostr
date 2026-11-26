'use strict';

// Public truth, wording, settings and accessibility polish. One test group per
// numbered item in docs/orchestration/tasks/pkg-ui-web-polish.md, written so a
// regression re-opens the exact finding.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { buildRow, parseFilters, DEFAULT_MIN_RUNS } = require('../lib/leaderboard');
const { renderPage } = require('../lib/render');
const { buildModelPage, MIN_SAMPLE } = require('../lib/model-page');
const { renderModelPage } = require('../lib/render-model');
const { renderSignedIn } = require('../lib/render-user');
const { recentFrom, totalsFrom } = require('../lib/user-board');
const session = require('../lib/session');
const { createServer, aggregateQuery } = require('../server');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const BOARD_TEMPLATE = fs.readFileSync(path.join(PUBLIC_DIR, 'user', 'board.html'), 'utf8');
const STYLE_CSS = fs.readFileSync(path.join(PUBLIC_DIR, 'style.css'), 'utf8');
const SETTINGS_CSS = fs.readFileSync(path.join(PUBLIC_DIR, 'user', 'settings.css'), 'utf8');
const SECRET = Buffer.from('ui-polish-test-secret', 'utf8');

const ROW_ID = '11111111-1111-4111-8111-111111111111';

// ---- fixtures --------------------------------------------------------------

function raw(overrides = {}) {
  return {
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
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
    verified_runs: 10,
    median_duration_ms: 60000,
    last_at: '2026-11-25T11:00:00.000Z',
    ...overrides,
  };
}

function leaderRow(overrides = {}) {
  return { ...buildRow(raw(overrides), 0), rank: 1 };
}

function modelPage(overrides = {}) {
  return buildModelPage({
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    patternRows: [raw()],
    recent: [
      {
        id: ROW_ID,
        at: '2026-11-25T11:00:00.000Z',
        task_label: 'Fix the login timeout',
        kind: 'feature',
        effort: 'low',
        outcome: 'pass',
        duration_ms: 65000,
        cost_usd: 0.1,
        anomaly: false,
        verified: true,
        handle: 'someone',
      },
    ],
    minRuns: MIN_SAMPLE,
    nowMs: Date.parse('2026-11-25T12:00:00.000Z'),
    generatedAt: '2026-11-25T12:00:00.000Z',
    ...overrides,
  });
}

function boardHtml({ keys = [], recent = [], totals = {} } = {}) {
  return renderSignedIn({
    template: BOARD_TEMPLATE,
    userRow: { handle: 'someone', display_name: null },
    data: { totals: totalsFrom(totals), breakdown: [], recent, keys },
  });
}

function settingsRow(overrides = {}) {
  return {
    id: ROW_ID,
    at: '2026-11-25T11:00:00.000Z',
    host: 'ovh',
    tool: 'opencode',
    model: 'model-one',
    effort: 'low',
    kind: null,
    task_label: 'Fix the login timeout',
    outcome: 'pass',
    rework: 0,
    duration_ms: 65000,
    cost_usd: '0.100000',
    private: false,
    anomaly: false,
    verified: true,
    ...overrides,
  };
}

// ---- small helpers ---------------------------------------------------------

function tables(html) {
  return [...html.matchAll(/<table\b[\s\S]*?<\/table>/g)].map((match) => match[0]);
}

function headers(table) {
  return [...table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((match) => match[1].trim());
}

function firstRowLabels(table) {
  const body = table.slice(table.indexOf('<tbody'));
  const firstTr = body.match(/<tr\b[\s\S]*?<\/tr>/)[0];
  return [...firstTr.matchAll(/data-label="([^"]+)"/g)].map((match) => match[1]);
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function get(port, urlPath, cookie = '') {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    headers: cookie ? { cookie } : {},
    redirect: 'manual',
  });
  return { status: res.status, text: await res.text() };
}

function makeStore({ rows = [], contributions = [], filter = null } = {}) {
  const user = { id: crypto.randomUUID(), email: 'polish@example.com', handle: 'handle-one', display_name: null };
  const sessions = new Map();
  return {
    user,
    sessions,
    async leaderboard(filters) {
      const list = filter ? rows.filter((row) => filter(row, filters)) : rows;
      return list;
    },
    async folds() {
      return [];
    },
    async filterOptions() {
      return { efforts: ['low'], tools: ['opencode'], kinds: [] };
    },
    async getSessionUser(id, now) {
      const entry = sessions.get(id);
      return entry && entry.expiresAt > now ? user : null;
    },
    async listContributions() {
      return contributions;
    },
    async getUser() {
      return user;
    },
    async listPasskeys() {
      return [{ id: 'passkey-1' }];
    },
    async health() {
      return true;
    },
  };
}

async function signedInCookie(store) {
  const id = crypto.randomUUID();
  store.sessions.set(id, { expiresAt: Date.now() + 60000 });
  return `roostr_user=${session.signSessionId(SECRET, id)}`;
}

// ---- J10: the confidence column carried no information ---------------------

test('J10 the leaderboard drops the always-high confidence column', () => {
  const rows = [leaderRow({ model: 'a' }), leaderRow({ model: 'b' }), leaderRow({ model: 'c' })];
  const html = renderPage({ rows, filters: { minRuns: 20 } });
  assert.equal(html.includes('Confidence'), false);
  assert.equal(html.includes('confidence-'), false);
});

test('J10 every leaderboard header equals its card label', () => {
  const html = renderPage({ rows: [leaderRow()], filters: { minRuns: 20 } });
  const [table] = tables(html);
  assert.deepEqual(headers(table), firstRowLabels(table));
  assert.deepEqual(headers(table), [
    'Rank',
    'Model',
    'Tool',
    'Effort',
    'Run count',
    'Pass rate',
    'Anomalies',
    'Cost/pass',
    'Signed share',
    'Last run',
  ]);
});

// ---- J11: contributor identity ---------------------------------------------

test('J11 a contributor handle links to the leaderboard with that handle', () => {
  const page = modelPage({
    contributors: [
      { handle: 'a-one', runs: 5 },
      { handle: 'b-two', runs: 3 },
    ],
    recent: [
      { ...raw(), id: ROW_ID, at: '2026-11-25T11:00:00.000Z', task_label: 'x', outcome: 'pass', handle: 'a-one' },
    ],
  });
  const html = renderModelPage(page);
  assert.ok(html.includes('handle=a-one'), 'the handle is in the destination');
  assert.ok(html.includes('handle=b-two'), 'a second handle is a distinct destination');
  assert.ok(html.includes('/leaderboard?tool=opencode&amp;handle=a-one'));
});

test('J11 a handle filter joins keys, names the handle and excludes folds', async () => {
  const live = aggregateQuery({ kind: null, effort: null, tool: 'opencode', minRuns: 0, handle: 'a-one' });
  assert.ok(live.text.includes('join keys k on k.id = pc.key_id'));
  assert.ok(live.text.includes('k.handle = $'));
  assert.deepEqual(live.params, ['opencode', 'a-one']);

  const folds = aggregateQuery({ kind: null, effort: null, tool: null, minRuns: 0, handle: 'a-one' }, { folds: true });
  assert.ok(folds.text.includes('where false'));
  assert.deepEqual(folds.params, []);

  const store = makeStore({
    rows: [raw({ model: 'model-a', handle: 'a-one' }), raw({ model: 'model-b', handle: 'b-two' })],
    filter: (row, filters) => !filters.handle || row.handle === filters.handle,
  });
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const a = await get(port, '/leaderboard?tool=opencode&handle=a-one&minRuns=0');
    const b = await get(port, '/leaderboard?tool=opencode&handle=b-two&minRuns=0');
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.ok(a.text.includes('Runs from handle <span class="handle">a-one</span>'));
    assert.ok(a.text.includes('model-a'));
    assert.equal(a.text.includes('model-b'), false);
    assert.ok(b.text.includes('Runs from handle <span class="handle">b-two</span>'));
    assert.ok(b.text.includes('model-b'));
    assert.equal(b.text.includes('model-a'), false);
    // The chip is removable and drops only the handle.
    assert.ok(a.text.includes('class="chip-remove"'));
    assert.ok(a.text.includes('Handle <span class="handle">a-one</span>'));
  } finally {
    server.close();
  }
});

test('parseFilters keeps a handle and bounds it', () => {
  assert.equal(parseFilters(new URLSearchParams('handle=abcd-efgh')).handle, 'abcd-efgh');
  assert.equal(parseFilters(new URLSearchParams(`handle=${'x'.repeat(200)}`)).handle, null);
  assert.equal(parseFilters(new URLSearchParams()).handle, null);
  assert.equal(DEFAULT_MIN_RUNS, 20);
});

// ---- J12: display name wording ---------------------------------------------

test('J12 settings does not promise a public leaderboard name', async () => {
  const store = makeStore();
  const cookie = await signedInCookie(store);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const page = await get(port, '/user/settings', cookie);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('The public leaderboard shows the key handle, not this name.'));
    assert.equal(page.text.includes('Public only when you set one'), false);
    assert.equal(/verified/i.test(page.text), false, 'settings calls a claimed key claimed');
  } finally {
    server.close();
  }
});

// ---- J15: the personal share stat was 100 percent by construction ----------

test('J15 the personal board has no always-100-percent share stat', () => {
  const html = boardHtml({
    totals: { runs: 4, first_try_pass: 2, rework: 3, spend_usd: 0.25, verified_runs: 4 },
    keys: [{ id: 'key-1', handle: 'key-one' }],
    recent: [recentFrom(settingsRow())],
  });
  assert.equal(html.includes('Verified share'), false);
  assert.equal(html.includes('100.0%'), false);
  assert.ok(html.includes('<dt>First-try pass rate</dt>'));
});

// ---- J20: claim wording is "claimed", not "verified" -----------------------

test('J20 no public page calls a claimed key or share "verified"', () => {
  const pages = [
    renderPage({ rows: [leaderRow()], filters: { minRuns: 20 } }),
    renderModelPage(modelPage()),
    boardHtml({ totals: { runs: 2 }, keys: [{ id: 'k', handle: 'h' }], recent: [recentFrom(settingsRow())] }),
  ];
  for (const html of pages) {
    assert.equal(/verified/i.test(html), false, 'claim state is never called verified');
  }
});

// ---- J21: the effort table header matched its cards -------------------------

test('J21 the effort and kind headers equal their card labels', () => {
  const html = renderModelPage(modelPage());
  const found = tables(html);
  assert.equal(found.length, 3);
  for (const table of found) {
    assert.deepEqual(headers(table), firstRowLabels(table));
  }
  assert.ok(headers(found[0]).includes('Effort'));
  assert.ok(headers(found[1]).includes('Kind'));
  assert.equal(headers(found[0]).includes('Group'), false);
});

// ---- J22: a provisional rank is a non-empty marker -------------------------

test('J22 a provisional row renders n/a in the rank cell', () => {
  const provisional = buildRow(raw({ model: 'rare', runs: 2, first_try_pass: 1 }), 20);
  assert.equal(provisional.rank, null);
  const html = renderPage({ rows: [], provisional: [provisional], filters: { minRuns: 20 } });
  assert.ok(html.includes('<td data-label="Rank" class="num rank">n/a</td>'));
});

// ---- J9: the settings run row had five tracks for six children -------------

test('J9 the settings run grid has a track for every child', async () => {
  const store = makeStore({ contributions: [settingsRow()] });
  const cookie = await signedInCookie(store);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const page = await get(port, '/user/settings', cookie);
    const item = page.text.match(/<li class="run[^"]*">([\s\S]*?)<\/li>/);
    assert.ok(item, 'the run list renders an item');
    const children = item[1].match(/<span class="(?:model|tag|meta)"|<button/g) || [];
    assert.equal(children.length, 6, 'six direct children in the run item');
  } finally {
    server.close();
  }

  const rule = SETTINGS_CSS.match(/\.run\s*\{[^}]*\}/)[0];
  assert.ok(rule.includes('repeat(4, minmax(4rem, 0.7fr))'), 'four middle tracks plus the name and action');
  assert.equal(rule.includes('repeating(3'), false);
});

// ---- J13: the welcome panel was never read ---------------------------------

test('J13 a fresh claim gets a server-rendered welcome panel', async () => {
  const store = makeStore();
  const cookie = await signedInCookie(store);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const welcome = await get(port, '/user/settings?welcome=1', cookie);
    assert.equal(welcome.status, 200);
    assert.ok(welcome.text.includes('<h2>Welcome</h2>'));
    assert.ok(welcome.text.includes('roostr share status'));
    assert.ok(welcome.text.includes('roostr share sync'));
    assert.ok(welcome.text.includes('href="/user/"'));
    assert.equal(welcome.text.includes('<script>roostr share'), false);

    const plain = await get(port, '/user/settings', cookie);
    assert.equal(plain.text.includes('<h2>Welcome</h2>'), false);
  } finally {
    server.close();
  }
});

// ---- J14: claim empty states name the next action --------------------------

test('J14 the board empty state names the commands and the settings link', () => {
  const html = boardHtml();
  assert.ok(html.includes('No key is claimed yet'));
  assert.ok(html.includes('data-form="claim"'));
  assert.ok(html.includes('roostr share status'));
  assert.ok(html.includes('roostr share sync'));
  assert.ok(html.includes('href="/user/settings"'));
});

test('J14 the settings empty run list points at the on-page form', async () => {
  const store = makeStore();
  const cookie = await signedInCookie(store);
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const page = await get(port, '/user/settings', cookie);
    assert.ok(page.text.includes('Claim a share key below'));
  } finally {
    server.close();
  }
});

// ---- J16: the public empty state names commands and the repo ---------------

test('J16 the public empty state names both commands and links the repo', () => {
  const html = renderPage({ rows: [], provisional: [] });
  assert.ok(html.includes('roostr share status'));
  assert.ok(html.includes('roostr share sync'));
  assert.ok(html.includes('https://github.com/mandoworks/roostr'));

  const filtered = renderPage({ rows: [], filters: { kind: null, effort: 'low', tool: null, minRuns: 20 } });
  assert.ok(filtered.includes('Reset the filters'));
});

// ---- J17: the model link is visible at rest --------------------------------

test('J17 the model link is underlined at rest', () => {
  const rule = STYLE_CSS.match(/\.model-link\s*\{[^}]*\}/)[0];
  assert.ok(/text-decoration:\s*underline/.test(rule));
  const row = leaderRow();
  row.href = '/m/opencode/model';
  const html = renderPage({ rows: [row], filters: { minRuns: 20 } });
  assert.ok(html.includes('<a class="model-link" href="/m/opencode/model">'));
});

// ---- N5: the anomaly badge is focusable with a name ------------------------

test('N5 the anomaly badge is focusable and carries an accessible name', () => {
  const html = renderPage({ rows: [leaderRow({ anomaly_runs: 3 })], filters: { minRuns: 20 } });
  assert.match(
    html,
    /<span class="anomaly" title="duration or rework outside the normal range" tabindex="0">3<span class="sr-only"> anomalous runs<\/span>/
  );

  const model = renderModelPage(modelPage({ patternRows: [raw({ anomaly_runs: 2 })] }));
  assert.match(model, /<span class="anomaly" title="[^"]+" tabindex="0">2<span class="sr-only"> anomalies<\/span>/);

  const board = boardHtml({ recent: [recentFrom(settingsRow({ anomaly: true }))] });
  assert.match(board, /<span class="tag anomaly" tabindex="0" title="[^"]+">anomaly<span class="sr-only"> run<\/span>/);
});

// ---- N6: the legend explains a provisional-only page -----------------------

test('N6 the legend renders when either table has rows', () => {
  const provisional = buildRow(raw({ model: 'rare', runs: 2 }), 20);
  const onlyProvisional = renderPage({ rows: [], provisional: [provisional], filters: { minRuns: 20 } });
  assert.ok(onlyProvisional.includes('class="legend"'));

  const empty = renderPage({ rows: [], provisional: [] });
  assert.equal(empty.includes('class="legend"'), false);
});

// ---- N7: only one label per cell in card mode ------------------------------

test('N7 the mobile header leaves the accessibility tree and cells keep labels', () => {
  const mobileStart = STYLE_CSS.indexOf('@media (max-width: 45rem)');
  assert.ok(mobileStart > -1);
  const mobile = STYLE_CSS.slice(mobileStart);
  assert.match(mobile, /thead\s*\{[^}]*visibility:\s*hidden/);
  assert.match(mobile, /td::before\s*\{[^}]*content:\s*attr\(data-label\)/);

  const html = renderPage({ rows: [leaderRow()], filters: { minRuns: 20 } });
  assert.ok(html.includes('<td data-label="Rank" class="num rank">'));
});

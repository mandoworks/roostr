'use strict';

// Accessibility contract for every rendered table page: a caption, scoped
// column headers, one announced sort state, a first skip link, a focusable
// main, and a text alternative for every badge that leans on colour.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { buildRow, DEFAULT_MIN_RUNS } = require('../lib/leaderboard');
const { MIN_SAMPLE, buildModelPage } = require('../lib/model-page');
const { renderPage } = require('../lib/render');
const { renderModelPage, renderNotFound } = require('../lib/render-model');
const renderUser = require('../lib/render-user');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const BOARD_TEMPLATE = fs.readFileSync(path.join(PUBLIC_DIR, 'user', 'board.html'), 'utf8');

function leaderboardRow(overrides = {}) {
  const raw = {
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
  return { ...buildRow(raw, 0), rank: 1 };
}

function modelPage() {
  return buildModelPage({
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    minRuns: MIN_SAMPLE,
    nowMs: Date.parse('2026-11-25T12:00:00.000Z'),
    generatedAt: '2026-11-25T12:00:00.000Z',
    patternRows: [
      {
        tool: 'opencode',
        model: 'explabs/deepseek-v4.1-flash',
        effort: 'low',
        kind: 'feature',
        runs: 40,
        first_try_pass: 20,
        passed: 24,
        failed: 14,
        blocked: 2,
        anomaly_runs: 1,
        verified_runs: 10,
        cost_runs: 40,
        total_cost_usd: 2,
        median_duration_ms: 65000,
        last_at: '2026-11-25T11:00:00.000Z',
      },
    ],
    recent: [
      {
        id: 'row-1',
        at: '2026-11-25T11:00:00.000Z',
        task_label: 'Fix the login timeout',
        kind: 'feature',
        effort: 'low',
        outcome: 'pass',
        duration_ms: 65000,
        cost_usd: 0.1,
        anomaly: true,
        verified: true,
        handle: 'someone',
      },
    ],
    contributors: [{ handle: 'someone', runs: 12 }],
  });
}

function boardHtml() {
  return renderUser.renderSignedIn({
    template: BOARD_TEMPLATE,
    userRow: { handle: 'someone', display_name: null },
    data: {
      totals: { runs: 2, passRate: 0.5, rework: 0, spendUsd: 0.2, verifiedShare: 0.5 },
      keys: [{ id: 'key-1', handle: 'key-one' }],
      breakdown: [
        { tool: 'opencode', model: 'a/model', effort: 'low', runs: 2, passRate: 0.5, spendUsd: 0.2, rework: 0 },
      ],
      recent: [
        {
          id: 'row-1',
          at: '2026-11-25T11:00:00.000Z',
          host: 'laptop',
          tool: 'opencode',
          model: 'a/model',
          effort: 'low',
          kind: 'feature',
          taskLabel: 'Fix the login timeout',
          outcome: 'pass',
          durationMs: 65000,
          rework: 0,
          tokens: 1200,
          costUsd: 0.1,
          anomaly: true,
          signed: true,
          private: false,
        },
      ],
    },
  });
}

function pages() {
  return {
    leaderboard: renderPage({
      rows: [leaderboardRow()],
      provisional: [leaderboardRow({ model: 'rare', runs: 2 })],
      filters: { effort: null, tool: null, minRuns: DEFAULT_MIN_RUNS },
    }),
    model: renderModelPage(modelPage()),
    notFound: renderNotFound('opencode', 'missing'),
    board: boardHtml(),
  };
}

function tables(html) {
  return [...html.matchAll(/<table\b[\s\S]*?<\/table>/g)].map((match) => match[0]);
}

function headerCells(table) {
  return [...table.matchAll(/<th\b[^>]*>[\s\S]*?<\/th>/g)].map((match) => match[0]);
}

function bodyOf(html) {
  const start = html.indexOf('<body');
  return html.slice(start);
}

test('every table has a caption and scoped column headers', () => {
  const rendered = pages();
  for (const [name, html] of Object.entries(rendered)) {
    const found = tables(html);
    assert.ok(found.length > 0 || name === 'notFound', `${name} renders at least one table`);
    for (const table of found) {
      const caption = table.match(/<caption>([\s\S]*?)<\/caption>/);
      assert.ok(caption, `${name}: table has a caption`);
      assert.notEqual(caption[1].trim(), '', `${name}: caption is not empty`);
      assert.ok(table.indexOf('<caption>') < table.indexOf('<thead'), `${name}: caption precedes headers`);
      const cells = headerCells(table);
      assert.ok(cells.length > 0, `${name}: headers exist`);
      for (const cell of cells) {
        assert.match(cell, /scope="col"/, `${name}: every header is scoped to its column`);
      }
    }
  }
});

test('only the sorted column carries an ascending or descending sort', () => {
  const audit = (name, html, expectedColumn) => {
    const states = [...html.matchAll(/aria-sort="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(states.length > 0, `${name}: aria-sort is present`);
    const active = states.filter((state) => state !== 'none');
    assert.deepEqual(
      active,
      expectedColumn,
      `${name}: exactly the sorted column is announced as sorted`
    );
    assert.ok(states.every((state) => ['ascending', 'descending', 'none'].includes(state)));
  };

  // The default leaderboard sort is pass rate descending, once per table.
  const leaderboard = renderPage({ rows: [leaderboardRow()], filters: { minRuns: 0 } });
  const sortHeaders = headerCells(tables(leaderboard)[0]);
  const passRate = sortHeaders.find((cell) => cell.includes('Pass rate'));
  assert.match(passRate, /aria-sort="descending"/);
  assert.equal(sortHeaders.filter((cell) => /aria-sort="(ascending|descending)"/.test(cell)).length, 1);
  for (const cell of sortHeaders.filter((item) => item !== passRate)) {
    assert.match(cell, /aria-sort="none"/);
  }

  // A caller-supplied sort moves the state and flips the direction.
  const byRuns = renderPage({
    rows: [leaderboardRow()],
    filters: { minRuns: 0 },
    sort: { column: 'runs', direction: 'asc' },
  });
  const runsHeader = headerCells(tables(byRuns)[0]).find((cell) => cell.includes('Run count'));
  assert.match(runsHeader, /aria-sort="ascending"/);

  const model = renderModelPage(modelPage());
  const modelTables = tables(model);
  assert.equal(modelTables.length, 3);
  audit('model effort table', modelTables[0], ['ascending']);
  audit('model kind table', modelTables[1], ['ascending']);
  audit('model recent table', modelTables[2], ['descending']);
  audit('board breakdown', tables(boardHtml())[0], ['descending']);
  audit('board recent', tables(boardHtml())[1], ['descending']);
});

test('the skip link is the first focusable element and main is focusable by id', () => {
  for (const [name, html] of Object.entries(pages())) {
    const body = bodyOf(html);
    const firstAnchor = body.indexOf('<a ');
    const firstButton = body.indexOf('<button');
    const firstInput = body.indexOf('<input');
    const firstFocusable = [firstAnchor, firstButton, firstInput]
      .filter((index) => index >= 0)
      .sort((a, b) => a - b)[0];
    assert.ok(firstAnchor >= 0 && firstFocusable === firstAnchor, `${name}: skip link is first`);
    assert.match(body.slice(firstAnchor, firstAnchor + 80), /^<a class="skip-link" href="#main">/, name);
    assert.equal(html.split('href="#main"').length - 1, 1, `${name}: one skip link`);
    assert.match(html, /<main id="main" tabindex="-1">/, `${name}: main is the skip target`);
  }
});

test('the not-found page keeps the skip link and the main target', () => {
  const html = renderNotFound();
  assert.match(html, /<a class="skip-link" href="#main">/);
  assert.match(html, /<main id="main" tabindex="-1">/);
});

test('badges carry text, not just a colour or a title', () => {
  const leaderboard = renderPage({ rows: [leaderboardRow()], filters: { minRuns: 0 } });
  assert.match(leaderboard, /<span class="anomaly"[^>]*>\s*1<span class="sr-only"> anomalous runs<\/span>/);
  const none = renderPage({ rows: [leaderboardRow({ anomaly_runs: 0 })], filters: { minRuns: 0 } });
  assert.match(none, /<span class="anomaly none">0<span class="sr-only"> anomalous runs<\/span>/);

  const provisional = renderModelPage(
    buildModelPage({
      tool: 'opencode',
      model: 'rare/model',
      minRuns: MIN_SAMPLE,
      patternRows: [
        {
          tool: 'opencode',
          model: 'rare/model',
          effort: 'low',
          kind: 'feature',
          runs: 1,
          first_try_pass: 1,
          passed: 1,
          failed: 0,
          blocked: 0,
          anomaly_runs: 0,
        },
      ],
    })
  );
  assert.match(provisional, /provisional<span class="sr-only"> row, under the minimum run count<\/span>/);

  const model = renderModelPage(modelPage());
  assert.match(model, /class="tag anomaly"[^>]*>anomaly<span class="sr-only"> run<\/span>/);
  assert.match(model, /class="tag signed"[^>]*>signed<span class="sr-only"> by a claimed key<\/span>/);

  const board = boardHtml();
  assert.match(board, /class="tag anomaly"[^>]*>anomaly<span class="sr-only"> run<\/span>/);
  assert.match(board, /class="tag signed"[^>]*>signed<span class="sr-only"> by a claimed key<\/span>/);
});

test('a linking cell is one link, never nested or duplicated to the same target', () => {
  for (const [name, html] of Object.entries(pages())) {
    assert.equal(/<a\b[^>]*>\s*<a\b/.test(html), false, `${name}: no nested anchors`);
    for (const cell of html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)) {
      const hrefs = [...cell[1].matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
      assert.equal(new Set(hrefs).size, hrefs.length, `${name}: no duplicate target in one cell`);
    }
  }
});

test('card mode keeps reading order and every cell keeps its label', () => {
  for (const [name, html] of Object.entries(pages())) {
    for (const cell of html.matchAll(/<td\b([^>]*)>/g)) {
      assert.match(cell[1], /data-label="[^"]+"/, `${name}: every cell has a data-label`);
    }
  }

  // The small-screen rules keep the header row in the tree instead of removing
  // it with display:none, and repeat the label into each card row.
  const style = fs.readFileSync(path.join(PUBLIC_DIR, 'style.css'), 'utf8');
  const board = fs.readFileSync(path.join(PUBLIC_DIR, 'user', 'board.css'), 'utf8');
  for (const [name, css] of [
    ['style.css', style],
    ['board.css', board],
  ]) {
    assert.match(css, /td::before\s*\{[^}]*content:\s*attr\(data-label\)/, `${name}: labels repeat in cards`);
    assert.match(css, /thead\s*\{[^}]*clip-path:\s*inset\(50%\)/, `${name}: hidden header stays readable`);
    assert.equal(/thead\s*\{[^}]*display:\s*none/.test(css), false, `${name}: no header display:none`);
  }
});

test('every page stylesheet has a visible focus ring and no bare outline reset', () => {
  for (const file of ['style.css', 'model.css', 'user/board.css', 'user/settings.css']) {
    const css = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
    assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--accent\)/, `${file}: focus ring`);
    assert.match(css, /\.skip-link\s*\{/, `${file}: skip link style`);
    assert.match(css, /\.sr-only\s*\{/, `${file}: visually hidden text style`);
    assert.equal(/outline:\s*none/.test(css), false, `${file}: no bare outline:none`);
  }
});

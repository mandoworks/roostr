'use strict';
// The models tab (TUI) and the Models view (web control UI): evidence rows,
// pin and disable actions, empty state, and a failing API that still renders.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function loadBoard() {
  return require(path.join(ROOT, 'src', 'board'));
}

const ui = require(path.join(ROOT, 'src', 'ui'));

function emptyModel() {
  return { rows: [], crews: [], crewChecks: [], hostMem: null, now: Date.now() };
}

function buildEmptyModel(board) {
  const now = Date.now();
  return board.buildModel({
    snap: { workspaces: [], panes: [], agents: [] },
    agents: [],
    screens: {},
    reports: {},
    rss: {},
    crewFor: () => null,
    trust: {},
    mem: { tags: {}, status: {} },
    now,
  });
}

function baseConfig() {
  return {
    version: 1,
    tools: ['claude', 'opencode'],
    customTools: [],
    disabledModels: [],
    defaultTool: 'claude',
    headName: 'auto',
    headLanguage: 'en',
    models: { fast: 'gemini-4-low', balanced: 'flash-cheap', reasoning: '' },
    taskKinds: { docs: { tool: 'opencode', model: 'mimo-fast', fallbacks: [], effort: 'low' } },
    roles: { worker: { tool: 'claude', model: '', effort: 'medium' } },
    grillSkill: { mode: 'recommended', command: '' },
    orchestration: { enabled: true },
  };
}

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-models-ui-'));
  const stateDir = path.join(dir, 'state');
  const orch = path.join(dir, 'docs', 'orchestration');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(orch, { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'orchestration-plan.md'), '# Plan\n');
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(baseConfig(), null, 2));
  process.env.ROOSTR_STATE_DIR = stateDir;
  process.env.ROOSTR_SUMMARY = path.join(stateDir, 'summary.json');
  process.env.ROOSTR_CONFIG = cfgFile;
  const summary = {
    generated_at: '2026-11-25T10:00:00.000Z',
    days: 30,
    runs: 20,
    by_kind_model_effort: {
      feature: {
        'sonnet-strong': {
          medium: { count: 10, first_try_pass_rate: 90, avg_cost_usd: 0.4, avg_rework: 0 },
          low: { count: 4, first_try_pass_rate: 50, avg_cost_usd: 0.1, avg_rework: 1 },
        },
        'flash-cheap': {
          low: { count: 6, first_try_pass_rate: 100, avg_cost_usd: 0.02, avg_rework: 0 },
        },
      },
    },
    by_model: {
      'sonnet-strong': { count: 14, first_try_pass_rate: 78, avg_cost_usd: 0.31, avg_rework: 0.3 },
      'flash-cheap': { count: 6, first_try_pass_rate: 100, avg_cost_usd: 0.02, avg_rework: 0 },
    },
  };
  fs.writeFileSync(path.join(stateDir, 'summary.json'), JSON.stringify(summary));
  const restore = () => {
    delete process.env.ROOSTR_STATE_DIR;
    delete process.env.ROOSTR_SUMMARY;
    delete process.env.ROOSTR_CONFIG;
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, stateDir, cfgFile, restore };
}

function readConfig(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('TUI: the orchestrate hub has a fifth models tab after setup', () => {
  const board = loadBoard();
  ui.setColor(false);
  const m = buildEmptyModel(board);
  const st = board.orchestrateState(m, baseConfig(), [], 'tasks', ROOT);
  const out = board.render(m, { width: 150, orchestrate: st });
  assert.match(out, /\[1 tasks · advisor\] \[2 analytics · summary\] \[3 daemon · plan\] \[4 setup\] \[5 models\]/);
  board.orchestrateKey(st, '5', m);
  assert.equal(st.tab, 'models');
  board.orchestrateKey(st, '4', m);
  assert.equal(st.tab, 'setup', 'the existing 4 key still opens setup');
  board.orchestrateKey(st, '\t', m);
  assert.equal(st.tab, 'models', 'tab cycles on to the new last tab');
});

test('TUI: models rows carry runs, first-try pass, $/pass, confidence and a pinned badge', () => {
  const w = workspace();
  try {
    const board = loadBoard();
    ui.setColor(false);
    const m = emptyModel();
    const st = board.orchestrateState(m, baseConfig(), [], 'models', w.dir);
    st.models.targetIndex = 0;
    const out = board.render(m, { width: 130, orchestrate: st });
    assert.match(out, /MODELS/);
    assert.match(out, /pin tier/);
    assert.match(out, /sonnet-strong/);
    assert.match(out, /flash-cheap/);
    assert.match(out, /runs +first-try +\$\/pass +conf/);
    assert.match(out, /10 +90% +\$0\.44 +high/);
    assert.match(out, /flash-cheap.*\[pinned\]/, 'a config pin gets its badge');
    // The default sort is runs, descending.
    assert.ok(out.indexOf('sonnet-strong') < out.indexOf('flash-cheap'));
  } finally {
    w.restore();
  }
});

test('TUI: p pins the selected row to the selected tier and writes the config', () => {
  const w = workspace();
  try {
    const board = loadBoard();
    ui.setColor(false);
    const m = emptyModel();
    const st = board.orchestrateState(m, baseConfig(), [], 'models', w.dir);
    st.models.rows = board.modelRouteVisible(st.models, st.setup.config);
    st.models.sel = st.models.rows.findIndex((r) => r.model === 'sonnet-strong');
    st.models.targetIndex = 2; // reasoning
    board.orchestrateKey(st, 'p', m);
    assert.match(st.models.notice, /pinned sonnet-strong to reasoning/);
    assert.match(board.render(m, { width: 130, orchestrate: st }), /✓ pinned sonnet-strong to reasoning/);
    assert.equal(readConfig(w.cfgFile).models.reasoning, 'sonnet-strong');
    assert.equal(readConfig(w.cfgFile).models.fast, 'gemini-4-low', 'other tiers are untouched');
  } finally {
    w.restore();
  }
});

test('TUI: d disables and enables a model, and a disabled model refuses a pin inline', () => {
  const w = workspace();
  try {
    const board = loadBoard();
    ui.setColor(false);
    const m = emptyModel();
    const st = board.orchestrateState(m, baseConfig(), [], 'models', w.dir);
    st.models.rows = board.modelRouteVisible(st.models, st.setup.config);
    st.models.sel = st.models.rows.findIndex((r) => r.model === 'flash-cheap');
    board.orchestrateKey(st, 'd', m);
    assert.deepEqual(readConfig(w.cfgFile).disabledModels, ['flash-cheap']);
    assert.match(st.models.notice, /disabled flash-cheap/);

    st.models.sel = st.models.rows.findIndex((r) => r.model === 'flash-cheap');
    board.orchestrateKey(st, 'p', m);
    assert.match(st.models.error, /flash-cheap is disabled/);
    assert.match(board.render(m, { width: 130, orchestrate: st }), /flash-cheap is disabled/);
    assert.equal(readConfig(w.cfgFile).models.fast, 'gemini-4-low', 'the pin did not land');

    board.orchestrateKey(st, 'd', m);
    assert.deepEqual(readConfig(w.cfgFile).disabledModels, []);
    assert.match(st.models.notice, /enabled flash-cheap/);
  } finally {
    w.restore();
  }
});

test('TUI: enter opens a detail with rationale and last used, esc closes it first', () => {
  const w = workspace();
  try {
    const board = loadBoard();
    ui.setColor(false);
    const m = emptyModel();
    const st = board.orchestrateState(m, baseConfig(), [], 'models', w.dir);
    st.models.rows = board.modelRouteVisible(st.models, st.setup.config);
    st.models.sel = st.models.rows.findIndex((r) => r.model === 'sonnet-strong');
    board.orchestrateKey(st, '\r', m);
    const out = board.render(m, { width: 130, orchestrate: st });
    assert.match(out, /DETAIL/);
    assert.match(out, /last used/);
    assert.match(out, /90% first try/);
    assert.ok(!board.orchestrateKey(st, '\x1b', m), 'esc closes the detail, not the hub');
    assert.equal(st.models.open, false);
    assert.deepEqual(board.orchestrateKey(st, '\x1b', m), { cancel: true }, 'a second esc closes the hub');
  } finally {
    w.restore();
  }
});

test('TUI: min runs filters rows and the empty state shows config models with 0 runs', () => {
  const w = workspace();
  try {
    const board = loadBoard();
    ui.setColor(false);
    const m = emptyModel();
    const st = board.orchestrateState(m, baseConfig(), [], 'models', w.dir);
    st.models.rows = board.modelRouteVisible(st.models, st.setup.config);
    board.orchestrateKey(st, 'm', m);
    assert.equal(st.models.minRuns, 3);
    const kept = board.render(m, { width: 130, orchestrate: st });
    assert.match(kept, /sonnet-strong low/, 'the 4-run tuple is still at or above 3');
    board.orchestrateKey(st, 'm', m);
    assert.equal(st.models.minRuns, 10);
    const filtered = board.render(m, { width: 130, orchestrate: st });
    assert.match(filtered, /sonnet-strong/);
    assert.doesNotMatch(filtered, /flash-cheap/, 'the 6-run tuple drops below 10');

    fs.rmSync(process.env.ROOSTR_SUMMARY);
    st.models.minRuns = 0;
    st.models.rows = board.modelRouteVisible(st.models, st.setup.config);
    assert.ok(st.models.rows.length >= 2, 'config models come back with no evidence');
    assert.ok(st.models.rows.every((r) => r.runs === 0 && r.evidence === false));
    const empty = board.render(m, { width: 130, orchestrate: st });
    assert.match(empty, /no evidence yet/);
    assert.match(empty, /gemini-4-low/);
    assert.match(empty, /mimo-fast/);
    assert.match(empty, /\[pinned\]/);
  } finally {
    w.restore();
  }
});

test('TUI: o flips the sort direction without leaving the models tab', () => {
  const board = loadBoard();
  ui.setColor(false);
  const m = buildEmptyModel(board);
  const st = board.orchestrateState(m, baseConfig(), [], 'models', ROOT);
  assert.equal(st.models.sortDir, -1);
  board.orchestrateKey(st, 'o', m);
  assert.equal(st.models.sortDir, 1);
  assert.equal(st.tab, 'models');
});

test('TUI: mouse regions for rows, pin, disable and pin targets', () => {
  const w = workspace();
  try {
    const board = loadBoard();
    ui.setColor(false);
    const m = emptyModel();
    const st = board.orchestrateState(m, baseConfig(), [], 'models', w.dir);
    const hits = [];
    board.render(m, { width: 130, orchestrate: st, hits });
    assert.ok(hits.some((h) => h.action === 'orch-model-row'));
    assert.ok(hits.some((h) => h.action === 'orch-model-pin'));
    assert.ok(hits.some((h) => h.action === 'orch-model-disable'));
    assert.ok(hits.some((h) => h.action === 'orch-model-target'));
  } finally {
    w.restore();
  }
});

test('TUI: the spawn badge marks a pinned kind model but keeps the empirical numbers', () => {
  const board = loadBoard();
  ui.setColor(false);
  const cfg = baseConfig();
  const rec = require(path.join(ROOT, 'src', 'advisor')).recommend('write docs', null, null, { kind: 'docs', config: cfg });
  const st = board.spawnState({ task: 'write docs', kind: 'docs', config: cfg, recommendation: rec });
  assert.equal(st.model, 'mimo-fast', 'the pinned kind model is the default');
  assert.match(board.spawnBadge(st), /^\[pinned\] opencode \/ mimo-fast \/ low \[/);
});

// ---------------------------------------------------------------- web screen

function loadWeb() {
  const elements = new Map();
  const makeEl = (tag) => {
    const el = {
      tagName: tag,
      children: [],
      className: '',
      textContent: '',
      title: '',
      type: '',
      value: '',
      open: false,
      classList: { toggle() {}, add() {}, remove() {} },
      appendChild(child) { el.children.push(child); return child; },
      addEventListener() {},
      setAttribute() {},
    };
    return el;
  };
  const document = {
    body: { classList: { add() {}, remove() {} } },
    addEventListener() {},
    createElement: makeEl,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl('div'));
      return elements.get(id);
    },
    querySelectorAll() { return []; },
  };
  const window = {};
  const src = fs.readFileSync(path.join(ROOT, 'dashboard', 'public', 'control', 'app.js'), 'utf8');
  new Function('window', 'document', 'fetch', src)(window, document, () => Promise.reject(new Error('offline')));
  return { api: window.__roostrModels, document };
}

function textOf(el) {
  return `${el.textContent || ''}${(el.children || []).map(textOf).join('')}`;
}

test('web: the Models view sits next to Monitor and Approvals and is wired to the API', () => {
  const html = fs.readFileSync(path.join(ROOT, 'dashboard', 'public', 'control', 'index.html'), 'utf8');
  assert.match(html, /data-page="monitor"/);
  assert.match(html, /data-page="approvals"/);
  assert.match(html, /data-page="models"/);
  assert.match(html, /id="models-details"/);
  assert.match(html, /id="provider-health"/);
  assert.match(html, /id="models-min-runs"/);
  assert.match(html, /id="models-tool-filter"/);
  assert.match(html, /id="models-effort-filter"/);

  const app = fs.readFileSync(path.join(ROOT, 'dashboard', 'public', 'control', 'app.js'), 'utf8');
  assert.match(app, /\/agents\/api\/models\/pin/);
  assert.match(app, /\/agents\/api\/models\/disable/);
  assert.match(app, /\/agents\/api\/models'/);
  assert.match(app, /sort-button/);
  assert.match(app, /Pin refused/);

  const css = fs.readFileSync(path.join(ROOT, 'dashboard', 'public', 'control', 'style.css'), 'utf8');
  assert.match(css, /body\.page-models/);
  assert.match(css, /\.badge\.confidence-high/);
  assert.match(css, /\.provider-strip/);
});

test('web: a failing API renders the error instead of a blank screen', () => {
  const { api, document } = loadWeb();
  api.state.modelsData = null;
  api.state.modelsError = 'models are down';
  api.renderModels();
  const content = textOf(document.getElementById('models-content'));
  assert.match(content, /models are down/);
  assert.match(content, /Retry/);
});

test('web: the empty state keeps 0-run config models and marks them pinnable', () => {
  const { api } = loadWeb();
  const payload = api.normalizeModelsPayload({ stats: [], config: { tiers: { fast: 'gemini-low' }, kinds: { docs: { model: 'mimo' } } } });
  assert.equal(payload.empty, true);
  assert.equal(payload.rows.length, 2);
  assert.ok(payload.rows.every((r) => r.runs === 0 && r.evidence === false));
  const { rows } = api.modelsRows(payload, { minRuns: 0, tool: 'all', effort: 'all' });
  assert.equal(rows.length, 2);
  assert.ok(api.pinTargets(payload.config).some((t) => t.scope === 'kind' && t.key === 'docs'));
});

test('web: rows sort by a chosen column and filter by tool, effort and min runs', () => {
  const { api } = loadWeb();
  const payload = api.normalizeModelsPayload({
    stats: [
      { tool: 'a', model: 'slow-pass', effort: 'low', runs: 10, firstTryPass: 9, avgCostUsd: 1 },
      { tool: 'b', model: 'fast-pass', effort: 'high', runs: 4, firstTryPass: 2, avgCostUsd: 0.1 },
    ],
    config: {},
  });
  const byPass = api.modelsRows(payload, { sort: 'pass', dir: 'desc' });
  assert.deepEqual(byPass.rows.map((r) => r.model), ['slow-pass', 'fast-pass']);
  assert.deepEqual(api.modelsRows(payload, { tool: 'b' }).rows.map((r) => r.model), ['fast-pass']);
  assert.deepEqual(api.modelsRows(payload, { effort: 'low' }).rows.map((r) => r.model), ['slow-pass']);
  assert.deepEqual(api.modelsRows(payload, { minRuns: 5 }).rows.map((r) => r.model), ['slow-pass']);
  assert.equal(api.costPerPass(payload.rows[0]), 1.1111111111111112);
});

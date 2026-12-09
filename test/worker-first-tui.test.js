'use strict';
process.env.TZ = 'UTC';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-worker-tui-'));
process.env.ROOSTR_STATE_DIR = stateDir;
const board = require('../src/board');
const ui = require('../src/ui');

const NOW = Date.UTC(2026, 10, 25, 9, 30);
let tmp;

test.before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-worker-log-')); });
test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

function modelWith(registry = [], agents = []) {
  return board.buildModel({
    snap: { workspaces: [{ workspace_id: 'w1', label: 'app' }], panes: [], agents },
    agents,
    mem: { tags: {}, status: {} },
    registry,
    now: NOW,
  });
}

function worker(patch = {}) {
  return {
    id: 'worker-1',
    owner: 'ana',
    host: 'mac',
    kind: 'claude',
    task: 'rewrite the viewer',
    state: 'working',
    mode: 'headless',
    lastHeartbeat: new Date(NOW - 12e3).toISOString(),
    startedAt: new Date(NOW - 8 * 60e3).toISOString(),
    rssKb: 524288,
    model: 'claude-opus-5-5',
    effort: 'high',
    ...patch,
  };
}

// The worker table header starts with five spaces and the state column. The
// board title on line 0 ends with the checkout folder name, which can itself
// contain "state", so a loose search lands on the title instead of the header.
function tableHeader(lines) {
  return lines.find((l) => /^ {5}state\b/.test(l));
}

test('header and footer count workers, and the id column is worker while the name column is owner', () => {
  const snap = {
    workspaces: [{ workspace_id: 'w1', label: 'app' }],
    panes: [{ pane_id: 'w1:p1', label: 'docs · write it' }],
    agents: [{ pane_id: 'w1:p1', workspace_id: 'w1', agent: 'claude', agent_status: 'working' }],
  };
  const m = board.buildModel({ snap, agents: snap.agents, mem: { tags: {}, status: {} }, now: NOW });
  ui.setColor(false);
  const out = board.render(m, { width: 120, view: 'line' }).split('\n');
  assert.match(out[0], /1 working/);
  assert.match(tableHeader(out), /state +worker +model/);
  assert.match(out[0], /1 worker/);
  assert.match(out[out.length - 1], /↑↓ select · ↵ logs · D detail · S spawn · \? keys · q quit/);
  assert.ok(!out.join('\n').includes('no agent panes'));
});

test('empty state says no workers in table and cards views', () => {
  const m = modelWith();
  ui.setColor(false);
  assert.match(board.render(m, { width: 90 }), /no workers/);
  assert.match(board.render(m, { width: 90, view: 'cards' }), /no workers/);
  assert.ok(!board.render(m, { width: 90 }).includes('no agent panes'));
});

test('detail box shows the worker fields in worker language', () => {
  const logFile = path.join(tmp, 'worker-1.log');
  fs.writeFileSync(logFile, 'first line\nsecond line\nbuilding the viewer\n');
  const m = modelWith([worker({ logFile, session: 'sess-1', threadLink: 'https://t3.example/threads/1' })]);
  ui.setColor(false);
  const i = board.visibleTree(m).findIndex((e) => e.row && e.row.paneId === 'worker-1');
  const out = board.render(m, { width: 140, height: 60, selected: i, detail: true }).split('\n');
  const top = out.findIndex((l) => l.startsWith('── '));
  assert.ok(top > 0, 'detail box is open');
  const box = out.slice(top);
  assert.match(box[0], /\[y copy id\] \[c copy cmd\] \[Del stop\] \[esc close\]$/);
  for (const label of ['owner', 'task', 'tool', 'state', 'ram', 'log tail', 'resume', 't3 thread']) {
    assert.ok(box.some((l) => l.startsWith(`  ${label.padEnd(10)}`)), `${label} field`);
  }
  assert.match(box.find((l) => l.startsWith('  owner ')), /ana · host mac/);
  assert.match(box.find((l) => l.startsWith('  tool ')), /claude · model Opus 5\.5 · effort high/);
  assert.match(box.find((l) => l.startsWith('  ram ')), /512M · session sess-1/);
  assert.match(box.join('\n'), /building the viewer/);
  assert.match(box.find((l) => l.startsWith('  resume ')), /claude --resume/);
  assert.match(box.find((l) => l.startsWith('  t3 thread ')), /t3\.example\/threads\/1/);
  assert.ok(!box.join('\n').includes('pane'));
});

test('help calls the viewer optional Herdr and keeps copy id', () => {
  const m = modelWith([worker()]);
  ui.setColor(false);
  const out = board.render(m, { width: 200, menu: { tags: 'off', view: 'auto', scope: 'all' }, help: true });
  assert.match(out, /^  f +focus: the selected pane \(pane mode\)/m);
  assert.match(out, /^  y +copy the worker or pane id/m);
  assert.doesNotMatch(out, /double click jumps/);
  assert.match(out, /double click opens detail/);
});

test('orchestrate tab lists registry heads and o cycles them', () => {
  const registry = [
    worker({ id: 'head-a', owner: 'ana', role: 'head-honcho', task: 'coordinate' }),
    worker({ id: 'head-b', owner: 'beto', role: 'orchestrator', task: 'review' }),
    worker({ id: 'other worker', owner: 'caro', role: 'worker', task: 'build' }),
  ];
  const m = modelWith(registry);
  m.home = 'w1';
  ui.setColor(false);
  const st = board.orchestrateState(m, null, [], 'tasks', tmp);
  const out = board.render(m, { width: 160, orchestrate: st });
  assert.match(out, /head-a \[head-honcho\]/);
  assert.match(out, /head-b \[orchestrator\]/);
  assert.doesNotMatch(out, /other worker/);
  assert.match(out, /o cycle head worker · g assign head-honcho · N spawn worker/);
  assert.match(out, /▸ head-a/);

  assert.deepEqual(board.orchestrateKey(st, 'o', m), null);
  assert.equal(st.headPaneId, 'head-b');
  assert.match(st.notice, /selected orchestrator worker head-b/);
  assert.match(board.render(m, { width: 160, orchestrate: st }), /▸ head-b/);

  assert.deepEqual(board.orchestrateKey(st, 'N', m), { openSpawn: true });
});

test('no pane-era flow language remains in the rendered board', () => {
  const m = modelWith([worker()]);
  ui.setColor(false);
  const out = board.render(m, { width: 200, menu: { tags: 'off', view: 'auto', scope: 'all', orchestration: true }, help: false });
  assert.doesNotMatch(out, /no agent panes/);
  assert.doesNotMatch(out, /panes share the space/);
  assert.doesNotMatch(out, /double click jump/);
});

test('terminal headless workers are hidden by default and revealed with showArchived', () => {
  const registry = [
    worker({ id: 'live-1', owner: 'ana', state: 'working', mode: 'headless' }),
    worker({ id: 'done-1', owner: 'beto', state: 'done', mode: 'headless' }),
    worker({ id: 'fail-1', owner: 'caro', state: 'failed', mode: 'headless' }),
  ];

  const hiddenModel = modelWith(registry);
  assert.deepEqual(hiddenModel.rows.map((r) => r.paneId), ['live-1']);
  assert.equal(hiddenModel.retiredCount, 2);
  ui.setColor(false);
  const hiddenOut = board.render(hiddenModel, { width: 160 });
  assert.match(hiddenOut, /2 retired \(h\)/);

  const shownModel = board.buildModel({
    snap: { workspaces: [{ workspace_id: 'w1', label: 'app' }], panes: [], agents: [] },
    agents: [],
    mem: { tags: {}, status: {} },
    registry,
    now: NOW,
    showArchived: true,
  });
  assert.deepEqual(shownModel.rows.map((r) => r.paneId), ['live-1', 'done-1', 'fail-1']);
  assert.equal(shownModel.retiredCount, 0);
});

test('the table header is found exactly when the checkout folder contains "state"', () => {
  const dir = path.join(stateDir, 'my-state-copy');
  fs.mkdirSync(dir, { recursive: true });
  const prev = process.cwd();
  process.chdir(dir);
  try {
    const m = modelWith([worker()]);
    ui.setColor(false);
    const out = board.render(m, { width: 120, view: 'line' }).split('\n');
    // The folder name reaches line 0, so a loose search finds the title first.
    assert.match(out[0], /my-state-copy/);
    assert.ok(out[0].includes('state') && out[0].includes('worker'));
    const header = tableHeader(out);
    assert.ok(header, 'the state column header is present');
    assert.match(header, /state +worker +model/);
  } finally {
    process.chdir(prev);
  }
});

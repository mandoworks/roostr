'use strict';
process.env.TZ = 'UTC';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-tui-overhaul-'));
process.env.ROOSTR_STATE_DIR = root;
delete process.env.ROOSTR_APPROVALS_FILE;
delete process.env.ROOSTR_APPROVALS;

const board = require('../src/board');
const ui = require('../src/ui');

const NOW = Date.UTC(2026, 10, 25, 9, 30);

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function registryRow(patch = {}) {
  return {
    id: 'worker-1', owner: 'ana', host: 'ovh', kind: 'opencode', task: 'build the thing',
    state: 'working', mode: 'headless', role: 'worker', parentId: 'orch-1',
    lastHeartbeat: new Date(NOW - 5e3).toISOString(), startedAt: new Date(NOW - 60e3).toISOString(),
    rssKb: 524288, model: 'claude-opus-5-5', effort: 'high', pid: 4321, command: 'opencode run build the thing',
    ...patch,
  };
}

function build(registry, extra = {}) {
  return board.buildModel({
    snap: { workspaces: [{ workspace_id: 'w1', label: 'app' }], panes: [], agents: [] },
    agents: [],
    mem: { tags: {}, status: {} },
    registry,
    now: NOW,
    ...extra,
  });
}

function treeModel(extra = {}) {
  return build([
    registryRow({ id: 'orch-1', owner: 'jefa-a', role: 'orchestrator', mode: 'orchestrator', parentId: null, task: null, state: 'idle' }),
    registryRow({ id: 'orch-2', owner: 'jefa-b', role: 'orchestrator', mode: 'orchestrator', parentId: null, task: null, state: 'idle' }),
    registryRow({ id: 'worker-1', parentId: 'orch-1' }),
    registryRow({ id: 'worker-2', parentId: 'orch-1', state: 'blocked' }),
    registryRow({ id: 'worker-3', parentId: 'orch-1', state: 'failed' }),
    registryRow({ id: 'worker-4', parentId: 'orch-2' }),
  ], { showArchived: true, ...extra });
}

// The worker table header starts with five spaces and the state column. The
// board title on line 0 ends with the checkout folder name, which can itself
// contain "state", so a loose search lands on the title instead of the header.
function tableHeader(lines) {
  return lines.find((l) => /^ {5}state\b/.test(l));
}

test('tree: only orchestrators are top level and children count blocked/failed', () => {
  const m = treeModel();
  assert.deepEqual(m.orchestrators.map((n) => n.id), ['orch-1', 'orch-2']);
  assert.deepEqual(m.orchestrators[0].children.map((r) => r.paneId), ['worker-2', 'worker-1', 'worker-3']);
  const summary = board.orchestratorSummary(m.orchestrators[0]);
  assert.match(summary, /3 workers · 2 blocked\/failed/);
  assert.equal(board.orchestratorSummary(m.orchestrators[1]), '1 worker');
});

test('tree: orchestrators start open and a click folds one', () => {
  const m = treeModel();
  ui.setColor(false);
  const openDefault = board.render(m, { width: 200 }).split('\n');
  assert.ok(openDefault.some((l) => l.includes('worker-1')));
  assert.ok(openDefault.some((l) => /^▾ .*jefa-a/.test(l)));
  const hits = [];
  const closed = board.render(m, { width: 200, treeOpen: new Map([['orch-1', false]]), hits }).split('\n');
  assert.ok(!closed.some((l) => l.includes('worker-1')));
  assert.ok(closed.some((l) => /^▸ .*jefa-a/.test(l)));
  assert.ok(hits.some((h) => h.action === 'fold-tree' && h.treeId === 'orch-1'));
});

test('tree: a single orchestrator is open by default; a click folds it', () => {
  const m = build([
    registryRow({ id: 'orch-1', owner: 'jefa-a', role: 'orchestrator', mode: 'orchestrator', parentId: null, state: 'idle' }),
    registryRow({ id: 'worker-1', parentId: 'orch-1' }),
  ]);
  ui.setColor(false);
  assert.ok(board.render(m, { width: 160 }).includes('worker-1'));
  const closed = board.render(m, { width: 160, treeOpen: new Map([['orch-1', false]]) });
  assert.ok(!closed.includes('worker-1'));
});

test('tree: old rows without a role group under head-honcho', () => {
  const m = build([
    registryRow({ id: 'old-1', role: null, parentId: null, orchestrator: null }),
    registryRow({ id: 'old-2', role: null, parentId: null, orchestrator: 'someone' }),
  ]);
  assert.deepEqual(m.orchestrators.map((n) => n.id), ['head-honcho']);
  assert.deepEqual(m.orchestrators[0].children.map((r) => r.paneId), ['old-1', 'old-2']);
});

test('tree: a parentId beats the legacy orchestrator string', () => {
  const m = build([
    registryRow({ id: 'orch-1', name: 'jefa-a', owner: 'jefa-a', role: 'orchestrator', mode: 'orchestrator', parentId: null, state: 'idle' }),
    registryRow({ id: 'orch-2', owner: 'jefa-b', role: 'orchestrator', mode: 'orchestrator', parentId: null, state: 'idle' }),
    registryRow({ id: 'worker-1', parentId: 'orch-2', orchestrator: 'jefa-a' }),
  ]);
  assert.deepEqual(m.orchestrators.find((n) => n.id === 'orch-2').children.map((r) => r.paneId), ['worker-1']);
  assert.equal(m.orchestrators.find((n) => n.id === 'orch-1').children.length, 0);
});

test('task label: a tasks.json title wins, else the basename, cut at 48 cells', () => {
  const titles = board.taskTitlesFrom({ tasks: [{ id: 'pkg-a', title: 'Finish the worker board', brief: 'docs/orchestration/tasks/pkg-a.md' }] });
  assert.equal(board.taskLabelFor('pkg-a', titles), 'Finish the worker board');
  assert.equal(board.taskLabelFor('docs/orchestration/tasks/pkg-b.md', titles), 'pkg-b');
  const long = `${'x'.repeat(60)}.md`;
  const cut = board.taskLabelFor(long, {});
  assert.equal(ui.strWidth(cut), board.TASK_LABEL_MAX);
  assert.ok(cut.endsWith('…'));
});

test('task label: the full path is a dim line only under an expanded child', () => {
  const m = build([
    registryRow({ id: 'orch-1', role: 'orchestrator', mode: 'orchestrator', parentId: null, state: 'idle' }),
    registryRow({ id: 'worker-1', parentId: 'orch-1', task: 'docs/orchestration/tasks/pkg-a.md' }),
  ]);
  m.rows.find((r) => r.paneId === 'worker-1').taskPath = 'docs/orchestration/tasks/pkg-a.md';
  ui.setColor(false);
  const open = board.render(m, { width: 200 }).split('\n');
  assert.ok(open.some((l) => l.trim() === 'pkg-a'));
  assert.ok(open.some((l) => l.includes('docs/orchestration/tasks/pkg-a.md')));
  const closed = board.render(m, { width: 200, treeOpen: new Map([['orch-1', false]]) });
  assert.ok(!closed.includes('docs/orchestration/tasks/pkg-a.md'));
});

test('approvals: stock state dir resolves the engine queue and decides through it', () => {
  const savedDir = process.env.ROOSTR_STATE_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-apr-p6-'));
  process.env.ROOSTR_STATE_DIR = dir;
  delete process.env.ROOSTR_APPROVALS;
  delete process.env.ROOSTR_APPROVALS_FILE;
  try {
    const approvals = require('../src/approvals');
    const item = approvals.createApproval({ agentId: 'worker-1', action: 'git push', command: ['git', 'push'], riskClass: 'routine' });
    const st = board.approvalState();
    assert.equal(st.file, approvals.approvalsFile());
    assert.equal(st.items.some((a) => a.id === item.id), true);
    const decided = board.approvalAction(st, item.id, 'approved', { actor: 'tui' });
    assert.equal(decided.ok, true);
    const onDisk = approvals.getApproval(item.id);
    assert.equal(onDisk.status, 'approved');
    // The decision log lands next to the queue, not inside it.
    assert.ok(approvals.readDecisionLog(5).some((d) => d.id === item.id));
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(approvals.approvalsFile(), 'utf8')));
  } finally {
    process.env.ROOSTR_STATE_DIR = savedDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('approvals: an empty stock install opens an empty queue', () => {
  const savedDir = process.env.ROOSTR_STATE_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-apr-empty-'));
  process.env.ROOSTR_STATE_DIR = dir;
  delete process.env.ROOSTR_APPROVALS;
  delete process.env.ROOSTR_APPROVALS_FILE;
  try {
    const st = board.approvalState();
    assert.deepEqual(st.items, []);
    ui.setColor(false);
    assert.match(board.approvalLines(st, 100, NOW).lines.join('\n'), /no approvals waiting/);
  } finally {
    process.env.ROOSTR_STATE_DIR = savedDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('right click: the menu offers every worker action and disables what cannot run', () => {
  const m = build([registryRow({ session: null, pid: null, command: null })]);
  const st = board.contextMenuLines({ index: 0 }, m, 100);
  const text = st.lines.join('\n');
  for (const label of ['Open viewer', 'Tail log', 'Copy resume', 'Copy id', 'Approvals', 'Kill']) assert.match(text, new RegExp(label));
  // A worker with no session cannot open a viewer or copy a resume command.
  assert.match(text, /Open viewer · no session to resume/);
  assert.match(text, /Kill · no pid on record/);
  assert.ok(st.hits.filter((h) => h.disabled).length >= 2);
  assert.ok(st.hits.every((h) => h.action.startsWith('ctx:')));
});

test('kill: a pid must be alive and still carry the recorded command', () => {
  const row = registryRow();
  const deps = (alive, command) => ({ alive: () => alive, commandOf: () => command });
  assert.equal(board.canKill(row).ok, true);
  assert.equal(board.verifyProcess(row, deps(true, 'opencode run build the thing --x')).ok, true);
  assert.match(board.verifyProcess(row, deps(false, 'opencode run build the thing')).reason, /not running/);
  assert.match(board.verifyProcess(row, deps(true, 'node something-else')).reason, /does not match/);
  assert.match(board.verifyProcess(registryRow({ pid: null }), deps(true, 'x')).reason, /no pid/);
  assert.match(board.verifyProcess(registryRow({ command: null }), deps(true, 'x')).reason, /no command/);
});

test('kill: a dormant t3 thread has no local pid to signal', () => {
  const row = registryRow({ kind: 't3', hibernated: true });
  assert.equal(board.canKill(row).ok, false);
  assert.match(board.canKill(row).reason, /dormant t3/);
  const m = build([row]);
  const menu = board.contextMenuLines({ index: 0 }, m, 100).lines.join('\n');
  assert.match(menu, /Kill · dormant t3 thread/);
});

test('80x24 fits, keeps the tree, the columns and the clock, and says workers not panes', () => {
  const m = treeModel();
  m.hostMem = { physFreeKb: 4 * 1024 * 1024, swapUsedKb: 1024 * 1024 };
  ui.setColor(false);
  const hits = [];
  const out = board.render(m, { width: 80, height: 24, menu: { tags: 'off', view: 'auto', scope: 'all' }, hits, load: [0.5, 0.4, 0.3] });
  const lines = out.split('\n');
  assert.equal(lines.length, 24);
  for (const line of lines) assert.ok(ui.strWidth(line) <= 80, line);
  assert.match(lines[0], /(?:orch|jefas) · 4 workers/);
  assert.match(lines[0], /09:30/);
  assert.ok(lines.some((l) => /worker/.test(l)));
  assert.ok(tableHeader(lines), 'state column header is present');
  assert.ok(lines.some((l) => /^▸ |^▾ /.test(l)));
  assert.ok(!out.includes('no agent panes'));
  assert.ok(!/\bpanes\b/.test(out));
  for (const h of hits) assert.ok(h.y < lines.length);
});

test('200x60 is legible: every column, both levels and the task path', () => {
  const m = build([
    registryRow({ id: 'orch-1', role: 'orchestrator', mode: 'orchestrator', parentId: null, state: 'idle', task: null }),
    registryRow({ id: 'worker-1', parentId: 'orch-1', task: 'docs/orchestration/tasks/pkg-a.md' }),
    registryRow({ id: 'worker-2', parentId: 'orch-1', state: 'blocked' }),
  ]);
  m.rows.find((r) => r.paneId === 'worker-1').taskPath = 'docs/orchestration/tasks/pkg-a.md';
  m.rows.find((r) => r.paneId === 'worker-1').taskLabel = 'Finish the worker board';
  m.rows.find((r) => r.paneId === 'worker-1').cost = { v: 1.25, src: 'exact' };
  ui.setColor(false);
  const out = board.render(m, { width: 200, height: 60, load: [1, 1, 1] });
  const lines = out.split('\n');
  assert.equal(lines.length, 60);
  for (const line of lines) assert.ok(ui.strWidth(line) <= 200);
  const head = tableHeader(lines);
  for (const col of ['state', 'worker', 'model', 'eff', 'ram', 'cost']) assert.match(head, new RegExp(col));
  assert.ok(lines.some((l) => l.includes('Finish the worker board')));
  assert.ok(lines.some((l) => l.includes('docs/orchestration/tasks/pkg-a.md')));
  assert.ok(lines.some((l) => /2 workers · 1 blocked\/failed/.test(l)));
});

test('empty state says no workers running and points at S spawn', () => {
  const m = build([]);
  ui.setColor(false);
  const out = board.render(m, { width: 100 });
  assert.match(out, /no workers running · S spawn/);
  assert.ok(!out.includes('no agent panes'));
});

test('backups speaks viewer layouts and sessions, approvals stay on the menu', () => {
  const m = build([registryRow()]);
  ui.setColor(false);
  const menu = board.render(m, { width: 200, menu: { tags: 'off', view: 'auto', scope: 'all', approvals: true } });
  assert.match(menu, /\[A approvals\]/);
  const st = board.refreshBackups({ list: [], sel: 0, ver: 0, confirm: false, status: null, layout: 'even' });
  const view = board.render(m, { width: 200, backups: st });
  assert.match(view, /viewer layouts \(Herdr, optional\)/);
  assert.match(view, /Sessions resumes/);
});

test('registry persists the role, mode and parent it is given', () => {
  const saved = process.env.ROOSTR_STATE_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-reg-p6-'));
  process.env.ROOSTR_STATE_DIR = dir;
  try {
    const registry = require('../src/registry');
    const head = registry.registerWorker({ id: 'orch-1', role: 'orchestrator', owner: 'jefa' });
    const child = registry.registerWorker({ id: 'worker-1', role: 'worker', parentId: 'orch-1' });
    assert.equal(head.role, 'orchestrator');
    assert.equal(head.mode, 'orchestrator');
    assert.equal(child.parentId, 'orch-1');
    const patched = registry.updateStatus('worker-1', { role: 'worker', parentId: 'orch-2' });
    assert.equal(patched.parentId, 'orch-2');
    assert.throws(() => registry.registerWorker({ id: 'bad', role: 'boss' }), /invalid role/);
  } finally {
    process.env.ROOSTR_STATE_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('panes: legacy Herdr rows are hidden unless asked for and counted', () => {
  const snap = {
    workspaces: [{ workspace_id: 'w1', label: 'app' }],
    panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', label: 'old pane' }],
    agents: [{ pane_id: 'w1:p1', workspace_id: 'w1', agent: 'claude', agent_status: 'working' }],
  };
  const m = board.buildModel({
    snap, agents: snap.agents, mem: { tags: {}, status: {} }, now: NOW, hidePanes: true,
  });
  assert.equal(m.rows.some((r) => r.mode === 'pane'), false);
  assert.equal(m.hiddenPanes, 1);
  ui.setColor(false);
  assert.match(board.render(m, { width: 220 }), /no workers running · S spawn/);
  const shown = board.buildModel({
    snap, agents: snap.agents, mem: { tags: {}, status: {} }, now: NOW, hidePanes: false,
  });
  assert.equal(shown.rows.some((r) => r.mode === 'pane'), true);
  assert.equal(shown.hiddenPanes, 0);
});

test('panes: the menu offers Close pane only on a live Herdr row', () => {
  const headless = registryRow({ id: 'worker-1' });
  const pane = {
    paneId: 'w1:p1', name: 'old', mode: 'pane', paneIdOnly: true, session: 'sess-1',
    status: 'working', pid: 1, command: 'claude', hibernated: false,
  };
  const off = board.contextMenuLines({ index: 0 }, { rows: [headless], herdrOnline: true }, 80, headless);
  const offItem = off.lines.join('\n').match(/\[c\] Close pane · (.*)/);
  assert.equal(offItem[1], 'not a Herdr pane');
  const on = board.contextMenuLines({ index: 0 }, { rows: [pane], herdrOnline: true }, 80, pane);
  assert.ok(on.lines.join('\n').includes('[c] Close pane'));
  assert.equal(on.hits.find((h) => h.action === 'ctx:close-pane').disabled, false);
  const offline = board.contextMenuLines({ index: 0 }, { rows: [pane], herdrOnline: false }, 80, pane);
  assert.equal(offline.hits.find((h) => h.action === 'ctx:close-pane').disabled, true);
});

test('task label: prose with a slash stays a label, a bare path keeps its dim line', () => {
  const prose = build([registryRow({ id: 'orch-1', role: 'orchestrator' }), registryRow({
    id: 'worker-1', parentId: 'orch-1',
    task: 'Read docs/orchestration/tasks/pkg-a.md and reply with a summary',
  })]);
  const p = prose.rows.find((r) => r.paneId === 'worker-1');
  assert.equal(p.taskPath, null);
  assert.ok(p.taskLabel.startsWith('Read docs/orchestration/tasks/pkg-a.md'));
  assert.ok(p.taskLabel.endsWith('…'));
  const bare = build([registryRow({ id: 'orch-1', role: 'orchestrator' }), registryRow({
    id: 'worker-2', parentId: 'orch-1', task: 'docs/orchestration/tasks/pkg-a.md',
  })]);
  assert.equal(bare.rows.find((r) => r.paneId === 'worker-2').taskPath, 'docs/orchestration/tasks/pkg-a.md');
});

test('an orchestrator name carries the rooster, a worker does not', () => {
  const m = build([
    registryRow({ id: 'orch-1', name: 'la-jefa', owner: 'la-jefa', role: 'orchestrator', mode: 'orchestrator', parentId: null }),
    registryRow({ id: 'worker-1', parentId: 'orch-1' }),
  ]);
  ui.setColor(false);
  const out = board.render(m, { width: 160, treeOpen: new Map([['orch-1', true]]) }).split('\n');
  assert.ok(out.some((l) => l.includes('🐓 la-jefa')));
  assert.ok(!out.some((l) => l.includes('🐓 worker-1')));
});

test('pkg-tui-real-fix: orchestrator context menu includes Close / Archive', () => {
  ui.setColor(false);
  const renderMod = require('../src/board/render');
  const orch = registryRow({ id: 'orch-1', name: 'la-jefa', owner: 'la-jefa', role: 'orchestrator', mode: 'orchestrator', parentId: null });
  const worker = registryRow({ id: 'worker-1', parentId: 'orch-1' });
  const m = build([orch, worker]);

  const cmOrch = renderMod.contextMenuLines({ index: 0 }, m, 100, m.rows.find((r) => r.paneId === 'orch-1'));
  const orchText = cmOrch.lines.join('\n');
  assert.match(orchText, /\[x\] Close \/ Archive/);
  const archHit = cmOrch.hits.find((h) => h.action === 'ctx:archive-orchestrator');
  assert.ok(archHit);
  assert.equal(archHit.disabled, false);

  const cmWorker = renderMod.contextMenuLines({ index: 1 }, m, 100, m.rows.find((r) => r.paneId === 'worker-1'));
  assert.doesNotMatch(cmWorker.lines.join('\n'), /Close \/ Archive/);

  const synth = { paneId: 'head-honcho', name: 'head-honcho', role: 'orchestrator', synthetic: true };
  const cmSynth = renderMod.contextMenuLines({ index: 0 }, { rows: [synth] }, 100, synth);
  const synthHit = cmSynth.hits.find((h) => h.action === 'ctx:archive-orchestrator');
  assert.ok(synthHit);
  assert.equal(synthHit.disabled, true);
});

test('the table header is found exactly when the checkout folder contains "state"', () => {
  const dir = path.join(root, 'my-state-copy');
  fs.mkdirSync(dir, { recursive: true });
  const prev = process.cwd();
  process.chdir(dir);
  try {
    const m = build([registryRow()]);
    ui.setColor(false);
    const lines = board.render(m, { width: 200 }).split('\n');
    // The folder name reaches line 0, so a loose search finds the title first.
    assert.match(lines[0], /my-state-copy/);
    assert.ok(lines[0].includes('state') && lines[0].includes('worker'));
    const head = tableHeader(lines);
    assert.ok(head, 'the state column header is present');
    for (const col of ['state', 'worker', 'model', 'ram']) {
      assert.match(head, new RegExp(`\\b${col}\\b`));
    }
    assert.match(head, /state +worker +model/);
  } finally {
    process.chdir(prev);
  }
});

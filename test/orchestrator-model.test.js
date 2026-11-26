'use strict';
// Permanent orchestrators, ephemeral workers and the board model that keeps the
// two apart. Two legacy headless orchestrators, three workers, one pane row.
const test = require('node:test');
const assert = require('node:assert/strict');

const board = require('../src/board/model');

const NOW = Date.UTC(2026, 10, 26, 9, 30);

function record(patch = {}) {
  return {
    host: 'ovh',
    kind: 'opencode',
    state: 'working',
    mode: 'headless',
    lastHeartbeat: new Date(NOW - 5e3).toISOString(),
    startedAt: new Date(NOW - 60e3).toISOString(),
    ...patch,
  };
}

function build(registry, extra = {}) {
  const snap = {
    workspaces: [{ workspace_id: 'w1', label: 'app' }],
    tabs: [],
    panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', label: 'legacy pane' }],
    agents: [{ pane_id: 'w1:p1', workspace_id: 'w1', agent: 'claude', agent_status: 'working' }],
  };
  return board.buildModel({
    snap,
    agents: snap.agents,
    mem: { tags: {}, status: {} },
    registry,
    now: NOW,
    ...extra,
  });
}

const REGISTRY = [
  // Legacy shape: role says orchestrator, the stored mode is still headless.
  record({ id: 'orch-done', role: 'orchestrator', mode: 'headless', state: 'done', parentId: null, cwd: '/repo' }),
  record({ id: 'orch-live', role: 'orchestrator', mode: 'headless', state: 'working', parentId: null, cwd: '/repo' }),
  record({ id: 'w1', name: 'mateo', role: 'worker', state: 'working', parentId: 'orch-live', cwd: '/repo/.worktrees/w1' }),
  // Legacy grouping: no parentId, the orchestrator name is the owner string.
  record({ id: 'w2', role: 'worker', state: 'working', parentId: null, orchestrator: 'orch-live', cwd: '/repo/.worktrees/w2' }),
  record({ id: 'w3', role: 'worker', state: 'idle', parentId: 'orch-live', cwd: '/repo/.worktrees/w3' }),
  // Ephemeral: a finished worker retires from the default view.
  record({ id: 'w-done', role: 'worker', state: 'done', parentId: 'orch-live', cwd: '/repo/.worktrees/w-done' }),
  // A registry pane with no live Herdr pane is a stale record, not a tree row.
  record({ id: 'stale-pane', role: 'worker', mode: 'pane', state: 'working', parentId: 'orch-live' }),
];

test('legacy headless orchestrators count, nest workers and keep a childless done orchestrator', () => {
  const m = build(REGISTRY);

  assert.equal(m.orchestratorCount, 2);
  assert.equal(m.workerCount, 3);
  assert.equal(m.paneCount, 1, 'the one live pane row is counted');
  assert.equal(m.orchestrators.length, 2);

  const byId = new Map(m.orchestrators.map((n) => [n.id, n]));
  assert.ok(byId.has('orch-done'));
  assert.ok(byId.has('orch-live'));

  // A done orchestrator with no workers still renders.
  assert.equal(byId.get('orch-done').children.length, 0);
  assert.equal(byId.get('orch-done').row.status, 'done');
  assert.equal(byId.get('orch-done').row.mode, 'orchestrator', 'legacy headless is coerced');

  assert.deepEqual(
    byId.get('orch-live').children.map((r) => r.paneId).sort(),
    ['w1', 'w2', 'w3'],
  );

  // The done worker is retired; the named worker keeps its alias.
  assert.equal(m.rows.some((r) => r.paneId === 'w-done'), false);
  const named = m.rows.find((r) => r.paneId === 'w1');
  assert.equal(named.name, 'mateo');
  assert.equal(named.displayName, 'mateo');
});

test('the tree holds orchestrators and workers only, never pane rows', () => {
  const m = build(REGISTRY);
  assert.equal(m.rows.some((r) => r.mode === 'pane'), true, 'the pane row is visible on the board');
  const flat = board.visibleTree(m);
  assert.ok(flat.length > 0);
  for (const entry of flat) {
    if (!entry.row) continue;
    assert.notEqual(entry.row.mode, 'pane', `pane ${entry.row.paneId} must not enter the tree`);
  }
  assert.equal(m.orchestrators.some((n) => n.id === 'stale-pane'), false);
});

test('toJson keeps total and adds orchestrators, workers and panes', () => {
  const m = build(REGISTRY);
  const json = board.toJson(m);
  assert.equal(json.summary.orchestrators, 2);
  assert.equal(json.summary.workers, 3);
  assert.equal(json.summary.panes, 1);
  assert.equal(json.summary.total, m.rows.length);
  assert.equal(typeof json.summary.total, 'number');
});

test('an archived orchestrator is the only thing that hides it', () => {
  const archived = REGISTRY.map((r) => (
    r.id === 'orch-done' ? { ...r, archived: true, archivedAt: new Date(NOW).toISOString() } : r
  ));
  const m = build(archived);
  assert.equal(m.orchestrators.some((n) => n.id === 'orch-done'), false);
  assert.equal(m.orchestratorCount, 1);
});

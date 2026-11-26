'use strict';
// Thread retention: the archived worker flag, the t3 age sweep, and the board
// hiding archived rows unless they are asked for.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const registry = require('../src/registry');
const roostrd = require('../src/roostrd');
const board = require('../src/board');

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-retention-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function io(dir) {
  const buf = { out: '', err: '' };
  return {
    buf,
    deps: {
      dir,
      stdout: { write: (s) => { buf.out += s; } },
      stderr: { write: (s) => { buf.err += s; } },
    },
  };
}

// ---- registry flag ---------------------------------------------------------

test('archived: true and archivedAt survive a round trip and a re-register', () => {
  const dir = path.join(root, 'flag');
  const rec = registry.registerWorker({ id: 'w1', kind: 't3', state: 'done', archived: true, archivedAt: iso(NOW) }, { dir, now: NOW });
  assert.equal(rec.archived, true);
  assert.equal(rec.archivedAt, iso(NOW));

  const listed = registry.listWorkers({ dir });
  assert.equal(listed[0].archived, true);
  assert.equal(listed[0].archivedAt, iso(NOW));

  // An unrelated patch keeps the flag.
  const same = registry.registerWorker({ id: 'w1', task: 'later' }, { dir, now: NOW + 1000 });
  assert.equal(same.archived, true);
  assert.equal(same.archivedAt, iso(NOW));

  // updateStatus can clear it and takes archivedAt with it.
  const cleared = registry.updateStatus('w1', { archived: false }, { dir, now: NOW + 2000 });
  assert.equal(cleared.archived, false);
  assert.equal(cleared.archivedAt, null);
});

test('archived: validated as a boolean', () => {
  const dir = path.join(root, 'validate');
  assert.throws(() => registry.registerWorker({ id: 'w1', archived: 'yes' }, { dir }), /invalid archived/);
  registry.registerWorker({ id: 'w1', state: 'done' }, { dir, now: NOW });
  assert.throws(() => registry.updateStatus('w1', { archived: 'yes' }, { dir }), /invalid archived/);
});

test('archiveWorker: refuses a working or waiting-approval worker', () => {
  const dir = path.join(root, 'refuse');
  registry.registerWorker({ id: 'working', state: 'working' }, { dir, now: NOW });
  registry.registerWorker({ id: 'waiting', state: 'waiting-approval' }, { dir, now: NOW });
  assert.throws(() => registry.archiveWorker('working', { dir, now: NOW }), /while it is working/);
  assert.throws(() => registry.archiveWorker('waiting', { dir, now: NOW }), /while it is waiting-approval/);
  assert.throws(() => registry.unarchiveWorker('working', { dir, now: NOW }), /while it is working/);
});

test('archiveWorker/unarchiveWorker: terminal rows toggle, unknown ids return null', () => {
  const dir = path.join(root, 'toggle');
  registry.registerWorker({ id: 'done', state: 'done', kind: 't3' }, { dir, now: NOW });
  const archived = registry.archiveWorker('done', { dir, now: NOW + 1000 });
  assert.equal(archived.archived, true);
  assert.equal(archived.archivedAt, iso(NOW + 1000));
  assert.equal(registry.archiveWorker('done', { dir, now: NOW + 2000 }).archivedAt, iso(NOW + 1000), 'idempotent');

  const back = registry.unarchiveWorker('done', { dir, now: NOW + 3000 });
  assert.equal(back.archived, false);
  assert.equal(back.archivedAt, null);
  assert.equal(registry.archiveWorker('ghost', { dir, now: NOW }), null);
  assert.equal(registry.unarchiveWorker('ghost', { dir, now: NOW }), null);
});

test('registry main: archive and unarchive subcommands', () => {
  const dir = path.join(root, 'cli');
  registry.registerWorker({ id: 'row', state: 'failed', kind: 't3' }, { dir, now: NOW });

  let h = io(dir);
  assert.equal(registry.main(['archive', 'row'], h.deps), 0, h.buf.err);
  assert.match(h.buf.out, /archived row/);
  assert.equal(registry.getWorker('row', { dir }).archived, true);

  h = io(dir);
  assert.equal(registry.main(['unarchive', 'row', '--json'], h.deps), 0, h.buf.err);
  assert.equal(JSON.parse(h.buf.out).archived, false);
  assert.equal(registry.getWorker('row', { dir }).archived, false);

  h = io(dir);
  assert.equal(registry.main(['archive'], h.deps), 2);
  assert.match(h.buf.err, /needs a worker id/);
  h = io(dir);
  assert.equal(registry.main(['archive', 'ghost'], h.deps), 1);
  assert.match(h.buf.err, /unknown worker/);
});

// ---- age sweep -------------------------------------------------------------

async function sweep(overrides = {}) {
  const updates = [];
  const events = [];
  const archived = roostrd.archiveStaleT3({
    workers: [],
    updateStatus: (id, patch) => updates.push([id, patch]),
    emit: async (ev, payload) => events.push([ev, payload]),
    now: NOW,
    days: 7,
    ...overrides,
  });
  return { archived, updates, events };
}

test('archiveStaleT3: archives only old terminal t3 rows and notes the event', async () => {
  const out = await sweep({
    workers: [
      { id: 'old-done', kind: 't3', state: 'done', updatedAt: iso(NOW - 8 * DAY), session: 'mcp:a' },
      { id: 'old-failed', kind: 't3', state: 'failed', updatedAt: iso(NOW - 30 * DAY), session: 'mcp:b' },
      { id: 'young', kind: 't3', state: 'done', updatedAt: iso(NOW - 6 * DAY) },
      { id: 'working', kind: 't3', state: 'working', updatedAt: iso(NOW - 30 * DAY) },
      { id: 'waiting', kind: 't3', state: 'waiting-approval', updatedAt: iso(NOW - 30 * DAY) },
      { id: 'other-kind', kind: 'opencode', state: 'done', updatedAt: iso(NOW - 30 * DAY) },
      { id: 'already', kind: 't3', state: 'done', archived: true, updatedAt: iso(NOW - 30 * DAY) },
      { id: 'no-stamp', kind: 't3', state: 'done' },
    ],
  });
  assert.deepEqual(out.archived, ['old-done', 'old-failed']);
  assert.deepEqual(out.updates.map(([id]) => id), ['old-done', 'old-failed']);
  assert.equal(out.updates[0][1].archived, true);
  assert.equal(out.updates[0][1].archivedAt, iso(NOW));
  assert.deepEqual(out.events.map(([name]) => name), ['worker.done', 'worker.done']);
  assert.equal(out.events[0][1].note, 'archived');
  assert.equal(out.events[0][1].agent, 't3');
  // The session handle is untouched: a resume still works.
  assert.equal(out.events[0][1].worker_id, 'old-done');
});

test('archiveStaleT3: a pending approval holds the row, days 0 disables', async () => {
  const pending = await sweep({
    workers: [
      { id: 'pending', kind: 't3', state: 'done', pendingApprovalId: 'apr_1', updatedAt: iso(NOW - 30 * DAY) },
      { id: 'unrelated', kind: 't3', state: 'done', updatedAt: iso(NOW - 30 * DAY) },
    ],
  });
  assert.deepEqual(pending.archived, ['unrelated']);

  const viaStore = await sweep({
    workers: [{ id: 'pending-2', kind: 't3', state: 'failed', updatedAt: iso(NOW - 30 * DAY) }],
    approvals: { loadApprovals: () => [{ id: 'apr_2', agentId: 'pending-2', status: 'pending' }] },
  });
  assert.deepEqual(viaStore.archived, []);

  const off = await sweep({
    days: 0,
    workers: [{ id: 'old', kind: 't3', state: 'done', updatedAt: iso(NOW - 300 * DAY) }],
  });
  assert.deepEqual(off.archived, []);
});

test('threadRetentionDays: defaults to 7, reads the env, 0 stays 0', () => {
  const saved = process.env.ROOSTR_THREAD_RETENTION_DAYS;
  try {
    delete process.env.ROOSTR_THREAD_RETENTION_DAYS;
    assert.equal(roostrd.threadRetentionDays(), 7);
    process.env.ROOSTR_THREAD_RETENTION_DAYS = '0';
    assert.equal(roostrd.threadRetentionDays(), 0);
    process.env.ROOSTR_THREAD_RETENTION_DAYS = '3';
    assert.equal(roostrd.threadRetentionDays(), 3);
    assert.equal(roostrd.threadRetentionDays({ threadRetentionDays: 12 }), 12);
    process.env.ROOSTR_THREAD_RETENTION_DAYS = 'nope';
    assert.equal(roostrd.threadRetentionDays(), 7);
  } finally {
    if (saved === undefined) delete process.env.ROOSTR_THREAD_RETENTION_DAYS;
    else process.env.ROOSTR_THREAD_RETENTION_DAYS = saved;
  }
});

test('runCycle: reports archived ids in the tick event', async () => {
  const dir = path.join(root, 'cycle');
  const workers = [{ id: 'old', kind: 't3', state: 'done', updatedAt: iso(NOW - 8 * DAY) }];
  const event = await roostrd.runCycle({
    dir,
    now: NOW,
    processTable: new Map(),
    workers,
    updateStatus: () => {},
    broadcast: () => {},
    governor: { findIdlePanes: () => [], reapWorker: () => ({ killed: false }) },
    approvals: { expireStaleApprovals: () => [], loadApprovals: () => [] },
    emit: async () => {},
    meminfoFile: path.join(root, 'missing-meminfo'),
  });
  assert.deepEqual(event.archived, ['old']);
});

// ---- board hiding ----------------------------------------------------------

function boardInput(entries) {
  return {
    snap: { workspaces: [], panes: [], agents: [], tabs: [] },
    agents: [],
    mem: { tags: {}, status: {} },
    registry: entries,
    now: NOW,
  };
}

const archivedRow = { id: 'archived-row', mode: 'headless', state: 'done', kind: 't3', task: 'old thread', archived: true, archivedAt: iso(NOW - DAY), rssKb: 500 };
const liveRow = { id: 'live-row', mode: 'headless', state: 'working', kind: 'opencode', task: 'still here', rssKb: 100 };

test('board: archived rows are hidden by default', () => {
  const m = board.buildModel(boardInput([archivedRow, liveRow]));
  assert.deepEqual(m.rows.map((r) => r.paneId), ['live-row']);
});

test('board: showArchived keeps the archived row and its badge, RAM order intact', () => {
  const m = board.buildModel({ ...boardInput([liveRow, archivedRow]), showArchived: true, sort: 'ram' });
  // RAM sorting still applies across the full set, so the archived row leads.
  assert.deepEqual(m.rows.map((r) => r.paneId), ['archived-row', 'live-row']);
  const arch = m.rows[0];
  assert.equal(arch.archived, true);
  assert.equal(arch.archivedAt, iso(NOW - DAY));
  assert.deepEqual(arch.badges.map((b) => b.name), ['[archived]']);

  // The visible row does not gain a badge.
  assert.deepEqual(m.rows[1].badges, []);

  const withoutArchived = board.buildModel({ ...boardInput([liveRow, archivedRow]), sort: 'ram' });
  assert.deepEqual(withoutArchived.rows.map((r) => r.paneId), ['live-row']);
});

test('board: an archived live pane is hidden by default too', () => {
  const pane = { pane_id: 'w1:p1', workspace_id: 'w1', agent: 'claude', agent_status: 'done' };
  const input = {
    snap: { workspaces: [{ workspace_id: 'w1', label: 'one' }], panes: [{ pane_id: 'w1:p1' }], agents: [pane], tabs: [] },
    agents: [pane],
    mem: { tags: {}, status: {} },
    registry: [{ id: 'w1:p1', mode: 'pane', archived: true, archivedAt: iso(NOW) }],
    now: NOW,
  };
  assert.deepEqual(board.buildModel(input).rows, []);
  const shown = board.buildModel({ ...input, showArchived: true }).rows;
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].badges.map((b) => b.name), ['[archived]']);
});

test('board args: --all and --archived ask for archived rows', () => {
  assert.equal(board.parseArgs([]).showArchived, false);
  assert.equal(board.parseArgs(['--archived']).showArchived, true);
  const all = board.parseArgs(['--all']);
  assert.equal(all.scope, 'all');
  assert.equal(all.showArchived, true);
});

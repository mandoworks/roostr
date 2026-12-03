'use strict';
process.env.TZ = 'UTC';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-t3board-state-'));
process.env.CREW_BOARD_STATE_DIR = stateDir;

const t3board = require('../src/t3board');
const board = require('../src/board');

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ---- fixture T3 state database ----------------------------------------------

function makeDb(dir) {
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = path.join(dir, 'statev2.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT,
    created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT);
  CREATE TABLE orchestration_v2_projection_provider_sessions (
    provider_session_id TEXT, thread_id TEXT, provider TEXT, status TEXT,
    model TEXT, updated_at TEXT, payload_json TEXT);
  CREATE TABLE orchestration_v2_projection_provider_turns (
    thread_id TEXT, status TEXT, started_at TEXT, completed_at TEXT);
  CREATE TABLE orchestration_v2_projection_subagents (
    subagent_id TEXT, thread_id TEXT, parent_node_id TEXT, child_thread_id TEXT,
    provider TEXT, status TEXT, started_at TEXT, completed_at TEXT, updated_at TEXT);`);
  const thread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,?,?)');
  thread.run('thread-live', 'proj', 'Build the thing', 'acpRegistry_deepseek', '2026-11-27T00:00:00.000Z', '2026-11-27T05:00:00.000Z', null, null);
  thread.run('thread-failed', 'proj', 'Old broken task', 'antigravity', '2026-11-26T00:00:00.000Z', '2026-11-26T01:00:00.000Z', null, null);
  thread.run('thread-archived', 'proj', 'Archived task', 'opencode', '2026-11-25T00:00:00.000Z', '2026-11-25T01:00:00.000Z', '2026-11-26T00:00:00.000Z', null);
  thread.run('thread-child', 'proj', 'Child task', 'opencode', '2026-11-27T04:00:00.000Z', '2026-11-27T04:30:00.000Z', null, null);
  const session = db.prepare('INSERT INTO orchestration_v2_projection_provider_sessions VALUES (?,?,?,?,?,?,?)');
  session.run('sess-live', 'thread-live', 'acpRegistry_deepseek', 'ready', null, '2026-11-27T05:00:00.000Z',
    JSON.stringify({ cwd: '/work/live', model: 'model-live' }));
  session.run('sess-failed', 'thread-failed', 'antigravity', 'stopped', null, '2026-11-26T01:00:00.000Z',
    JSON.stringify({ cwd: '/work/old', model: 'model-old' }));
  const turn = db.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?,?,?,?)');
  turn.run('thread-live', 'running', '2026-11-27T04:59:00.000Z', null);
  turn.run('thread-failed', 'failed', '2026-11-26T00:59:00.000Z', '2026-11-26T01:00:00.000Z');
  const sub = db.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?,?,?,?,?,?,?,?,?)');
  sub.run('sub-1', 'thread-live', 'node-1', 'thread-child', 'opencode', 'running',
    '2026-11-27T04:05:00.000Z', null, '2026-11-27T04:06:00.000Z');
  db.close();
  return dbPath;
}

// ---- fixture /proc + cgroup trees --------------------------------------------

function makeProcAndCgroup(dir, threadId) {
  const procBase = path.join(dir, 'proc');
  const pid = 4242;
  const pidDir = path.join(procBase, String(pid));
  fs.mkdirSync(pidDir, { recursive: true });
  fs.writeFileSync(path.join(procBase, 'stat'), 'cpu  1 2 3\nbtime 1700000000\n');
  fs.writeFileSync(path.join(pidDir, 'environ'), Buffer.from(`PATH=/usr/bin\0T3CODE_THREAD_ID=${threadId}\0`));
  fs.writeFileSync(path.join(pidDir, 'cmdline'), Buffer.from('/usr/bin/node\0/usr/local/bin/dsh\0--profile\0acp\0'));
  // stat: starttime is field 22 = token 19 after the closing paren.
  const after = ['S', ...Array(18).fill('0'), '100000', '0', '0', '0', '0', '0'].join(' ');
  fs.writeFileSync(path.join(pidDir, 'stat'), `${pid} (dsh) ${after}\n`);
  const workDir = path.join(dir, 'workdir');
  fs.mkdirSync(workDir, { recursive: true });
  fs.symlinkSync(workDir, path.join(pidDir, 'cwd'));

  const uid = process.getuid();
  const slice = path.join(dir, 'cgroup', 'user.slice', `user-${uid}.slice`, `user@${uid}.service`,
    'app.slice', 'app-t3code.slice', 'app-t3code-agents.slice', 'app-t3code-agents-x.slice');
  const scope = path.join(slice, 't3code-acp-deadbeef.scope');
  fs.mkdirSync(scope, { recursive: true });
  fs.writeFileSync(path.join(scope, 'cgroup.procs'), `${pid}\n`);
  fs.writeFileSync(path.join(scope, 'memory.current'), '104857600\n');
  return { procBase, cgroupBase: path.join(dir, 'cgroup'), pid, workDir };
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-t3board-'));
  const dbPath = makeDb(dir);
  const { procBase, cgroupBase, workDir } = makeProcAndCgroup(dir, 'thread-live');
  return { dir, dbPath, procBase, cgroupBase, workDir };
}

test('snapshot: orchestrators from the database, archived skipped', () => {
  const { dir, dbPath, procBase, cgroupBase } = fixture();
  const entries = t3board.snapshot({ dbPath, procBase, cgroupBase });
  const byId = new Map(entries.map((e) => [e.id, e]));

  const live = byId.get('t3:thread:thread-live');
  assert.ok(live, 'live thread present');
  assert.equal(live.mode, 'orchestrator');
  assert.equal(live.role, 'orchestrator');
  assert.equal(live.state, 'working'); // running turn beats ready session
  assert.equal(live.task, 'Build the thing');
  assert.equal(live.model, 'model-live'); // from payload_json, column is null
  assert.equal(live.kind, 'acpRegistry_deepseek');
  assert.equal(live.cwd, '/work/live');
  assert.equal(live.host, 't3');

  const failed = byId.get('t3:thread:thread-failed');
  assert.equal(failed.state, 'failed');

  assert.ok(!byId.has('t3:thread:thread-archived'), 'archived thread excluded');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('snapshot: subagents and ACP scopes parent under their thread', () => {
  const { dir, dbPath, procBase, cgroupBase, workDir } = fixture();
  const entries = t3board.snapshot({ dbPath, procBase, cgroupBase });
  const byId = new Map(entries.map((e) => [e.id, e]));

  const sub = byId.get('t3:sub:sub-1');
  assert.ok(sub, 'subagent present');
  assert.equal(sub.parentId, 't3:thread:thread-live');
  assert.equal(sub.state, 'working');
  assert.equal(sub.task, 'Child task');

  const acp = byId.get('t3:acp:deadbeef');
  assert.ok(acp, 'ACP scope present');
  assert.equal(acp.parentId, 't3:thread:thread-live'); // from T3CODE_THREAD_ID in /proc environ
  assert.equal(acp.state, 'working'); // parent thread has a running turn
  assert.equal(acp.name, 'dsh');
  assert.equal(acp.pid, 4242);
  assert.equal(acp.rssKb, 102400); // 100 MiB cgroup memory.current, in KiB
  assert.equal(acp.startedAt, '2023-11-14T22:30:00.000Z'); // btime 22:13:20Z + starttime 100000/100 s
  assert.equal(acp.cwd, workDir);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('snapshot: missing database and trees fail soft to []', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-t3board-empty-'));
  const entries = t3board.snapshot({
    dbPath: path.join(dir, 'nope.sqlite'),
    procBase: path.join(dir, 'proc'),
    cgroupBase: path.join(dir, 'cgroup'),
  });
  assert.deepEqual(entries, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buildModel: t3 entries render as a t3 group with workers parented', () => {
  const { dir, dbPath, procBase, cgroupBase } = fixture();
  const registry = t3board.snapshot({ dbPath, procBase, cgroupBase });
  const snap = { agents: [], panes: [], workspaces: [], tabs: [], layouts: [] };
  const model = board.buildModel({
    snap,
    agents: [],
    screens: {},
    reports: {},
    rss: {},
    crewFor: () => null,
    trust: {},
    mem: { tags: {}, status: {} },
    now: Date.parse('2026-11-27T05:30:00.000Z'),
    registry,
    hostMem: null,
  });
  const rows = model.rows.filter((r) => r.workspace === 't3');
  assert.ok(rows.length >= 4, `expected t3 rows, got ${rows.length}`);
  const orch = model.orchestrators.find((n) => n.id === 't3:thread:thread-live');
  assert.ok(orch, 'live thread is an orchestrator node');
  const childIds = orch.children.map((r) => r.paneId).sort();
  assert.deepEqual(childIds, ['t3:acp:deadbeef', 't3:sub:sub-1']);
  const acpRow = orch.children.find((r) => r.paneId === 't3:acp:deadbeef');
  assert.equal(acpRow.ram.v, 102400);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('board source filter: resolveSource and parseArgs --source', () => {
  const { resolveSource } = require('../src/board/collect');
  assert.equal(board.parseArgs([]).source, 'auto');
  assert.equal(board.parseArgs(['--source', 't3']).source, 't3');
  assert.equal(board.parseArgs(['--source', 'herdr']).source, 'herdr');
  assert.equal(board.parseArgs(['--source', 'all']).source, 'all');
  assert.throws(() => board.parseArgs(['--source', 'bogus']), /source must be/);

  assert.equal(resolveSource('auto', { T3CODE_THREAD_ID: 'thr-1' }), 't3');
  assert.equal(resolveSource('auto', { HERDR_PANE_ID: 'w1:p1' }), 'herdr');
  assert.equal(resolveSource('auto', { T3CODE_THREAD_ID: 'thr-1', HERDR_PANE_ID: 'w1:p1' }), 'herdr');
  assert.equal(resolveSource('auto', {}), 'all');
  assert.equal(resolveSource('auto', { T3CODE_THREAD_ID: 'thr-1', ROOSTR_T3_BOARD: '0' }), 'herdr');
  assert.equal(resolveSource('all', { T3CODE_THREAD_ID: 'thr-1' }), 'all');
});

test('board thread scoping: parseArgs --thread and buildModel hereThreadId', () => {
  const runner = require('../src/runner');
  const parsed = board.parseArgs(['--thread', 'thr-abc']);
  assert.equal(parsed.thread, 'thr-abc');
  assert.equal(parsed.scope, 'here');

  const runParsed = runner.parseRunArgs(['--kind', 'opencode', '--task', 'hi', '--parent', 't3:thread:thr-abc']);
  assert.equal(runParsed.parentId, 't3:thread:thr-abc');

  const { dir, dbPath, procBase, cgroupBase } = fixture();
  const registry = t3board.snapshot({ dbPath, procBase, cgroupBase });
  const snap = { agents: [], panes: [], workspaces: [], tabs: [], layouts: [] };
  const model = board.buildModel({
    snap,
    agents: [],
    screens: {},
    reports: {},
    rss: {},
    crewFor: () => null,
    trust: {},
    mem: { tags: {}, status: {} },
    now: Date.parse('2026-11-27T05:30:00.000Z'),
    registry,
    hostMem: null,
    hereThreadId: 'thread-live',
  });
  assert.equal(model.orchestrators.length, 1);
  assert.equal(model.orchestrators[0].id, 't3:thread:thread-live');
  assert.deepEqual(
    model.orchestrators[0].children.map((r) => r.paneId).sort(),
    ['t3:acp:deadbeef', 't3:sub:sub-1'],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

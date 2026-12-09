'use strict';
// roostrd control plane, the optional Herdr viewer adapter, and the tasks
// dispatch / owns gate. Everything here is hermetic: no live Herdr, no real
// signals, no real git commands.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('node:net');
const os = require('os');
const path = require('path');

const roostrd = require('../src/roostrd');
const viewers = require('../src/viewers/herdr');
const tasks = require('../src/tasks');
const registry = require('../src/registry');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostrd-'));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function tmpDir(name) {
  const d = path.join(tmpRoot, name);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

function meminfoFixture() {
  return [
    'MemTotal:       16384000 kB',
    'MemFree:         2048000 kB',
    'MemAvailable:    8192000 kB',
    'SwapTotal:       4096000 kB',
    'SwapFree:        1024000 kB',
    '',
  ].join('\n');
}

// ---- path resolution -------------------------------------------------------

test('paths: socket and pid file resolve under an explicit dir', () => {
  const dir = tmpDir('paths');
  assert.equal(roostrd.socketPath({ dir }), path.join(dir, 'roostrd.sock'));
  assert.equal(roostrd.pidFile({ dir }), path.join(dir, 'roostrd.pid'));
});

test('paths: explicit file wins and env dir is honored', () => {
  assert.equal(roostrd.socketPath({ file: '/tmp/x.sock' }), '/tmp/x.sock');
  const dir = tmpDir('envpaths');
  assert.equal(roostrd.socketPath({ env: { ROOSTR_STATE_DIR: dir } }), path.join(dir, 'roostrd.sock'));
});

// ---- sampling --------------------------------------------------------------

test('parseMeminfo: reads KiB totals and computes percent used', () => {
  const m = roostrd.parseMeminfo(meminfoFixture());
  assert.equal(m.totalKb, 16384000);
  assert.equal(m.availableKb, 8192000);
  assert.equal(m.memUsedPct, 50);
  assert.equal(m.swapUsedKb, 3072000);
  assert.equal(m.swapUsedPct, 75);
});

test('sampleHostMemory: reads a fixture meminfo and the swapy census', () => {
  const dir = tmpDir('mem');
  const mem = path.join(dir, 'meminfo');
  fs.writeFileSync(mem, meminfoFixture());
  const census = path.join(dir, 'swapy.json');
  fs.writeFileSync(census, JSON.stringify({ usedPct: 91 }));
  const sample = roostrd.sampleHostMemory({ meminfoFile: mem, swapyCensusFile: census });
  assert.equal(sample.meminfo.totalKb, 16384000);
  assert.equal(sample.swapy.usedPct, 91);
  // A missing file is a null field, never a throw.
  assert.equal(roostrd.sampleHostMemory({ meminfoFile: path.join(dir, 'nope'), swapyCensusFile: census }).meminfo, null);
});

test('sampleWorkerRss: sums the tree for a live pid and reports dead ones', () => {
  const table = new Map([
    [10, { ppid: 1, rss: 100 }],
    [11, { ppid: 10, rss: 50 }],
  ]);
  const rows = roostrd.sampleWorkerRss({
    workers: [
      { id: 'alive', pid: 10 },
      { id: 'dead', pid: 99 },
      { id: 'nopid', pid: null },
    ],
    table,
  });
  assert.deepEqual(rows[0], { id: 'alive', pid: 10, rssKb: 150, alive: true });
  assert.deepEqual(rows[1], { id: 'dead', pid: 99, rssKb: null, alive: false });
  assert.deepEqual(rows[2], { id: 'nopid', pid: null, rssKb: null, alive: false });
});

// ---- reconciliation --------------------------------------------------------

test('reconcileDeadWorkers: fails crashed and dead-hibernated workers, keeps alive ones', () => {
  const table = new Map([[20, { ppid: 1, rss: 10 }]]);
  const updated = [];
  const workers = [
    { id: 'crashed', state: 'working', pid: 77 },
    { id: 'alive', state: 'working', pid: 20 },
    { id: 'asleep', state: 'working', pid: 88, hibernated: true },
    { id: 'asleep-alive', state: 'waiting-approval', pid: 20, hibernated: true },
    { id: 'done', state: 'done', pid: 55 },
  ];
  const missingTracker = new Map();
  const updateStatus = (id, patch) => updated.push([id, patch]);
  // First miss for a working row only records `missingSince`; it is not failed.
  const processAlive = () => false;
  const first = roostrd.reconcileDeadWorkers({ workers, table, updateStatus, missingTracker, processAlive, now: 1000 });
  assert.deepEqual(first, ['asleep']);
  assert.deepEqual(
    updated.find(([id]) => id === 'crashed')[1],
    { missingSince: new Date(1000).toISOString() },
  );
  // Second consecutive miss fails the working row.
  const reconciled = roostrd.reconcileDeadWorkers({ workers, table, updateStatus, missingTracker, processAlive, now: 11000 });
  reconciled.sort();
  assert.deepEqual(reconciled, ['asleep', 'crashed']);
  const crashed = updated.filter(([id, patch]) => id === 'crashed' && patch.state === 'failed');
  assert.deepEqual(crashed[0][1], { state: 'failed', exitCode: null, missingSince: null });
  const asleep = updated.find(([id, patch]) => id === 'asleep' && patch.state === 'failed');
  assert.equal(asleep[1].note, 'died while hibernated');
  assert.equal(asleep[1].hibernated, false);
  // The live pids were never touched.
  assert.deepEqual(updated.filter(([id]) => id === 'alive' || id === 'asleep-alive'), []);
});

test('reconcileDeadWorkers: an empty table is not death; it probes the pid', () => {
  const updates = [];
  const out = roostrd.reconcileDeadWorkers({
    workers: [{ id: 'live', state: 'working', pid: 4242 }],
    table: new Map(),
    processAlive: () => true,
    updateStatus: (id, patch) => updates.push([id, patch]),
    missingTracker: new Map(),
  });
  assert.deepEqual(out, []);
  assert.deepEqual(updates, []);
});

test('reconcileDeadWorkers: a failed ps snapshot is not death; it probes the pid', () => {
  const failed = new Map();
  failed.complete = false;
  const updates = [];
  const out = roostrd.reconcileDeadWorkers({
    workers: [{ id: 'live', state: 'working', pid: 4242 }],
    table: failed,
    processAlive: () => true,
    updateStatus: (id, patch) => updates.push([id, patch]),
    missingTracker: new Map(),
  });
  assert.deepEqual(out, []);
  assert.deepEqual(updates, []);
});

test('reconcileDeadWorkers: a pid missing from a populated table is probed before failing', () => {
  const updates = [];
  const args = {
    workers: [{ id: 'live', mode: 'headless', state: 'working', pid: 4242 }],
    table: new Map([[1, { ppid: 0, rss: 1 }]]),
    processAlive: () => true,
    groupAlive: () => false,
    updateStatus: (id, patch) => updates.push([id, patch]),
    missingTracker: new Map(),
  };
  roostrd.reconcileDeadWorkers(args);
  roostrd.reconcileDeadWorkers(args);
  assert.deepEqual(updates, []);
});

test('reconcileDeadWorkers: a dead supervisor with a live process group is not failed', () => {
  const args = {
    workers: [{ id: 'orphan', mode: 'headless', state: 'working', pid: 4242 }],
    table: new Map([[1, { ppid: 0, rss: 1 }]]),
    processAlive: () => false,
    groupAlive: () => true,
    updateStatus: () => {},
    missingTracker: new Map(),
  };
  assert.deepEqual(roostrd.reconcileDeadWorkers(args), []);
  assert.deepEqual(roostrd.reconcileDeadWorkers(args), []);
  // Once the group is empty too, the second miss fails the row.
  args.groupAlive = () => false;
  assert.deepEqual(roostrd.reconcileDeadWorkers(args), []);
  assert.deepEqual(roostrd.reconcileDeadWorkers(args), ['orphan']);
});

test('reconcileDeadWorkers: a worker seen alive clears its miss count', () => {
  const updates = [];
  roostrd.reconcileDeadWorkers({
    workers: [{ id: 'w', state: 'working', pid: 77, missingSince: new Date(1000).toISOString() }],
    table: new Map([[77, { ppid: 1, rss: 1 }]]),
    processAlive: () => true,
    updateStatus: (id, patch) => updates.push([id, patch]),
    missingTracker: new Map(),
    now: 2000,
  });
  assert.deepEqual(updates, [['w', { missingSince: null }]]);
});

// ---- idle reap -------------------------------------------------------------

test('reapIdle: reaps an idle worker whose pid and command still match', () => {
  const dir = tmpDir('reap');
  const now = Date.now();
  const worker = {
    id: 'idle-1',
    state: 'idle',
    pid: 4242,
    command: 'node worker.js',
    kind: 'opencode',
    session: 'sess-1',
    updatedAt: new Date(now - 40 * 60 * 1000).toISOString(),
  };
  const table = new Map([[4242, { ppid: 1, rss: 100 }]]);
  const kills = [];
  const res = roostrd.reapIdle({
    workers: [worker],
    table,
    now,
    idleMinutes: 30,
    registryDir: dir,
    killImpl: (pid, sig) => kills.push([pid, sig]),
  });
  assert.deepEqual(res.reaped, ['idle-1']);
  assert.deepEqual(kills, [[4242, 'SIGTERM']]);
});

test('reapIdle: skips an idle worker whose pid is not running', () => {
  const dir = tmpDir('reap-dead');
  const now = Date.now();
  const worker = {
    id: 'idle-2',
    state: 'idle',
    pid: 9999,
    command: 'node gone.js',
    kind: 'opencode',
    updatedAt: new Date(now - 40 * 60 * 1000).toISOString(),
  };
  const res = roostrd.reapIdle({
    workers: [worker],
    table: new Map(),
    now,
    idleMinutes: 30,
    registryDir: dir,
    killImpl: () => { throw new Error('must not signal'); },
  });
  assert.deepEqual(res.reaped, []);
  assert.equal(res.skipped[0].id, 'idle-2');
});

// ---- the tick --------------------------------------------------------------

test('runCycle: returns and broadcasts one event with reconciled workers', async () => {
  const dir = tmpDir('cycle');
  const events = [];
  const expired = [];
  const event = await roostrd.runCycle({
    dir,
    now: Date.now(),
    meminfoFile: (() => { const f = path.join(dir, 'mi'); fs.writeFileSync(f, meminfoFixture()); return f; })(),
    processTable: new Map(),
    processAlive: () => false,
    workers: [{ id: 'gone', state: 'working', pid: 123456, missingSince: new Date(1000).toISOString() }],
    updateStatus: (id) => expired.push(id),
    broadcast: (e) => events.push(e),
    governor: { findIdlePanes: () => [], reapWorker: () => ({ killed: false }) },
    approvals: { expireStaleApprovals: () => [] },
  });
  assert.equal(event.type, 'tick');
  assert.equal(event.memory.meminfo.totalKb, 16384000);
  assert.deepEqual(event.reconciled, ['gone']);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'tick');
});

test('expireApprovals: reports only approvals this sweep timed out', () => {
  const stamp = new Date(1000).toISOString();
  const list = [
    { id: 'a', status: 'denied-timeout', decidedBy: 'system:ttl', decidedAt: stamp },
    { id: 'b', status: 'pending' },
    { id: 'c', status: 'denied-timeout', decidedBy: 'operator', decidedAt: stamp },
  ];
  const ids = roostrd.expireApprovals({ approvals: { expireStaleApprovals: () => list } }, 1000);
  assert.deepEqual(ids, ['a']);
});

// ---- socket server ---------------------------------------------------------

function waitForLines(socket, count) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n').filter(Boolean);
      if (lines.length >= count) {
        socket.off('data', onData);
        resolve(lines.map((l) => JSON.parse(l)));
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
    setTimeout(() => reject(new Error('timed out waiting for socket data')), 3000).unref();
  });
}

test('server: binds the socket, writes a pid file, and streams NDJSON ticks', async () => {
  const dir = tmpDir('server');
  const handle = await roostrd.startServer({
    dir,
    processTable: new Map(),
    workers: [],
    governor: { findIdlePanes: () => [], reapWorker: () => ({ killed: false }) },
    approvals: { expireStaleApprovals: () => [] },
  });
  try {
    assert.ok(fs.existsSync(handle.socket));
    assert.ok(fs.existsSync(handle.pidFile));
    const client = net.connect(handle.socket);
    await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
    const hello = await waitForLines(client, 1);
    assert.equal(hello[0].type, 'hello');
    const tick = waitForLines(client, 1);
    await handle.runOnce();
    const got = await tick;
    assert.equal(got[0].type, 'tick');
    client.destroy();
  } finally {
    await handle.stop();
  }
  assert.ok(!fs.existsSync(handle.socket));
  assert.ok(!fs.existsSync(handle.pidFile));
});

test('status/stop: report a live pid and a stale pid file', () => {
  const dir = tmpDir('status');
  const pidFile = roostrd.pidFile({ dir });
  fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, socket: roostrd.socketPath({ dir }), startedAt: new Date().toISOString() }));
  const live = roostrd.status({ dir });
  assert.equal(live.running, true);
  assert.equal(live.pid, process.pid);

  fs.writeFileSync(pidFile, JSON.stringify({ pid: 4000000, startedAt: new Date().toISOString() }));
  const stale = roostrd.status({ dir });
  assert.equal(stale.running, false);
  assert.equal(stale.stale, true);
  const killed = [];
  const stopped = roostrd.stop({ dir, killImpl: (pid, sig) => { killed.push([pid, sig]); const e = new Error('no such process'); e.code = 'ESRCH'; throw e; } });
  assert.equal(stopped.stopped, false);
  // Only the liveness probe (signal 0); no SIGTERM was sent.
  assert.ok(killed.every(([, sig]) => sig === 0));
});

// ---- Herdr viewer adapter --------------------------------------------------

test('isAvailable: false and cached when the binary is missing', async () => {
  const saved = process.env.HERDR_BIN_PATH;
  process.env.HERDR_BIN_PATH = path.join(tmpDir('nobin'), 'herdr');
  viewers.resetAvailabilityCache();
  try {
    assert.equal(await viewers.isAvailable({ force: true }), false);
    // A cached false must not run the probe.
    const cached = await viewers.isAvailable({ probe: () => { throw new Error('probe must not run'); } });
    assert.equal(cached, false);
  } finally {
    if (saved === undefined) delete process.env.HERDR_BIN_PATH;
    else process.env.HERDR_BIN_PATH = saved;
    viewers.resetAvailabilityCache();
  }
});

test('isAvailable: true when the binary exists and the probe answers, then cached', async () => {
  const dir = tmpDir('bin');
  const fake = path.join(dir, 'herdr');
  fs.writeFileSync(fake, '#!/usr/bin/env node\nprocess.stdout.write("{}");\n');
  fs.chmodSync(fake, 0o700);
  const saved = process.env.HERDR_BIN_PATH;
  process.env.HERDR_BIN_PATH = fake;
  viewers.resetAvailabilityCache();
  try {
    assert.equal(await viewers.isAvailable({ force: true, probe: async () => ({}) }), true);
    const cached = await viewers.isAvailable({ probe: () => { throw new Error('probe must not rerun'); } });
    assert.equal(cached, true);
  } finally {
    if (saved === undefined) delete process.env.HERDR_BIN_PATH;
    else process.env.HERDR_BIN_PATH = saved;
    viewers.resetAvailabilityCache();
  }
});

test('openViewerPane: creates a labeled pane and passes the resume args', async () => {
  const calls = [];
  const res = await viewers.openViewerPane(
    { id: 'w1', tool: 'claude', sessionId: 'sid-9', cwd: '/tmp' },
    {
      listPanes: async () => [],
      splitPane: async (...a) => { calls.push(['split', ...a]); return 'pane-9'; },
      renamePane: async (...a) => calls.push(['rename', ...a]),
      startAgent: async (...a) => calls.push(['start', ...a]),
    }
  );
  assert.equal(res.paneId, 'pane-9');
  assert.equal(res.created, true);
  const start = calls.find((c) => c[0] === 'start');
  assert.deepEqual(start.slice(1), ['w1', 'claude', 'pane-9', ['--resume', 'sid-9']]);
});

test('openViewerPane: focuses an existing viewer pane instead of opening another', async () => {
  const focused = [];
  const res = await viewers.openViewerPane(
    { id: 'w2', tool: 'opencode', sessionId: 's2' },
    {
      listPanes: async () => [{ pane_id: 'pane-3', label: 'roostr-viewer:w2' }],
      focusAgent: async (id) => focused.push(id),
      splitPane: async () => { throw new Error('must not split'); },
    }
  );
  assert.equal(res.paneId, 'pane-3');
  assert.equal(res.created, false);
  assert.deepEqual(focused, ['pane-3']);
});

test('resumeArgs: maps each tool to its session flag', () => {
  assert.deepEqual(viewers.resumeArgs('claude', 'x'), ['--resume', 'x']);
  assert.deepEqual(viewers.resumeArgs('kilo', 'x'), ['--session', 'x']);
  assert.equal(viewers.resumeArgs('claude', null), null);
});

// ---- tasks: owns gate, dispatch, verify ------------------------------------

function writeTaskFile(name, tasksList) {
  const file = path.join(tmpDir(`tasks-${name}`), 'tasks.json');
  const raw = { version: 1, tasks: tasksList };
  raw.approval = { approved: true, hash: tasks.planHash(raw) };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  return file;
}

// A host with room to spare: dispatch reads the real host through the governor
// unless a sample is injected, and a loaded machine holds the wave, so the
// spawn never happens and these tests fail for a reason outside the code.
const ROOMY_HOST = {
  availableKb: 8 * 1024 * 1024,
  totalKb: 16 * 1024 * 1024,
  swapUsedPct: 0,
  load1: 0.5,
  cpus: 8,
};

test('checkOwns: flags any changed file outside the declared owns', () => {
  const ok = tasks.checkOwns(['src/roostrd.js', './src/tasks.js'], ['src/roostrd.js', 'src/tasks.js']);
  assert.equal(ok.ok, true);
  const bad = tasks.checkOwns(['src/roostrd.js', 'README.md'], ['src/roostrd.js']);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.offenders, ['README.md']);
});

test('changedFiles: drops vendored dependency trees and symlinked artifacts', async () => {
  const dir = tmpDir('changed');
  fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link.js'));
  const cmd = async (bin, args) => {
    if (args[0] === 'diff') return { code: 0, stdout: 'src/a.js\n' };
    if (args[0] === 'ls-files') return { code: 0, stdout: 'dashboard/node_modules\nlink.js\nsrc/new.js\n' };
    return { code: 0, stdout: '' };
  };
  const changed = await tasks.changedFiles(cmd, dir);
  assert.deepEqual(changed.sort(), ['src/a.js', 'src/new.js']);
});

test('verifyTask: passes when the diff is owned and verify.sh exits 0', async () => {
  const file = writeTaskFile('verify-ok', [{
    id: 'pkg-a', title: 'x', kind: 'feature', brief: 'b.md', report: 'r.md',
    owns: ['src/roostrd.js', 'src/tasks.js'],
  }]);
  const logs = [];
  const exec = async (bin, args) => {
    if (bin === 'git' && args[0] === 'diff') return { code: 0, stdout: 'src/roostrd.js\nsrc/tasks.js\n' };
    if (bin === 'git' && args[0] === 'ls-files') return { code: 0, stdout: '' };
    if (bin === 'env') return { code: 0, stdout: 'ALL CHECKS PASSED' };
    return { code: 0, stdout: '' };
  };
  const code = await tasks.verifyTask(['pkg-a', '--file', file], {
    execFile: exec,
    env: {},
    cwd: process.cwd(),
    verifyCwd: process.cwd(),
    ledgerAppend: (e) => logs.push(e),
  });
  assert.equal(code, 0);
  assert.equal(logs[0].result, 'pass');
  assert.equal(logs[0].gate, 'ok');
});

test('verifyTask: blocks when a changed file is outside owns', async () => {
  const file = writeTaskFile('verify-bad', [{
    id: 'pkg-b', title: 'x', kind: 'feature', brief: 'b.md', report: 'r.md',
    owns: ['src/roostrd.js'],
  }]);
  const logs = [];
  const exec = async (bin, args) => {
    if (bin === 'git' && args[0] === 'diff') return { code: 0, stdout: 'src/roostrd.js\nREADME.md\n' };
    if (bin === 'git' && args[0] === 'ls-files') return { code: 0, stdout: '' };
    if (bin === 'env') throw new Error('verify.sh must not run when the gate fails');
    return { code: 0, stdout: '' };
  };
  const code = await tasks.verifyTask(['pkg-b', '--file', file], {
    execFile: exec,
    env: {},
    cwd: process.cwd(),
    verifyCwd: process.cwd(),
    ledgerAppend: (e) => logs.push(e),
  });
  assert.equal(code, 1);
  assert.equal(logs[0].result, 'blocked');
  assert.deepEqual(logs[0].offenders, ['README.md']);
});

test('dispatch: --dry-run lists ready tasks and changes nothing', async () => {
  const file = writeTaskFile('dry', [
    { id: 'a', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'done', depends_on: [] },
    { id: 'b', title: 'B', kind: 'feature', brief: 'b', report: 'r', status: 'pending', depends_on: ['a'] },
    { id: 'c', title: 'C', kind: 'feature', brief: 'b', report: 'r', status: 'pending', depends_on: ['b'] },
  ]);
  const out = [];
  const code = await tasks.dispatch(['--file', file, '--dry-run'], {
    stdout: { write: (m) => out.push(m) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.match(out.join(''), /would dispatch b/);
  assert.doesNotMatch(out.join(''), /would dispatch c/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[1].status, 'pending');
});

test('dispatch: cuts a worktree and spawns a headless worker, then marks it working', async () => {
  const file = writeTaskFile('real', [
    { id: 'a', title: 'A task', kind: 'feature', brief: 'b', report: 'r', status: 'pending', depends_on: [], tool: 'opencode' },
  ]);
  const gitCalls = [];
  const spawned = [];
  const exec = async (bin, args) => { gitCalls.push([bin, ...args]); return { code: 0, stdout: '', stderr: '' }; };
  const spawnHeadless = async (opts) => { spawned.push(opts); return { id: opts.id, pid: 4321, logFile: '/tmp/x.log', state: 'working' }; };
  const code = await tasks.dispatch(['--file', file, '--root', path.join(tmpRoot, 'wts')], {
    execFile: exec,
    spawnHeadless,
    cwd: tmpRoot,
    env: {},
    hostSample: () => ROOMY_HOST,
    registryOptions: { dir: path.join(tmpRoot, 'dispatch-reg') },
    ledgerFile: path.join(tmpRoot, 'ledger.jsonl'),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.deepEqual(gitCalls[0].slice(0, 3), ['git', 'worktree', 'add']);
  assert.equal(spawned[0].kind, 'opencode');
  assert.equal(spawned[0].orchestrator, 'head-honcho');
  assert.match(spawned[0].task, /Read and follow b/);
  const entry = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'ledger.jsonl'), 'utf8').trim());
  assert.equal(entry.event, 'spawn');
  assert.equal(entry.task, 'a');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].status, 'working');
});

test('dispatch: falls back to the orchestrator registered for the cwd', async () => {
  const file = writeTaskFile('owner-cwd', [
    { id: 'a', title: 'A task', kind: 'feature', brief: 'b', report: 'r', status: 'pending', depends_on: [], tool: 'opencode' },
  ]);
  const stateDir = path.join(tmpRoot, 'owner-cwd-reg');
  const projDir = path.join(tmpRoot, 'owner-cwd-proj');
  fs.mkdirSync(projDir, { recursive: true });
  registry.registerWorker(
    { id: 'orch-cwd', role: 'orchestrator', mode: 'orchestrator', state: 'working', cwd: projDir },
    { dir: stateDir },
  );
  const spawned = [];
  const code = await tasks.dispatch(['--file', file, '--root', path.join(tmpRoot, 'owner-cwd-wt')], {
    execFile: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawnHeadless: async (opts) => { spawned.push(opts); return { id: opts.id, pid: 1 }; },
    cwd: projDir,
    env: {},
    hostSample: () => ROOMY_HOST,
    registryOptions: { dir: stateDir },
    ledgerFile: path.join(stateDir, 'ledger.jsonl'),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(spawned[0].owner, 'orch-cwd');
  assert.equal(spawned[0].orchestrator, 'orch-cwd');
});

test('dispatch: falls back to T3CODE_THREAD_ID as t3:<id>', async () => {
  const file = writeTaskFile('owner-t3', [
    { id: 'a', title: 'A task', kind: 'feature', brief: 'b', report: 'r', status: 'pending', depends_on: [], tool: 'opencode' },
  ]);
  const stateDir = path.join(tmpRoot, 'owner-t3-reg');
  const projDir = path.join(tmpRoot, 'owner-t3-proj');
  fs.mkdirSync(projDir, { recursive: true });
  const spawned = [];
  const code = await tasks.dispatch(['--file', file, '--root', path.join(tmpRoot, 'owner-t3-wt')], {
    execFile: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawnHeadless: async (opts) => { spawned.push(opts); return { id: opts.id, pid: 1 }; },
    cwd: projDir,
    env: { T3CODE_THREAD_ID: 'thread-abc' },
    hostSample: () => ROOMY_HOST,
    registryOptions: { dir: stateDir },
    ledgerFile: path.join(stateDir, 'ledger.jsonl'),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(spawned[0].owner, 't3:thread-abc');
  assert.equal(spawned[0].orchestrator, 't3:thread-abc');
  // A thread owner is stamped on the worker, not registered as an orchestrator.
  assert.equal(registry.getWorker('t3:thread-abc', { dir: stateDir }), null);
});

test('dispatch: an injected host sample replaces the real host read', async () => {
  const file = writeTaskFile('injected', [
    { id: 'a', title: 'A task', kind: 'feature', brief: 'b', report: 'r', status: 'pending', depends_on: [], tool: 'opencode' },
  ]);
  // If dispatch falls back to the real host, this throws; the injected sample
  // must be the only source the gate reads.
  const ram = require('../src/ram');
  const realHostCapacity = ram.hostCapacity;
  ram.hostCapacity = () => { throw new Error('read the real host'); };
  try {
    const spawned = [];
    const err = [];
    const code = await tasks.dispatch(['--file', file, '--root', path.join(tmpRoot, 'injected-wt')], {
      execFile: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawnHeadless: async (opts) => { spawned.push(opts); return { id: opts.id, pid: 1 }; },
      cwd: tmpRoot,
      env: {},
      hostSample: () => ROOMY_HOST,
      registryOptions: { dir: path.join(tmpRoot, 'injected-reg') },
      ledgerFile: path.join(tmpRoot, 'injected-ledger.jsonl'),
      stdout: { write: () => {} },
      stderr: { write: (m) => err.push(m) },
    });
    assert.equal(code, 0, err.join(''));
    assert.equal(spawned.length, 1);
  } finally {
    ram.hostCapacity = realHostCapacity;
  }
});

test('daemon: a second serve on the same state dir refuses with a clear message', async () => {
  const dir = tmpDir('lock');
  const opts = {
    dir,
    processTable: new Map(),
    workers: [],
    governor: { findIdlePanes: () => [], reapWorker: () => ({ killed: false }) },
    approvals: { expireStaleApprovals: () => [] },
  };
  const first = await roostrd.startServer(opts);
  try {
    await assert.rejects(() => roostrd.startServer(opts), /already running/);
    const err = [];
    const code = await roostrd.main(['serve'], {
      dir,
      stdout: { write: () => {} },
      stderr: { write: (m) => err.push(m) },
    });
    assert.equal(code, 1);
    assert.match(err.join(''), /already running/);
    // The first daemon still owns the pid file.
    assert.equal(roostrd.status({ dir }).running, true);
    assert.equal(roostrd.status({ dir }).pid, process.pid);
  } finally {
    await first.stop();
  }
});

test('daemon: a stale pid file does not block a new serve', async () => {
  const dir = tmpDir('stale-lock');
  fs.writeFileSync(roostrd.pidFile({ dir }), JSON.stringify({ pid: 4000000, startedAt: new Date().toISOString() }));
  const handle = await roostrd.startServer({
    dir,
    processTable: new Map(),
    workers: [],
    governor: { findIdlePanes: () => [], reapWorker: () => ({ killed: false }) },
    approvals: { expireStaleApprovals: () => [] },
  });
  try {
    assert.equal(roostrd.status({ dir }).running, true);
  } finally {
    await handle.stop();
  }
  assert.ok(!fs.existsSync(roostrd.pidFile({ dir })));
});

test('main: dispatch and verify return a promise so the CLI can await them', () => {
  const p = tasks.main(['dispatch', '--dry-run', '--file', writeTaskFile('promise', [
    { id: 'a', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'pending', depends_on: [] },
  ])]);
  assert.equal(typeof p.then, 'function');
  return p;
});

test('daemon main: status reports not running for a stale pid file', async () => {
  const dir = tmpDir('main');
  fs.writeFileSync(roostrd.pidFile({ dir }), JSON.stringify({ pid: 4000000 }));
  const out = [];
  const code = await roostrd.main(['status', '--json'], {
    dir,
    stdout: { write: (m) => out.push(m) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 1);
  assert.equal(JSON.parse(out.join('')).running, false);
});

test('reconcile: a detached t3 worker is not failed by a dead cli pid', () => {
  const updates = [];
  const out = roostrd.reconcileDeadWorkers({
    workers: [{ id: 'w', state: 'working', pid: 123, kind: 't3', session: 'mcp:a' }],
    table: new Map(),
    updateStatus: (id, patch) => updates.push([id, patch]),
  });
  assert.deepEqual(out, []);
  assert.deepEqual(updates, []);
});

test('sweepT3Workers: thread status maps to state and emits only a transition', async () => {
  const updates = [];
  const events = [];
  const out = await roostrd.sweepT3Workers({
    workers: [{ id: 'w', state: 'working', kind: 't3', session: 'mcp:a', task: 't' }],
    updateStatus: (id, patch) => updates.push([id, patch]),
    statusFn: async () => ({ status: 'waiting', blocked: true }),
    emit: async (ev) => events.push(ev),
  });
  assert.deepEqual(out, [{ id: 'w', state: 'waiting-approval' }]);
  assert.equal(updates[0][0], 'w');
  assert.equal(updates[0][1].state, 'waiting-approval');
  assert.deepEqual(events, ['worker.blocked']);

  const quiet = await roostrd.sweepT3Workers({
    workers: [{ id: 'w', state: 'waiting-approval', kind: 't3', session: 'mcp:a' }],
    updateStatus: () => {},
    statusFn: async () => ({ status: 'waiting', blocked: true }),
    emit: async () => { throw new Error('should not emit'); },
  });
  assert.deepEqual(quiet, []);
});

test('sweepT3Workers reads a mac thread over its own link', async () => {
  let seen = null;
  await roostrd.sweepT3Workers({
    workers: [{ id: 'w', state: 'working', kind: 't3', session: 'mcp:a', remoteHost: 'mac', mcpUrl: 'http://mac:1' }],
    updateStatus: () => {},
    statusFn: async (thread, opts) => { seen = opts; return { status: 'working' }; },
    emit: async () => {},
  });
  assert.equal(seen.remote.sshHost, 'mac');
  assert.equal(seen.mcpUrl, 'http://mac:1');
});

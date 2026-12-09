'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const roostrd = require('../src/roostrd');
const runner = require('../src/runner');
const registry = require('../src/registry');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-terminal-outcome-'));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function readLedger(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text) return [];
  return text.split('\n').map((line) => JSON.parse(line));
}

function makeDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('roostrd: worker marked done by reconcileDeadWorkers writes one exit row', () => {
  const dir = makeDir('reconcile-done');
  const logFile = path.join(dir, 'w-done.log');
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(`${logFile}.exit`, '0\n');

  const now = Date.parse('2026-12-01T10:05:00.000Z');
  const worker = {
    id: 'w-done',
    runId: 'run-done-1',
    mode: 'headless',
    state: 'working',
    pid: 999001,
    logFile,
    startedAt: '2026-12-01T10:00:00.000Z',
  };

  const patches = [];
  const reconciled = roostrd.reconcileDeadWorkers({
    workers: [worker],
    table: new Map(),
    processAlive: () => false,
    groupAlive: () => false,
    updateStatus: (id, patch) => patches.push([id, patch]),
    dispatchWakeup: () => {},
    now,
    ledgerFile,
  });

  assert.deepEqual(reconciled, ['w-done']);
  assert.equal(patches[0][1].state, 'done');
  const rows = readLedger(ledgerFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'outcome');
  assert.equal(rows[0].stage, 'exit');
  assert.equal(rows[0].runId, 'run-done-1');
  assert.equal(rows[0].outcome, 'pass');
  assert.equal(rows[0].exitCode, 0);
  assert.equal(rows[0].durationMs, 5 * 60 * 1000);
});

test('roostrd: exit 143 gives blocked outcome', () => {
  const dir = makeDir('reconcile-143');
  const logFile = path.join(dir, 'w-killed.log');
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(`${logFile}.exit`, '143\n');

  const now = Date.parse('2026-12-01T10:02:00.000Z');
  const worker = {
    id: 'w-killed',
    runId: 'run-killed-143',
    mode: 'headless',
    state: 'working',
    pid: 999002,
    logFile,
    startedAt: '2026-12-01T10:00:00.000Z',
  };

  roostrd.reconcileDeadWorkers({
    workers: [worker],
    table: new Map(),
    processAlive: () => false,
    groupAlive: () => false,
    updateStatus: () => {},
    dispatchWakeup: () => {},
    now,
    ledgerFile,
  });

  const rows = readLedger(ledgerFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, 'exit');
  assert.equal(rows[0].runId, 'run-killed-143');
  assert.equal(rows[0].outcome, 'blocked');
  assert.equal(rows[0].exitCode, 143);
});

test('runner.refreshHeadless: exit 143 gives blocked outcome and t3 terminal writes exit row', async () => {
  const dir = makeDir('refresh-143-t3');
  const regFile = path.join(dir, 'registry.json');
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const startedAt = '2026-12-01T10:00:00.000Z';

  fs.writeFileSync(regFile, `${JSON.stringify({
    workers: [
      { id: 'w-sig', runId: 'run-sig-143', mode: 'headless', state: 'working', pid: 2147483500, startedAt, exitCode: 143, rssKb: null },
      { id: 'w-already', runId: 'run-already-done', mode: 'headless', state: 'done', pid: 2147483501, startedAt, exitCode: 0, rssKb: 0 },
    ],
  }, null, 2)}\n`);

  const now = () => new Date('2026-12-01T10:03:00.000Z');
  await runner.refreshHeadless({
    registryFile: regFile,
    ledgerFile,
    now,
    processTable: async () => new Map(),
    processAlive: () => false,
    groupAlive: () => false,
  });

  const rows = readLedger(ledgerFile);
  assert.equal(rows.length, 2);
  const byRun = Object.fromEntries(rows.map((r) => [r.runId, r]));
  assert.equal(byRun['run-sig-143'].outcome, 'blocked');
  assert.equal(byRun['run-sig-143'].exitCode, 143);
  assert.equal(byRun['run-already-done'].outcome, 'pass');
});

test('roostrd: two reconcile passes write only one exit row per run', () => {
  const dir = makeDir('reconcile-twice');
  const logFile = path.join(dir, 'w-twice.log');
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(`${logFile}.exit`, '0\n');

  const now = Date.parse('2026-12-01T10:05:00.000Z');
  // Pass fresh worker objects each tick to simulate registry reload without exitOutcomeRecorded.
  const makeWorker = () => ({
    id: 'w-twice',
    runId: 'run-twice-1',
    mode: 'headless',
    state: 'working',
    pid: 999003,
    logFile,
    startedAt: '2026-12-01T10:00:00.000Z',
  });

  roostrd.reconcileDeadWorkers({
    workers: [makeWorker()],
    table: new Map(),
    processAlive: () => false,
    groupAlive: () => false,
    updateStatus: () => {},
    dispatchWakeup: () => {},
    now,
    ledgerFile,
  });
  roostrd.reconcileDeadWorkers({
    workers: [makeWorker()],
    table: new Map(),
    processAlive: () => false,
    groupAlive: () => false,
    updateStatus: () => {},
    dispatchWakeup: () => {},
    now: now + 5000,
    ledgerFile,
  });

  const rows = readLedger(ledgerFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runId, 'run-twice-1');
  assert.equal(rows[0].outcome, 'pass');
});

test('roostrd: sweepT3Workers writes pass, fail and blocked outcomes once', async () => {
  const dir = makeDir('t3-sweep');
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const now = Date.parse('2026-12-01T10:10:00.000Z');
  const workers = [
    { id: 't3-ok', runId: 'run-t3-ok', kind: 't3', session: 'th-ok', state: 'working', startedAt: '2026-12-01T10:00:00.000Z' },
    { id: 't3-fail', runId: 'run-t3-fail', kind: 't3', session: 'th-fail', state: 'working', startedAt: '2026-12-01T10:00:00.000Z' },
    { id: 't3-stop', runId: 'run-t3-stop', kind: 't3', session: 'th-stop', state: 'working', startedAt: '2026-12-01T10:00:00.000Z' },
  ];
  const statuses = {
    'th-ok': { status: 'completed', blocked: false },
    'th-fail': { status: 'failed', blocked: false },
    'th-stop': { status: 'stopped', blocked: false },
  };

  await roostrd.sweepT3Workers({
    workers,
    updateStatus: () => {},
    emit: async () => {},
    dispatchWakeup: () => {},
    statusFn: async (id) => statuses[id],
    now,
    ledgerFile,
  });

  const rows = readLedger(ledgerFile);
  assert.equal(rows.length, 3);
  const byRun = Object.fromEntries(rows.map((r) => [r.runId, r]));
  assert.equal(byRun['run-t3-ok'].outcome, 'pass');
  assert.equal(byRun['run-t3-fail'].outcome, 'fail');
  assert.equal(byRun['run-t3-stop'].outcome, 'blocked');
});

test('roostrd: reapIdle preserves done worker state and outcome instead of marking failed', () => {
  const dir = makeDir('reap-done');
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const now = Date.parse('2026-12-01T11:00:00.000Z');

  registry.registerWorker({
    id: 'w-finished',
    state: 'done',
    pid: 42420,
    command: 'node worker.js',
    kind: 'opencode',
    updatedAt: new Date(now - 45 * 60 * 1000).toISOString(),
  }, { dir, now });

  const doneWorker = {
    id: 'w-finished',
    runId: 'run-finished-1',
    state: 'done',
    pid: 42420,
    command: 'node worker.js',
    kind: 'opencode',
    exitCode: 0,
    startedAt: new Date(now - 50 * 60 * 1000).toISOString(),
    updatedAt: new Date(now - 45 * 60 * 1000).toISOString(),
  };
  const idleWorker = {
    id: 'w-idle',
    runId: 'run-idle-1',
    state: 'idle',
    pid: 42421,
    command: 'node idle.js',
    kind: 'opencode',
    startedAt: new Date(now - 50 * 60 * 1000).toISOString(),
    updatedAt: new Date(now - 45 * 60 * 1000).toISOString(),
  };

  const table = new Map([
    [42420, { ppid: 1, rss: 100 }],
    [42421, { ppid: 1, rss: 100 }],
  ]);

  const res = roostrd.reapIdle({
    workers: [doneWorker, idleWorker],
    table,
    now,
    idleMinutes: 30,
    registryDir: dir,
    killImpl: () => {},
    ledgerFile,
  });

  assert.deepEqual(res.reaped.sort(), ['w-finished', 'w-idle']);
  const stored = registry.getWorker('w-finished', { dir });
  assert.equal(stored.state, 'done');

  const rows = readLedger(ledgerFile);
  assert.equal(rows.length, 2);
  const byRun = Object.fromEntries(rows.map((r) => [r.runId, r]));
  assert.equal(byRun['run-finished-1'].outcome, 'pass');
  assert.equal(byRun['run-idle-1'].outcome, 'blocked');
});

'use strict';
// One truthful spawn row per launch path: dispatch, `roostr run`, the daemon
// and the dashboard.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-spawn-row-'));
process.env.ROOSTR_STATE_DIR = path.join(tmpRoot, 'state');
process.env.ROOSTR_LEDGER = path.join(tmpRoot, 'default-ledger.jsonl');
process.env.ROOSTR_SUMMARY = path.join(tmpRoot, 'summary.json');
process.env.ROOSTR_CONFIG = path.join(tmpRoot, 'config.json');
process.env.ROOSTR_MODELS = path.join(tmpRoot, 'models.json');
process.env.ROOSTR_GOVERNOR = 'off';

const ledger = require('../src/ledger');
const tasks = require('../src/tasks');
const runner = require('../src/runner');
const daemon = require('../src/daemon');
const bridge = require('../dashboard/src/registry-bridge');

after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function sink() {
  const s = { text: '', write: (chunk) => { s.text += chunk; return true; } };
  return s;
}

function fakeSpawn(captured) {
  return (bin, args, options) => {
    captured.push({ bin, args, options });
    return { pid: 4242, on() {}, unref() {} };
  };
}

// A ledger path under a regular file can never be written.
function unwritable() {
  const blocker = path.join(tmpRoot, 'blocker');
  fs.writeFileSync(blocker, '');
  return path.join(blocker, 'ledger.jsonl');
}

async function dispatch(name, task, extra = {}) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'tasks.json');
  const base = { id: 'a', title: 'A', kind: 'feature', owns: ['src/a.js'], brief: 'a.md', report: 'a-report.md' };
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ ...base, ...task }] }));
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const stdout = sink();
  const stderr = sink();
  const calls = [];
  const code = await tasks.dispatch(['--file', file, '--json'], {
    stdout,
    stderr,
    cwd: dir,
    ledgerFile,
    forceApproval: true,
    stdin: { isTTY: true },
    ask: async () => 'y',
    execFile: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawnHeadless: async (opts) => { calls.push(opts); return { id: opts.id, pid: 1, state: 'working' }; },
    skillsIndex: null,
    memory: { settings: () => ({ enabled: false }) },
    env: {},
    owner: 'tester',
    ...extra,
  });
  return { code, stdout, stderr, calls, ledgerFile, file };
}

test('dispatch: opencode with effort high records the tool and effortEffective n/a', async () => {
  const stdout = sink();
  stdout.isTTY = true;
  const r = await dispatch('opencode', { tool: 'opencode', effort: 'high' }, { stdout });
  assert.equal(r.code, 0, r.stderr.text);
  const [row] = ledger.readEntries(r.ledgerFile).filter((e) => e.event === 'spawn');
  assert.equal(row.tool, 'opencode');
  assert.equal(row.effortRequested, 'high');
  assert.equal(row.effortEffective, 'n/a');
  assert.equal(row.effort, null);
  assert.equal(row.model, null);
  assert.equal(row.tier, null);
  assert.equal(row.runId, r.calls[0].runId);
});

test('dispatch: effort max still gets a run id', async () => {
  const stdout = sink();
  stdout.isTTY = true;
  const r = await dispatch('max', { tool: 'claude', effort: 'max' }, { stdout });
  assert.equal(r.code, 0, r.stderr.text);
  assert.ok(r.calls[0].runId);
  const [row] = ledger.readEntries(r.ledgerFile).filter((e) => e.event === 'spawn');
  assert.equal(row.runId, r.calls[0].runId);
  assert.equal(row.effortRequested, 'max');
  assert.equal(row.effortEffective, 'max');
});

test('dispatch: a failed ledger write is reported and the worker stays dispatched', async () => {
  const stdout = sink();
  stdout.isTTY = true;
  const r = await dispatch('lost', { tool: 'opencode' }, { stdout, ledgerFile: unwritable(), ledgerAppend: () => {} });
  assert.equal(r.code, 0, r.stderr.text);
  assert.match(r.stderr.text, /spawn row not written/);
  assert.equal(JSON.parse(fs.readFileSync(r.file, 'utf8')).tasks[0].status, 'working');
});

test('roostr run --json returns the run id used by the env, registry and ledger', async () => {
  const ledgerFile = path.join(tmpRoot, 'run.jsonl');
  const captured = [];
  const stdout = sink();
  const code = await runner.main(['--kind', 'opencode', '--task', 'secret prompt', '--effort', 'high', '--id', 'mine', '--json'], {
    stdout, stderr: sink(), spawn: fakeSpawn(captured), samplePidRssKb: async () => null, ledgerFile,
  });
  assert.equal(code, 0);
  const { runId } = JSON.parse(stdout.text);
  assert.ok(runId);
  const rows = ledger.readEntries(ledgerFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runId, runId);
  assert.equal(rows[0].tool, 'opencode');
  assert.equal(rows[0].effortRequested, 'high');
  assert.equal(rows[0].effortEffective, 'n/a');
  assert.equal(rows[0].task, 'mine');
  assert.doesNotMatch(JSON.stringify(rows[0]), /secret prompt/);
  assert.equal(captured[0].options.env.ROOSTR_RUN_ID, runId);
  const registry = runner.readRegistry(path.join(process.env.ROOSTR_STATE_DIR, 'registry.json'));
  assert.equal(registry.workers.find((w) => w.id === 'mine').runId, runId);
});

test('roostr run: a failed ledger write is reported and the run succeeds', async () => {
  const stderr = sink();
  const code = await runner.main(['--kind', 'opencode', '--task', 't'], {
    stdout: sink(), stderr, spawn: fakeSpawn([]), samplePidRssKb: async () => null, ledgerFile: unwritable(),
  });
  assert.equal(code, 0);
  assert.match(stderr.text, /spawn row not written/);
});

test('a new run under a reused worker id records its own exit', async () => {
  const registryFile = path.join(tmpRoot, 'reuse.json');
  fs.writeFileSync(registryFile, JSON.stringify({
    workers: [{ id: 'again', runId: 'old', mode: 'headless', state: 'done', exitCode: 1, exitOutcomeRecorded: true }],
  }));
  await runner.spawnHeadless({ kind: 'opencode', task: 't', id: 'again', runId: 'new', registryFile, logsDir: path.join(tmpRoot, 'logs') }, {
    spawn: fakeSpawn([]), samplePidRssKb: async () => null,
  });
  const [row] = runner.readRegistry(registryFile).workers;
  assert.equal(row.runId, 'new');
  assert.equal(row.exitCode, undefined);
  assert.equal(row.exitOutcomeRecorded, undefined);
});

const crew = { tiers: { fast: { model: 'some-model', effort: 'xhigh', tool: 'opencode' } } };
const plan = { approved: true, tasks: [{ id: 'd1', title: 'do it', tier: 'fast' }] };

test('daemon: the run id is passed to spawnHeadless and matches the row', async () => {
  const ledgerFile = path.join(tmpRoot, 'daemon.jsonl');
  const calls = [];
  const res = await daemon.executePlan(plan, crew, {
    ledgerFile,
    spawn: true,
    spawnHeadless: async (opts) => { calls.push(opts); return { id: 'd1', pid: 1 }; },
  });
  const [row] = ledger.readEntries(ledgerFile);
  assert.ok(calls[0].runId);
  assert.equal(row.runId, calls[0].runId);
  assert.equal(res.dispatches[0].ledgerEntry.runId, calls[0].runId);
  assert.equal(row.tool, 'opencode');
  assert.equal(row.effortRequested, 'xhigh');
  assert.equal(row.effortEffective, 'n/a');
});

test('daemon: a refused launch writes no spawn row', async () => {
  const ledgerFile = path.join(tmpRoot, 'daemon-refused.jsonl');
  await daemon.executePlan(plan, crew, { ledgerFile, spawn: true, spawnHeadless: async () => ({ error: 'no' }) });
  assert.deepEqual(ledger.readEntries(ledgerFile), []);
});

test('daemon: a failed ledger write is reported and the dispatch stays spawned', async () => {
  const stderr = sink();
  const res = await daemon.executePlan(plan, crew, {
    ledgerFile: unwritable(), stderr, spawn: true, spawnHeadless: async () => ({ id: 'd1', pid: 1 }),
  });
  assert.equal(res.dispatches[0].spawned, true);
  assert.match(stderr.text, /spawn row not written/);
});

test('dashboard: spawnWorker passes the run id it records', async () => {
  const dir = path.join(tmpRoot, 'dash');
  fs.mkdirSync(dir, { recursive: true });
  let seen = null;
  const res = await bridge.spawnWorker(dir, { task: 'ship it', tool: 'opencode', effort: 'xhigh' }, {
    governor: { canSpawn: () => ({ allowed: true }) },
    spawnHeadless: async (opts) => { seen = opts; return { id: 'w_dash', pid: 1, state: 'working' }; },
  });
  assert.equal(res.ok, true, res.error);
  const [row] = ledger.readEntries(path.join(dir, 'orchestration.jsonl'));
  assert.ok(seen.runId);
  assert.equal(row.runId, seen.runId);
  assert.equal(res.runId, seen.runId);
  assert.equal(row.tool, 'opencode');
  assert.equal(row.model, null);
  assert.equal(row.effortRequested, 'xhigh');
  assert.equal(row.effortEffective, 'n/a');
});

test('recordSpawn: a t3 effort is the provider option', () => {
  const file = path.join(tmpRoot, 't3.jsonl');
  const { entry } = ledger.recordSpawn({ paneId: 'p', task: 't', tool: 't3', t3Options: ['reasoningEffort=high'] }, file);
  assert.equal(entry.effortEffective, 'high');
  assert.equal(entry.effort, 'high');
});

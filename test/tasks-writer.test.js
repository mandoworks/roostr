'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tasks = require('../src/tasks');
const config = require('../src/config');
const roostrd = require('../src/roostrd');

const row = (id, extra = {}) => ({
  id, title: id, kind: 'docs', brief: 'brief.md', report: 'report.md', status: 'pending', depends_on: [], verify: 'true', ...extra,
});

function fixture(t, rows) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-writer-')));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-writer-state-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.worktrees/\ntasks.json*\narchive/\n');
  fs.writeFileSync(path.join(dir, 'brief.md'), 'brief\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, plan: 'p', tasks: rows }, null, 2) + '\n');
  fs.chmodSync(file, 0o640);
  const spawned = [];
  const io = { err: '' };
  const deps = {
    cwd: dir,
    file,
    env: {},
    keeper: false,
    forceApproval: true,
    stdin: { isTTY: true },
    stdout: { isTTY: true, write: () => {} },
    stderr: { write: (s) => { io.err += s; } },
    ask: async () => 'y',
    config: { ...config.defaultConfig(), headLanguage: 'en' },
    skillsIndex: null,
    memory: { recall: async () => ({}), retain: async () => ({}), bankFor: () => null },
    spawnHeadless: async (opts) => { spawned.push(opts.id); return { id: opts.id, pid: 1 }; },
    ledgerFile: path.join(state, 'ledger.jsonl'),
    ledgerAppend: () => {},
    readLedger: () => JSON.parse(fs.readFileSync(file, 'utf8')).tasks
      .filter((x) => x.runId)
      .map((x) => ({ event: 'verify', runId: x.runId, task: x.id, result: 'pass', verifiedSha: git('rev-parse', `crew/${x.id}`) })),
    registryOptions: { dir: state },
    registryFile: path.join(state, 'registry.json'),
    drawName: () => null,
    hostSample: () => ({ availableKb: 8 * 1024 * 1024, totalKb: 16 * 1024 * 1024, swapUsedPct: 0, load1: 0.5, cpus: 8 }),
  };
  const text = () => fs.readFileSync(file, 'utf8');
  const read = () => JSON.parse(text());
  const edit = (fn) => {
    const raw = read();
    fn(raw);
    fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
  };
  const dispatch = async () => assert.equal(await tasks.dispatch(['--file', file], deps), 0, io.err);
  const exit = (id, state_ = 'done') => roostrd.syncTaskOutcomes([{ id, state: state_ }], { tasksFile: file });
  const intact = () => {
    assert.equal(text(), JSON.stringify(read(), null, 2) + '\n');
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.equal(fs.existsSync(`${file}.lock`), false);
  };
  return { file, deps, io, spawned, read, edit, dispatch, exit, intact };
}

test('an approval and an edit written while dispatch is in flight survive', async (t) => {
  const f = fixture(t, [row('t1'), row('t2')]);
  f.deps.spawnHeadless = async (opts) => {
    if (opts.id === 't1') {
      f.edit((raw) => {
        raw.approval = { approved: true, by: 'dashboard', hash: 'h' };
        raw.tasks[1].note = 'added meanwhile';
      });
    }
    return { id: opts.id, pid: 1 };
  };
  await f.dispatch();
  const raw = f.read();
  assert.equal(raw.approval.by, 'dashboard');
  assert.equal(raw.tasks[1].note, 'added meanwhile');
  assert.deepEqual(raw.tasks.map((x) => x.status), ['working', 'working']);
  f.intact();
});

test('a worker exit gives review, a failure gives blocked, and the file stays indented', async (t) => {
  const f = fixture(t, [row('t1'), row('t2')]);
  await f.dispatch();
  assert.deepEqual(f.exit('t1'), [{ id: 't1', status: 'review' }]);
  assert.deepEqual(f.exit('t1'), []);
  assert.deepEqual(f.exit('t2', 'failed'), [{ id: 't2', status: 'blocked' }]);
  assert.deepEqual(f.read().tasks.map((x) => x.status), ['review', 'blocked']);
  assert.deepEqual(tasks.validate(f.read(), { index: null }).errors, []);
  f.intact();
});

test('a dependant is not dispatched until accept, and a rejected task ignores its old exit', async (t) => {
  const f = fixture(t, [row('t1'), row('t2', { depends_on: ['t1'] })]);
  await f.dispatch();
  f.exit('t1');
  await f.dispatch();
  assert.deepEqual(f.spawned, ['t1']);

  assert.equal(await tasks.rejectTask(['t1'], f.deps), 0, f.io.err);
  assert.deepEqual(f.exit('t1'), []);
  assert.equal(f.read().tasks[0].status, 'pending');

  await f.dispatch();
  f.exit('t1');
  assert.equal(await tasks.acceptTask(['t1'], f.deps), 0, f.io.err);
  assert.equal(f.read().tasks[0].status, 'done');
  await f.dispatch();
  assert.deepEqual(f.spawned, ['t1', 't1', 't2']);
  f.intact();
});

test('accept keeps an edit made while it reads git, and refuses a re-dispatched run', async (t) => {
  const f = fixture(t, [row('t1')]);
  await f.dispatch();
  f.exit('t1');
  const real = f.deps.readLedger;
  const during = (fn) => async (cmd, args, options) => {
    f.edit(fn);
    return { code: 0, stdout: execFileSync(cmd, args, { cwd: options.cwd, encoding: 'utf8' }), stderr: '' };
  };
  const entries = real();
  f.deps.readLedger = () => entries;

  f.deps.execFile = during((raw) => { raw.tasks[0].runId = 'another-run'; });
  assert.equal(await tasks.acceptTask(['t1'], f.deps), 1);
  assert.match(f.io.err, /changed while it was being reviewed/);
  assert.equal(f.read().tasks[0].status, 'review');

  f.edit((raw) => { raw.tasks[0].runId = entries[0].runId; });
  f.deps.execFile = during((raw) => { raw.approval = { approved: true, by: 'dashboard' }; });
  assert.equal(await tasks.acceptTask(['t1'], f.deps), 0, f.io.err);
  assert.equal(f.read().approval.by, 'dashboard');
  assert.equal(f.read().tasks[0].status, 'done');
  f.intact();
});

test('archive keeps an edit made while the keeper is being queued', async (t) => {
  const f = fixture(t, [row('t1', { status: 'done' }), row('t2', { status: 'review' })]);
  const pending = tasks.archiveTasks(['--file', f.file], { ...f.deps, keeper: true, touched: [] });
  f.edit((raw) => { raw.approval = { approved: true, by: 'dashboard' }; });
  assert.equal(await pending, 0, f.io.err);
  assert.equal(f.read().approval.by, 'dashboard');
  assert.deepEqual(f.read().tasks.map((x) => x.id), ['t2']);
  f.intact();
});

test('a rejected task is not blocked again by its old failed worker', async (t) => {
  const f = fixture(t, [row('t1')]);
  await f.dispatch();
  f.exit('t1', 'failed');
  f.edit((raw) => { raw.tasks[0].status = 'pending'; });
  assert.deepEqual(f.exit('t1', 'failed'), []);
  assert.equal(f.read().tasks[0].status, 'pending');
});

test('a lock that was just created and is still empty is not stolen', (t) => {
  const f = fixture(t, [row('t1')]);
  const lock = `${f.file}.lock`;
  fs.writeFileSync(lock, '');
  t.after(() => fs.rmSync(lock, { force: true }));
  const state = require('../src/state');
  assert.throws(() => state.withFileLock(f.file, () => {}, { timeoutMs: 60 }), /timed out waiting for lock/);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  assert.equal(state.withFileLock(f.file, () => 'ran', { timeoutMs: 60 }), 'ran');
});


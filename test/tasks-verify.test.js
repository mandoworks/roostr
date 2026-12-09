'use strict';
// Accept needs a passing `tasks verify` on the run being accepted, and is a
// person's call: a worker environment is refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-tasks-verify-'));
const tasks = require('../src/tasks');
const ledger = require('../src/ledger');

test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// A real repository holding the task branch, so accept can read its tip.
function fixture(row = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'tasks.json\nledger.jsonl\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'branch', 'crew/t1');
  const tip = () => git(dir, 'rev-parse', 'crew/t1');
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    tasks: [{
      id: 't1', title: 'x', kind: 'docs', brief: 'b.md', report: 'r.md', owns: ['src/a.js'],
      status: 'working', runId: 'run-2', attempt: 2, parentRunId: 'run-1', ...row,
    }],
  }, null, 2));
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const err = { text: '' };
  const deps = {
    file,
    env: {},
    keeper: false,
    ledgerFile,
    memory: { retain: async () => ({}), repoBank: () => null },
    stdout: { write: () => {} },
    stderr: { write: (s) => { err.text += s; } },
  };
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0];
  const verify = (runId, result, extra = {}) => ledger.append({
    at: new Date().toISOString(), event: 'verify', stage: 'verify', runId, task: 't1', result, gate: 'ok', verifiedSha: tip(), ...extra,
  }, ledgerFile);
  return { dir, file, ledgerFile, deps, err, read, verify, tip };
}

test('accept without a verify fails and leaves the task unaccepted', async () => {
  const fx = fixture();
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], fx.deps), 1);
  assert.match(fx.err.text, /run run-2 has no verify/);
  assert.equal(fx.read().status, 'working');
  assert.equal(fx.read().acceptedAt, undefined);
  assert.equal(ledger.readEntries(fx.ledgerFile).filter((e) => e.event === 'outcome').length, 0);
});

test('accept refuses a pass recorded on an earlier attempt', async () => {
  const fx = fixture();
  fx.verify('run-1', 'pass');
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], fx.deps), 1);
  assert.match(fx.err.text, /no verify/);
});

test('accept refuses when the latest verify of the run failed', async () => {
  const fx = fixture();
  fx.verify('run-2', 'pass');
  fx.verify('run-2', 'fail');
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], fx.deps), 1);
  assert.match(fx.err.text, /last verify of run run-2 was fail/);
});

test('accept refuses a task that was never dispatched', async () => {
  const fx = fixture({ runId: undefined, attempt: undefined, parentRunId: undefined });
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], fx.deps), 1);
  assert.match(fx.err.text, /no run id/);
});

test('accept after a passing verify of the same run writes an L2 row for that attempt', async () => {
  const fx = fixture();
  fx.verify('run-2', 'pass');
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], fx.deps), 0, fx.err.text);
  assert.equal(fx.read().status, 'done');
  assert.ok(fx.read().acceptedAt);
  const row = ledger.readEntries(fx.ledgerFile).find((e) => e.event === 'outcome');
  assert.equal(row.runId, 'run-2');
  assert.equal(row.label, 'L2');
  assert.equal(row.attempt, 2);
  assert.equal(row.rework, 0);
});

test('accept is refused inside a worker even with a passing verify', async () => {
  const fx = fixture();
  fx.verify('run-2', 'pass');
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], { ...fx.deps, env: { ROOSTR_WORKER: '1' } }), 4);
  assert.match(fx.err.text, /refused inside a worker/);
  assert.equal(fx.read().status, 'working');
});

test('accept refuses a pass recorded for another task under this run id (L3)', async () => {
  const fx = fixture();
  fx.verify('run-2', 'pass', { task: 'other' });
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], fx.deps), 1);
  assert.match(fx.err.text, /run run-2 has no verify/);
  assert.equal(fx.read().acceptedAt, undefined);
});

test('accept refuses when the branch moved after the verify (L2)', async () => {
  const fx = fixture();
  fx.verify('run-2', 'pass');
  git(fx.dir, 'commit', '-q', '--allow-empty', '-m', 'late');
  git(fx.dir, 'branch', '-f', 'crew/t1', 'main');
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], fx.deps), 1);
  assert.match(fx.err.text, /crew\/t1 moved since the verify/);
  assert.equal(fx.read().acceptedAt, undefined);
});

test('accept refuses a pass that recorded no commit', async () => {
  const fx = fixture();
  fx.verify('run-2', 'pass', { verifiedSha: undefined });
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], fx.deps), 1);
  assert.match(fx.err.text, /recorded no commit/);
});

test('reject needs no verify and costs the rejected run one rework', async () => {
  const fx = fixture();
  assert.equal(await tasks.rejectTask(['t1', '--file', fx.file], fx.deps), 0, fx.err.text);
  const row = ledger.readEntries(fx.ledgerFile).find((e) => e.event === 'outcome');
  assert.equal(row.runId, 'run-2');
  assert.equal(row.outcome, 'fail');
  assert.equal(row.label, 'L2');
  assert.equal(row.rework, 1);
});

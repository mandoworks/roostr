'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tasks = require('../src/tasks');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-plan-gate-'));
  const file = path.join(dir, 'tasks.json');
  const raw = {
    version: 1,
    plan: 'gate test',
    tasks: [{ id: 'a', title: 'A', kind: 'feature', brief: 'b.md', report: 'r.md', status: 'pending' }],
  };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  return { dir, file };
}

function sink() {
  const out = [];
  return { write: (s) => out.push(s), text: () => out.join('') };
}

async function run(file, argv = []) {
  const out = sink();
  const err = sink();
  const code = await tasks.dispatch(['--file', file, '--dry-run', ...argv], {
    stdout: out, stderr: err, cwd: path.dirname(file), root: path.join(path.dirname(file), '.worktrees'),
  });
  return { code, out: out.text(), err: err.text() };
}

test('an unapproved plan blocks every ready task', async () => {
  const { file } = fixture();
  const r = await run(file);
  assert.equal(r.code, 3);
  assert.match(r.err, /blocked a: plan not approved/);
  assert.doesNotMatch(r.out, /would dispatch/);
});

test('approval lets the wave print, and an edit drops the gate again', async () => {
  const { file } = fixture();
  const out = sink();
  assert.equal(await tasks.approve(['--file', file, '--by', 'ana'], { stdout: out }), 0);
  assert.match(out.text(), /approved tasks.json/);
  const ok = await run(file);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /would dispatch/);

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.tasks[0].title = 'A changed';
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  const changed = await run(file);
  assert.equal(changed.code, 3);
  assert.match(changed.err, /plan changed since approval/);
});

test('--force bypasses the gate with a warning, a done plan needs no approval', async () => {
  const { file } = fixture();
  const forced = await run(file, ['--force']);
  assert.equal(forced.code, 0);
  assert.match(forced.err, /warning: plan not approved/);

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.tasks[0].status = 'done';
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  const empty = await run(file);
  assert.equal(empty.code, 0);
});

test('planHash ignores only the approval block', () => {
  const raw = { version: 1, tasks: [] };
  const one = tasks.planHash(raw);
  const two = tasks.planHash({ ...raw, approval: { approved: true, hash: 'x' } });
  assert.equal(one, two);
  assert.notEqual(one, tasks.planHash({ ...raw, version: 2 }));
});

test('terminal workers advance or block their task, once', () => {
  const { file } = fixture();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.tasks[0].status = 'working';
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  const roostrd = require('../src/roostrd');
  const changed = roostrd.syncTaskOutcomes([{ id: 'a', state: 'done' }], { tasksFile: file });
  assert.deepEqual(changed, [{ id: 'a', status: 'done' }]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].status, 'done');
  assert.deepEqual(roostrd.syncTaskOutcomes([{ id: 'a', state: 'done' }], { tasksFile: file }), []);
});

test('the wave is capped and says how many were held', async () => {
  const { file } = fixture();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.tasks.push({ id: 'b', title: 'B', kind: 'feature', brief: 'b.md', report: 'r.md', status: 'pending' });
  raw.approval = { approved: true, hash: tasks.planHash(raw) };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  const r = await run(file, ['--max', '1']);
  assert.equal(r.code, 0);
  assert.equal((r.out.match(/would dispatch/g) || []).length, 1);
  assert.match(r.err, /1 ready task\(s\) held by the concurrency cap \(1\)/);
});

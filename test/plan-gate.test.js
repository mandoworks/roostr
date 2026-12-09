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
  // The briefs the fixtures name: an approval covers their text.
  fs.writeFileSync(path.join(dir, 'b.md'), '# brief a\n');
  fs.writeFileSync(path.join(dir, 'b2.md'), '# brief b\n');
  return { dir, file };
}

function sink() {
  const out = [];
  return { write: (s) => out.push(s), text: () => out.join('') };
}

// A faked terminal: the only way tests reach the approval prompt.
function human(answer = 'y', extra = {}) {
  const out = sink();
  const err = sink();
  out.isTTY = true;
  const asked = [];
  return {
    out,
    err,
    asked,
    deps: {
      stdout: out,
      stderr: err,
      stdin: { isTTY: true },
      env: {},
      ask: async (q) => { asked.push(q); return answer; },
      ...extra,
    },
  };
}

async function approveAs(file, answer = 'y', argv = []) {
  const h = human(answer);
  const code = await tasks.approve(['--file', file, ...argv], h.deps);
  return { ...h, code };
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
  const h = await approveAs(file, 'y', ['--by', 'ana']);
  assert.equal(h.code, 0, h.err.text());
  assert.match(h.out.text(), /approved tasks.json by ana/);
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
  assert.deepEqual(changed, [{ id: 'a', status: 'review' }]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].status, 'review');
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

function edit(file, fn) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  fn(raw);
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
}

function twoWaveFixture() {
  const { dir, file } = fixture();
  edit(file, (raw) => {
    raw.tasks[0].owns = ['src/a.js'];
    raw.tasks[0].model = 'm1';
    raw.tasks[0].verify = 'npm test';
    raw.tasks.push({ id: 'b', title: 'B', kind: 'feature', brief: 'b2.md', report: 'r2.md', depends_on: ['a'], status: 'pending' });
  });
  return { dir, file };
}

test('approve, wave 1 runtime writes, then wave 2 dispatches without re-approval', async () => {
  const { file } = twoWaveFixture();
  assert.equal((await approveAs(file)).code, 0);
  const wave1 = await run(file);
  assert.equal(wave1.code, 0, wave1.err);
  assert.match(wave1.out, /would dispatch a/);
  assert.doesNotMatch(wave1.out, /would dispatch b/);

  // What dispatch and review write into the file while wave 1 runs and lands.
  edit(file, (raw) => {
    Object.assign(raw.tasks[0], {
      status: 'done', runId: 'run-1', worktree: 'wt-a', baseSha: 'abc123', reworkCount: 2, keeperId: 'k1',
    });
  });
  const wave2 = await run(file);
  assert.equal(wave2.code, 0, wave2.err);
  assert.match(wave2.out, /would dispatch b/);
});

test('key order in the file never changes the plan hash', () => {
  const a = { version: 1, plan: 'p', tasks: [{ id: 'a', title: 'A', owns: ['x'], verify: { cmd: 'npm test', cwd: '.' } }] };
  const b = { tasks: [{ verify: { cwd: '.', cmd: 'npm test' }, owns: ['x'], title: 'A', id: 'a' }], plan: 'p', version: 1 };
  assert.equal(tasks.planHash(a), tasks.planHash(b));
});

for (const [label, change] of [
  ['brief path', (t) => { t.brief = 'other.md'; }],
  ['owns', (t) => { t.owns = ['src/a.js', 'src/b.js']; }],
  ['model', (t) => { t.model = 'm2'; }],
  ['verify', (t) => { t.verify = 'npm test && ./verify.sh'; }],
]) {
  test(`changing the ${label} drops the gate`, async () => {
    const { file } = twoWaveFixture();
    assert.equal((await approveAs(file)).code, 0);
    edit(file, (raw) => change(raw.tasks[0]));
    const r = await run(file);
    assert.equal(r.code, 3);
    assert.match(r.err, /plan changed since approval/);
  });
}

// Since ru-plan-approval, no terminal means "file a dashboard request": still
// never a prompt, never an approval block.
test('approval without a terminal asks nothing, writes nothing, and only files a request', async () => {
  const { dir, file } = fixture();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-plan-gate-state-'));
  const approvals = require('../src/approvals');
  const before = fs.readFileSync(file, 'utf8');
  for (const deps of [
    { stdin: { isTTY: false }, stdout: Object.assign(sink(), { isTTY: true }) },
    { stdin: { isTTY: true }, stdout: sink() },
    { stdin: {}, stdout: sink() },
  ]) {
    const err = sink();
    let asked = false;
    const code = await tasks.approve(['--file', file, '--by', 'ana', '--json'], {
      ...deps, stderr: err, env: {}, cwd: dir, ask: async () => { asked = true; return 'y'; },
      approvalsOptions: { dir: stateDir, notifyConfig: null },
    });
    assert.equal(code, 0, err.text());
    assert.equal(asked, false);
    assert.match(deps.stdout.text(), /"requested": true/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.match((await run(file)).err, /plan not approved/);
  const filed = approvals.loadApprovals({ dir: stateDir });
  assert.equal(filed.length, 1, 'three asks for the same plan share one request');
  assert.equal(filed[0].status, 'pending');
  assert.equal(filed[0].riskClass, 'big-decision');
});

test('approval is written only on y, and says who approved', async () => {
  const { file } = fixture();
  for (const answer of ['', 'n', 'no', 'maybe']) {
    const h = await approveAs(file, answer);
    assert.notEqual(h.code, 0);
    assert.deepEqual(h.asked, ['Approve this plan? [y/N] ']);
    assert.match(h.out.text(), /^plan: gate test/);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).approval, undefined);
  }
  const h = await approveAs(file, 'y');
  assert.equal(h.code, 0);
  const approval = JSON.parse(fs.readFileSync(file, 'utf8')).approval;
  assert.equal(approval.approved, true);
  assert.equal(approval.by, os.userInfo().username);
  assert.notEqual(approval.by, 'orchestrator');
});

test('neither an environment variable nor a flag skips the prompt', async () => {
  const { dir, file } = fixture();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-plan-gate-state-'));
  const err = sink();
  await tasks.approve(['--file', file, '--yes', '--force', '-y'], {
    stdin: { isTTY: false }, stdout: sink(), stderr: err, cwd: dir,
    env: { ROOSTR_ACTOR: 'orchestrator', ROOSTR_APPROVE: '1', CI: '1' },
    approvalsOptions: { dir: stateDir, notifyConfig: null },
  });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).approval, undefined);
  assert.match((await run(file)).err, /plan not approved/);
  const filed = require('../src/approvals').loadApprovals({ dir: stateDir });
  assert.ok(filed.every((a) => a.status === 'pending'), 'a request is all it can file');
});

test('a worker cannot approve, even at a terminal', async () => {
  const { file } = fixture();
  const h = human('y', { env: { ROOSTR_WORKER: 'w1' } });
  const code = await tasks.approve(['--file', file], h.deps);
  assert.notEqual(code, 0);
  assert.deepEqual(h.asked, []);
  assert.match(h.err.text(), /a worker cannot approve/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).approval, undefined);
});

test('--help lists every subcommand, accept and reject included', () => {
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, ['-e', "require('./src/tasks').main(['--help'])"], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  for (const sub of ['dispatch', 'approve', 'verify', 'accept', 'reject', 'archive']) {
    assert.match(r.stdout, new RegExp(`roostr tasks ${sub} `), sub);
  }
});

// validate() reads these alias spellings, so the hash has to cover them too.
test('an edit through a field alias changes the plan hash', () => {
  const plan = (extra, top = {}) => ({ version: 1, plan: 'p', ...top, tasks: [{ id: 'a', title: 't', kind: 'docs', brief: 'b', report: 'r', ...extra }] });
  for (const [key, before, after] of [['owners', ['src/a.js'], ['.']], ['dependsOn', ['z'], []], ['host', 'ovh', 'mac']]) {
    assert.notStrictEqual(tasks.planHash(plan({ [key]: before })), tasks.planHash(plan({ [key]: after })), key);
  }
  assert.notStrictEqual(tasks.planHash(plan({}, { schema: 1 })), tasks.planHash(plan({}, { schema: 2 })), 'schema');
});

test('a plan edited while the prompt waits is not approved and not overwritten', async () => {
  const { dir, file } = fixture();
  for (const change of [
    () => {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.tasks[0].model = 'edited-while-waiting';
      fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    },
    () => fs.writeFileSync(path.join(dir, 'b.md'), '# brief edited while waiting\n'),
  ]) {
    const h = human('y');
    h.deps.ask = async () => { change(); return 'y'; };
    const code = await tasks.approve(['--file', file], h.deps);
    assert.equal(code, 1);
    assert.match(h.err.text(), /changed while it was waiting/);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(after.approval, undefined);
    assert.equal(after.tasks[0].model, 'edited-while-waiting');
  }
});

test('runtime fields written while the prompt waits survive the approval', async () => {
  const { file } = fixture();
  const h = human('y');
  h.deps.ask = async () => {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.tasks[0].status = 'working';
    fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    return 'y';
  };
  assert.equal(await tasks.approve(['--file', file], h.deps), 0, h.err.text());
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.approval.approved, true);
  assert.equal(after.tasks[0].status, 'working');
});

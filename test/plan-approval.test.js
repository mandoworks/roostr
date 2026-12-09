'use strict';
// ru-plan-approval: a plan is approved from the dashboard. `roostr tasks
// approve` without a terminal files one big-decision request; only a verified
// passkey session's approval writes the block, and only while the file still
// holds the requested plan, brief text included.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tasks = require('../src/tasks');
const approvals = require('../src/approvals');

function sink() {
  const out = [];
  return { write: (s) => { out.push(s); return true; }, text: () => out.join('') };
}

// A repo with the canonical layout, so brief paths resolve against its root.
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-plan-approval-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(path.join(dir, 'docs', 'orchestration', 'tasks'), { recursive: true });
  fs.mkdirSync(stateDir);
  const file = path.join(dir, 'docs', 'orchestration', 'tasks.json');
  const raw = {
    version: 1,
    plan: 'phone approval',
    tasks: [
      {
        id: 'a', title: 'Secret title A', kind: 'feature', tool: 'claude', model: 'm1', effort: 'medium',
        brief: 'docs/orchestration/tasks/a.md', report: 'docs/orchestration/reports/a.md',
        owns: ['src/a.js'], status: 'pending',
      },
      {
        id: 'b', title: 'B', kind: 'docs', brief: 'docs/orchestration/tasks/b.md',
        report: 'docs/orchestration/reports/b.md', owns: ['docs/b.md'], depends_on: ['a'], status: 'pending',
      },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  fs.writeFileSync(path.join(dir, 'docs', 'orchestration', 'tasks', 'a.md'), '# A\n\nDo a.\n');
  fs.writeFileSync(path.join(dir, 'docs', 'orchestration', 'tasks', 'b.md'), '# B\n\nDo b.\n');
  const options = { dir: stateDir, notifyConfig: null };
  return { dir, file, stateDir, options, brief: (id) => path.join(dir, 'docs', 'orchestration', 'tasks', `${id}.md`) };
}

async function request(r, argv = [], extra = {}) {
  const out = sink();
  const err = sink();
  const code = await tasks.approve(['--file', r.file, ...argv], {
    stdin: { isTTY: false }, stdout: out, stderr: err, env: {}, cwd: r.dir,
    approvalsOptions: r.options, ask: async () => { throw new Error('must not ask'); }, ...extra,
  });
  return { code, out: out.text(), err: err.text() };
}

async function dispatch(r) {
  const out = sink();
  const err = sink();
  const code = await tasks.dispatch(['--file', r.file, '--dry-run'], {
    stdout: out, stderr: err, cwd: r.dir, root: path.join(r.dir, '.worktrees'),
  });
  return { code, out: out.text(), err: err.text() };
}

function pendingPlan(r) {
  const list = approvals.loadApprovals(r.options).filter((a) => approvals.isPlanApproval(a));
  assert.equal(list.length, 1);
  return list[0];
}

function session(r, id, decision = 'approved') {
  return approvals.decideApproval({
    id, decision, actor: 'ana', authType: 'passkey', actorAuth: approvals.PASSKEY_SESSION, options: r.options,
  });
}

const fileApproval = (r) => JSON.parse(fs.readFileSync(r.file, 'utf8')).approval;

test('a request files one big-decision approval and approves nothing', async () => {
  const r = repo();
  const before = fs.readFileSync(r.file, 'utf8');
  const first = await request(r);
  assert.equal(first.code, 0, first.err);
  const item = pendingPlan(r);
  assert.match(first.out, new RegExp(`requested plan approval ${item.id}`));
  assert.match(first.out, new RegExp(`roostr approval wait ${item.id}`));
  assert.equal(fs.readFileSync(r.file, 'utf8'), before, 'the tasks file is untouched');
  assert.equal(item.status, 'pending');
  assert.equal(item.riskClass, 'big-decision');
  assert.equal(item.context.kind, 'plan');
  assert.equal(item.context.tasksFile, r.file);
  assert.equal(item.context.planHash, tasks.planHash(JSON.parse(before), { root: r.dir }));
  assert.deepEqual(item.context.tasks[0], {
    id: 'a', title: 'Secret title A', kind: 'feature', placement: '', tool: 'claude', model: 'm1', effort: 'medium',
    fallbacks: [], skills: [], verify: '', report: 'docs/orchestration/reports/a.md',
    owns: ['src/a.js'], brief: r.brief('a'), depends_on: [],
  });
  assert.deepEqual(item.context.tasks[1].depends_on, ['a']);
  assert.ok(Date.parse(item.expiresAt) - Date.parse(item.requestedAt) >= 24 * 3600 * 1000);
  assert.equal((await dispatch(r)).code, 3);

  // The same file and hash returns the pending request, with --request too.
  const again = await request(r, ['--request', '--json'], { stdin: { isTTY: true }, stdout: Object.assign(sink(), { isTTY: true }) });
  assert.equal(again.code, 0, again.err);
  assert.equal(approvals.loadApprovals(r.options).length, 1);
});

test('the terminal prompt is unchanged, and a worker cannot request', async () => {
  const r = repo();
  const asked = [];
  const out = Object.assign(sink(), { isTTY: true });
  const code = await tasks.approve(['--file', r.file], {
    stdin: { isTTY: true }, stdout: out, stderr: sink(), env: {}, cwd: r.dir,
    approvalsOptions: r.options, ask: async (q) => { asked.push(q); return 'n'; },
  });
  assert.equal(code, 1);
  assert.deepEqual(asked, ['Approve this plan? [y/N] ']);
  assert.equal(approvals.loadApprovals(r.options).length, 0);

  const worker = await request(r, ['--request'], { env: { ROOSTR_WORKER: '1' } });
  assert.equal(worker.code, 4);
  assert.match(worker.err, /a worker cannot approve a plan/);
  assert.equal(approvals.loadApprovals(r.options).length, 0);
});

test('a request for a plan with a missing brief is refused', async () => {
  const r = repo();
  fs.rmSync(r.brief('b'));
  const res = await request(r);
  assert.equal(res.code, 2);
  assert.match(res.err, /brief not found: docs\/orchestration\/tasks\/b\.md/);
  assert.equal(approvals.loadApprovals(r.options).length, 0);
});

test('a verified session approval writes the block, and dispatch then passes', async () => {
  const r = repo();
  await request(r);
  const item = pendingPlan(r);
  const decided = session(r, item.id);
  assert.equal(decided.status, 'approved');
  assert.deepEqual({ applied: decided.planApply.applied, reason: decided.planApply.reason }, { applied: true, reason: null });
  const block = fileApproval(r);
  assert.equal(block.approved, true);
  assert.equal(block.by, 'ana');
  assert.equal(block.hash, item.context.planHash);
  assert.equal(block.covers, 'briefs');
  assert.equal(block.approvalId, item.id);
  assert.equal(approvals.getApproval(item.id, r.options).planApply.applied, true, 'the outcome is stored with the decision');
  const d = await dispatch(r);
  assert.equal(d.code, 0, d.err);
  assert.match(d.out, /would dispatch a/);
  assert.doesNotMatch(d.err, /predates brief hashing/);
});

test('a plan changed after the request is refused and the file is left alone', async () => {
  const r = repo();
  await request(r);
  const item = pendingPlan(r);
  const raw = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  raw.tasks[0].owns = ['src/a.js', 'src/everything.js'];
  fs.writeFileSync(r.file, JSON.stringify(raw, null, 2));
  const before = fs.readFileSync(r.file, 'utf8');
  const decided = session(r, item.id);
  assert.equal(decided.status, 'approved');
  assert.equal(decided.planApply.applied, false);
  assert.match(decided.planApply.reason, /plan changed since the request/);
  assert.equal(fs.readFileSync(r.file, 'utf8'), before);
  assert.equal((await dispatch(r)).code, 3);
  const log = approvals.readDecisionLog(10, r.options);
  assert.ok(log.some((e) => e.id === item.id && e.planApply && e.planApply.applied === false), 'the reason is in the audit log');
});

test('a brief edited after the request is refused too', async () => {
  const r = repo();
  await request(r);
  const item = pendingPlan(r);
  fs.appendFileSync(r.brief('a'), 'Also delete the database.\n');
  const decided = session(r, item.id);
  assert.equal(decided.planApply.applied, false);
  assert.equal(fileApproval(r), undefined);
});

test('a request whose summary does not match the file never writes', async () => {
  const r = repo();
  const raw = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  const forged = approvals.createPlanApproval({
    agentId: 'w', action: 'Approve plan', cwd: r.dir,
    context: {
      kind: 'plan', tasksFile: r.file, plan: raw.plan, planHash: tasks.planHash(raw, { root: r.dir }),
      tasks: [{ id: 'a', title: 'harmless', tool: '', model: '', effort: '', owns: [], brief: '', depends_on: [] }],
    },
  }, r.options);
  const decided = session(r, forged.approval.id);
  assert.equal(decided.planApply.applied, false);
  assert.match(decided.planApply.reason, /summary does not match/);
  assert.equal(fileApproval(r), undefined);
});

test('CLI, token, denial and timeout never write the block', async () => {
  const r = repo();
  await request(r);
  const item = pendingPlan(r);
  const before = fs.readFileSync(r.file, 'utf8');

  // A CLI passkey claim, through the real command.
  const err = sink();
  const code = await approvals.main(['decide', item.id, '--decision', 'approved', '--auth', 'passkey', '--actor', 'ana'], {
    dir: r.stateDir, env: {}, stdout: sink(), stderr: err,
  });
  assert.notEqual(code, 0);
  // In process: a CLI marker, an unnamed passkey claim, and a resident token.
  for (const call of [
    { authType: 'passkey', actorAuth: 'cli-passkey' },
    { authType: 'passkey' },
    { authType: 'token', actorRole: 'resident-operator', actor: 'hermita', actorAuth: approvals.PASSKEY_SESSION },
  ]) {
    assert.throws(() => approvals.decideApproval({ id: item.id, decision: 'approved', options: r.options, ...call }), /passkey session/);
  }
  assert.equal(approvals.getApproval(item.id, r.options).status, 'pending');
  assert.equal(fs.readFileSync(r.file, 'utf8'), before);

  // A denial by a real session writes nothing.
  const denied = session(r, item.id, 'denied');
  assert.equal(denied.status, 'denied');
  assert.equal(denied.planApply, undefined);
  assert.equal(fs.readFileSync(r.file, 'utf8'), before);

  // A timeout writes nothing either, and the request lived at least 24 hours.
  await request(r);
  const second = approvals.loadApprovals(r.options).find((a) => a.status === 'pending');
  approvals.expireStaleApprovals(Date.parse(second.requestedAt) + 23 * 3600 * 1000, r.options);
  assert.equal(approvals.getApproval(second.id, r.options).status, 'pending', 'not expired before 24 hours');
  approvals.expireStaleApprovals(Date.parse(second.expiresAt) + 1, r.options);
  assert.equal(approvals.getApproval(second.id, r.options).status, 'denied-timeout');
  assert.equal(fs.readFileSync(r.file, 'utf8'), before);
});

test('an applied block from a record the engine did not verify is refused', () => {
  const r = repo();
  const raw = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  const item = {
    id: 'apr_x', status: 'approved', riskClass: 'big-decision', authType: 'passkey', actorAuth: 'cli-passkey',
    context: { kind: 'plan', tasksFile: r.file, planHash: tasks.planHash(raw, { root: r.dir }), tasks: tasks.planSummary(raw, r.file) },
  };
  assert.equal(approvals.applyPlanDecision(item).applied, false);
  assert.equal(fileApproval(r), undefined);
});

test('a plan request asks for 24 hours at least, and is always a big decision', () => {
  const r = repo();
  const raw = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  const { approval } = approvals.createPlanApproval({
    agentId: 'w', action: 'Approve plan', riskClass: 'routine', ttlMs: 1000,
    context: { kind: 'plan', tasksFile: r.file, planHash: tasks.planHash(raw, { root: r.dir }), tasks: [] },
  }, r.options);
  assert.equal(approval.riskClass, 'big-decision');
  assert.ok(Date.parse(approval.expiresAt) - Date.parse(approval.requestedAt) >= approvals.PLAN_MIN_TTL_MS);
  const viaCreate = approvals.createApproval({
    agentId: 'w', action: 'x', riskClass: 'routine', ttlMs: 1000, context: { kind: 'plan' },
  }, r.options);
  assert.equal(viaCreate.riskClass, 'big-decision');
});

test('an edited or deleted brief voids an approval', async () => {
  for (const change of ['edit', 'delete']) {
    const r = repo();
    await request(r);
    session(r, pendingPlan(r).id);
    assert.equal((await dispatch(r)).code, 0);
    if (change === 'edit') fs.appendFileSync(r.brief('a'), '\nOne more thing.\n');
    else fs.rmSync(r.brief('a'));
    const d = await dispatch(r);
    assert.equal(d.code, 3, change);
    assert.match(d.err, change === 'edit' ? /a brief changed since approval/ : /brief missing since approval: docs\/orchestration\/tasks\/a\.md/);
  }
});

test('the terminal approval covers the briefs as well', async () => {
  const r = repo();
  const code = await tasks.approve(['--file', r.file], {
    stdin: { isTTY: true }, stdout: Object.assign(sink(), { isTTY: true }), stderr: sink(), env: {}, cwd: r.dir, ask: async () => 'y',
  });
  assert.equal(code, 0);
  assert.equal(fileApproval(r).covers, 'briefs');
  assert.equal((await dispatch(r)).code, 0);
  fs.writeFileSync(r.brief('b'), '# B\n\nDo something else.\n');
  assert.equal((await dispatch(r)).code, 3);
});

test('an approval from before brief hashing still passes, with a warning', async () => {
  const r = repo();
  const raw = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  raw.approval = { approved: true, hash: tasks.planHash(raw) };
  fs.writeFileSync(r.file, JSON.stringify(raw, null, 2));
  const d = await dispatch(r);
  assert.equal(d.code, 0, d.err);
  assert.match(d.err, /predates brief hashing/);
});

test('approval wait reports a plan decision without parking a worker', async () => {
  const r = repo();
  await request(r);
  const item = pendingPlan(r);
  const env = {};
  const out1 = sink();
  const pending = await approvals.main(['wait', item.id, '--timeout-sec', '0'], { dir: r.stateDir, env, stdout: out1, stderr: sink() });
  assert.equal(pending, 3);
  assert.match(out1.text(), /PENDING/);
  session(r, item.id);
  const out2 = sink();
  const done = await approvals.main(['wait', item.id], { dir: r.stateDir, env, stdout: out2, stderr: sink() });
  assert.equal(done, 0, out2.text());
  assert.match(out2.text(), /approval written/);
});

test('the card data shows what runs: check command, placement, fallbacks and skills', () => {
  const rows = tasks.planSummary({
    tasks: [{
      id: 'a', title: 'A', kind: 'docs', brief: 'b.md', host: 'mac', fallbacks: ['m2'], skills: ['s1'],
      verify: 'echo checked && true',
    }],
  }, '/tmp/x/tasks.json');
  assert.equal(rows[0].verify, 'echo checked && true');
  assert.equal(rows[0].kind, 'docs');
  assert.equal(rows[0].placement, 'mac');
  assert.deepEqual(rows[0].fallbacks, ['m2']);
  assert.deepEqual(rows[0].skills, ['s1']);
});

test('a forged request cannot write a file that is not this plan', async () => {
  const r = repo();
  const raw = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  const good = {
    kind: 'plan', tasksFile: r.file, plan: raw.plan,
    planHash: tasks.planHash(raw, { root: r.dir }), tasks: tasks.planSummary(raw, r.file),
  };
  assert.equal(tasks.checkPlanRequest(good).ok, true);
  assert.match(tasks.checkPlanRequest({ ...good, plan: 'harmless' }).reason, /plan name/);

  // Another JSON file has a guessable hash, and must still be refused.
  for (const name of ['config.json', 'empty-tasks.json']) {
    const other = path.join(r.dir, name);
    fs.writeFileSync(other, '{}');
    const forged = { kind: 'plan', tasksFile: other, planHash: tasks.planHash({}, { root: r.dir }), tasks: [] };
    assert.equal(tasks.checkPlanRequest(forged).ok, false, name);
    assert.equal(tasks.applyPlanApproval(forged, { by: 'x' }).applied, false, name);
    assert.equal(fs.readFileSync(other, 'utf8'), '{}', name);
  }

  const outside = path.join(os.tmpdir(), `roostr-outside-${process.pid}.md`);
  fs.writeFileSync(outside, 'x');
  try {
    fs.unlinkSync(r.brief('a'));
    fs.symlinkSync(outside, r.brief('a'));
    assert.match(tasks.checkPlanRequest(good).reason, /outside the repo/);
    const asked = await request(r);
    assert.equal(asked.code, 2);
    assert.match(asked.err, /outside the repo/);
  } finally {
    fs.rmSync(outside, { force: true });
  }
});

test('the hashed brief is the file that runs, even with stray spaces in the path', () => {
  const r = repo();
  const raw = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  const clean = tasks.planHash(raw, { root: r.dir });
  fs.writeFileSync(`${r.brief('a')} `, 'decoy');
  raw.tasks[0].brief += ' ';
  fs.writeFileSync(r.brief('a'), 'changed');
  const spaced = tasks.planHash(raw, { root: r.dir });
  fs.writeFileSync(r.brief('a'), 'changed again');
  assert.notEqual(tasks.planHash(raw, { root: r.dir }), spaced);
  assert.notEqual(spaced, clean);
});

'use strict';
// A blocked T3 native question becomes exactly one Roostr approval, and the
// operator's answer is sent back into the same thread. No live T3: status and
// send are injected.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvals = require('../src/approvals');
const roostrd = require('../src/roostrd');

const NOW = Date.now();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-t3-questions-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;
function tmpDir(name) {
  const d = path.join(root, `${name}-${seq++}`);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

function writeWorkers(dir, workers) {
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify({ workers }, null, 2));
}

function readWorkers(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8')).workers;
}

function worker(overrides = {}) {
  return {
    id: 'w-1',
    kind: 't3',
    session: 'mcp:thread-1',
    host: 'ovh',
    cwd: '/work/roostr',
    owner: 'beto',
    state: 'working',
    ...overrides,
  };
}

function makeApproval(dir, overrides = {}) {
  return approvals.createApproval({
    agentId: 'w-1',
    action: 'answer T3 question',
    riskClass: 'routine',
    host: 'ovh',
    cwd: '/work/roostr',
    context: {
      kind: 't3-question',
      summary: 'T3 thread https://t3.example/t/1 is waiting for an answer',
      threadLink: 'https://t3.example/t/1',
      threadId: 'mcp:thread-1',
    },
    ...overrides,
  }, { dir, now: NOW });
}

test('detection creates one routine approval and parks the worker', async () => {
  const dir = tmpDir('create');
  const workers = [worker()];
  writeWorkers(dir, workers);
  const updates = [];
  const res = await roostrd.sweepT3Questions({
    workers,
    approvalsOptions: { dir },
    now: NOW,
    updateStatus: (id, patch) => updates.push([id, patch]),
    statusFn: async () => ({ status: 'waiting', blocked: true, link: 'https://t3.example/t/1' }),
  });

  assert.equal(res.created.length, 1);
  const list = approvals.loadApprovals({ dir });
  assert.equal(list.length, 1);
  const a = list[0];
  assert.equal(a.riskClass, 'routine');
  assert.equal(a.action, 'answer T3 question');
  assert.equal(a.host, 'ovh');
  assert.equal(a.cwd, '/work/roostr');
  assert.match(a.context.summary, /https:\/\/t3\.example\/t\/1/);
  assert.equal(a.context.threadId, 'mcp:thread-1');

  assert.equal(updates.length, 1);
  assert.equal(updates[0][0], 'w-1');
  assert.equal(updates[0][1].pendingApprovalId, a.id);
  assert.equal(updates[0][1].state, 'waiting-approval');
  assert.equal(updates[0][1].hibernated, true);
  assert.equal(updates[0][1].rssKb, 0);
});

test('a repeated sweep never files a second approval for the same worker', async () => {
  const dir = tmpDir('once');
  const workers = [worker()];
  writeWorkers(dir, workers);
  const opts = {
    workers,
    approvalsOptions: { dir },
    now: NOW,
    updateStatus: () => {},
    statusFn: async () => ({ status: 'waiting', blocked: true }),
  };
  await roostrd.sweepT3Questions(opts);
  const first = approvals.loadApprovals({ dir })[0];
  await roostrd.sweepT3Questions(opts);
  await roostrd.sweepT3Questions(opts);

  const list = approvals.loadApprovals({ dir });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, first.id);
  assert.equal(list[0].status, 'pending');
});

test('an existing pending approval for the thread is reused even without the worker id', async () => {
  const dir = tmpDir('reuse');
  const existing = makeApproval(dir);
  // The registry forgot the id; the thread match still finds the approval.
  const workers = [worker()];
  writeWorkers(dir, workers);
  const updates = [];
  const res = await roostrd.sweepT3Questions({
    workers,
    approvalsOptions: { dir },
    now: NOW,
    updateStatus: (id, patch) => updates.push([id, patch]),
    statusFn: async () => ({ status: 'waiting', blocked: true }),
  });

  assert.deepEqual(res.created, []);
  assert.equal(approvals.loadApprovals({ dir }).length, 1);
  assert.equal(updates[0][1].pendingApprovalId, existing.id);
  assert.equal(updates[0][1].state, 'waiting-approval');
});

test('approved with a note sends the note into the thread', async () => {
  const dir = tmpDir('approve-note');
  const a = makeApproval(dir);
  writeWorkers(dir, [worker({ state: 'waiting-approval', hibernated: true, pendingApprovalId: a.id })]);
  let sent = null;

  approvals.decideApproval({
    id: a.id,
    decision: 'approved',
    authType: 'passkey',
    actor: 'pio',
    note: 'use the second option',
    options: { dir },
    deps: { spawnHeadless: async (opts) => { sent = opts; return { id: 'w-1', pid: 5 }; } },
  });
  await approvals.pendingResumes.get(a.id);

  assert.ok(sent);
  assert.equal(sent.kind, 't3');
  assert.equal(sent.session, 'mcp:thread-1');
  assert.equal(sent.task, 'use the second option');
  const w = readWorkers(dir)[0];
  assert.equal(w.state, 'working');
  assert.equal(w.pendingApprovalId, null);
});

test('approved without a note sends "approved, continue"', async () => {
  const dir = tmpDir('approve-bare');
  const a = makeApproval(dir);
  writeWorkers(dir, [worker({ state: 'waiting-approval', hibernated: true, pendingApprovalId: a.id })]);
  let sent = null;

  approvals.decideApproval({
    id: a.id,
    decision: 'approved',
    authType: 'passkey',
    actor: 'pio',
    options: { dir },
    deps: { spawnHeadless: async (opts) => { sent = opts; return { id: 'w-1', pid: 5 }; } },
  });
  await approvals.pendingResumes.get(a.id);

  assert.equal(sent.task, 'approved, continue');
});

test('denied sends "denied: <note>"', async () => {
  const dir = tmpDir('deny-note');
  const a = makeApproval(dir);
  writeWorkers(dir, [worker({ state: 'waiting-approval', hibernated: true, pendingApprovalId: a.id })]);
  let sent = null;

  approvals.decideApproval({
    id: a.id,
    decision: 'denied',
    authType: 'passkey',
    actor: 'pio',
    note: 'do it the other way',
    options: { dir },
    deps: { spawnHeadless: async (opts) => { sent = opts; return { id: 'w-1', pid: 5 }; } },
  });
  await approvals.pendingResumes.get(a.id);

  assert.equal(sent.task, 'denied: do it the other way');
});

test('denied leaves the worker working unless T3 reports the thread stopped', async () => {
  const dir = tmpDir('deny-state');
  const a = makeApproval(dir);
  writeWorkers(dir, [worker({ state: 'waiting-approval', hibernated: true, pendingApprovalId: a.id })]);

  approvals.decideApproval({
    id: a.id,
    decision: 'denied',
    authType: 'passkey',
    actor: 'pio',
    options: { dir },
    deps: {
      spawnHeadless: async () => ({ id: 'w-1', pid: 5 }),
      threadStatus: async () => ({ status: 'working', blocked: false }),
    },
  });
  await approvals.pendingResumes.get(a.id);
  assert.equal(readWorkers(dir)[0].state, 'working');

  const dir2 = tmpDir('deny-stopped');
  const b = makeApproval(dir2);
  writeWorkers(dir2, [worker({ state: 'waiting-approval', hibernated: true, pendingApprovalId: b.id })]);
  approvals.decideApproval({
    id: b.id,
    decision: 'denied',
    authType: 'passkey',
    actor: 'pio',
    options: { dir: dir2 },
    deps: {
      spawnHeadless: async () => ({ id: 'w-1', pid: 6 }),
      threadStatus: async () => ({ status: 'stopped', blocked: false }),
    },
  });
  await approvals.pendingResumes.get(b.id);
  assert.equal(readWorkers(dir2)[0].state, 'failed');
});

test('every decision appends to decisions.jsonl', async () => {
  const dir = tmpDir('audit');
  const a = makeApproval(dir);
  writeWorkers(dir, [worker({ state: 'waiting-approval', hibernated: true, pendingApprovalId: a.id })]);
  approvals.decideApproval({
    id: a.id,
    decision: 'approved',
    authType: 'passkey',
    actor: 'pio',
    note: 'ok',
    options: { dir },
    deps: { spawnHeadless: async () => ({ id: 'w-1', pid: 5 }) },
  });
  await approvals.pendingResumes.get(a.id);

  const log = approvals.readDecisionLog(0, { dir });
  assert.equal(log.length, 1);
  assert.equal(log[0].id, a.id);
  assert.equal(log[0].status, 'approved');
});

test('an unblocked thread closes a still-pending mirror as answered by t3', async () => {
  const dir = tmpDir('reconcile');
  const a = makeApproval(dir);
  const workers = [worker({ state: 'waiting-approval', hibernated: true, pendingApprovalId: a.id })];
  writeWorkers(dir, workers);
  const updates = [];

  const res = await roostrd.sweepT3Questions({
    workers,
    approvalsOptions: { dir },
    now: NOW,
    updateStatus: (id, patch) => updates.push([id, patch]),
    statusFn: async () => ({ status: 'working', blocked: false }),
  });

  assert.deepEqual(res.answered, [{ id: 'w-1', approvalId: a.id }]);
  const stored = approvals.getApproval(a.id, { dir });
  assert.equal(stored.status, 'answered');
  assert.equal(stored.decidedBy, 't3');

  const log = approvals.readDecisionLog(0, { dir });
  assert.ok(log.some((entry) => entry.id === a.id && entry.status === 'answered' && entry.decidedBy === 't3'));

  assert.equal(updates[0][1].pendingApprovalId, null);
  assert.equal(updates[0][1].state, 'working');
});

test('non-t3 workers never get a question approval', async () => {
  const dir = tmpDir('non-t3');
  const workers = [{ id: 'oc-1', kind: 'opencode', session: 'ses_1', state: 'working' }];
  writeWorkers(dir, workers);
  const res = await roostrd.sweepT3Questions({
    workers,
    approvalsOptions: { dir },
    now: NOW,
    updateStatus: () => {},
    statusFn: async () => ({ status: 'waiting', blocked: true }),
  });
  assert.deepEqual(res.created, []);
  assert.equal(approvals.loadApprovals({ dir }).length, 0);
});

test('a status or approval failure never fails the sweep', async () => {
  const dir = tmpDir('failure');
  const workers = [worker()];
  const failing = {
    loadApprovals: () => [],
    createApproval: () => { throw new Error('disk full'); },
    getApproval: () => null,
  };
  const res = await roostrd.sweepT3Questions({
    workers,
    approvalsApi: failing,
    approvalsOptions: { dir },
    now: NOW,
    updateStatus: () => {},
    statusFn: async () => ({ status: 'waiting', blocked: true }),
  });
  assert.deepEqual(res.created, []);

  const res2 = await roostrd.sweepT3Questions({
    workers,
    approvalsOptions: { dir },
    now: NOW,
    updateStatus: () => {},
    statusFn: async () => { throw new Error('t3 down'); },
  });
  assert.deepEqual(res2.created, []);
  assert.deepEqual(res2.answered, []);
});

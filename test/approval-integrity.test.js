'use strict';
// Approval integrity: the CLI must say which authority it claims, a decision
// must resume a parked worker exactly once, a resume must not be silent, and a
// TTL denial must reach the worker instead of leaving it parked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvals = require('../src/approvals');
const registry = require('../src/registry');
const roostrd = require('../src/roostrd');

const NOW = Date.now();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-approval-integrity-'));
let seq = 0;

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function tmpDir(name) {
  const dir = path.join(root, `${name}-${seq++}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function capture() {
  const buf = { text: '' };
  buf.write = (chunk) => { buf.text += String(chunk); return true; };
  return buf;
}

async function cliDecide(dir, args) {
  const out = capture();
  const err = capture();
  const code = await approvals.main(['decide', ...args], { dir, stdout: out, stderr: err });
  return { code, out: out.text, err: err.text };
}

function routine(dir, overrides = {}) {
  return approvals.createApproval({
    agentId: overrides.agentId || `w-${seq++}`,
    action: 'run the test suite',
    riskClass: 'routine',
    host: 'ovh',
    cwd: '/work/roostr',
    ...overrides,
  }, { dir, now: NOW });
}

// A controllable process table: `alive` holds pids, `kill` removes one.
function fakeProc(alivePids = []) {
  const alive = new Set(alivePids);
  const killed = [];
  return {
    alive,
    killed,
    processAlive: (pid) => alive.has(Number(pid)),
    kill: (pid, signal) => { killed.push([Number(pid), signal]); alive.delete(Number(pid)); },
  };
}

// ---- CLI authority ---------------------------------------------------------

test('decide without --auth is refused and changes nothing', async () => {
  const dir = tmpDir('no-auth');
  const a = routine(dir);
  const r = await cliDecide(dir, [a.id, '--decision', 'approved', '--actor', 'pio']);
  assert.equal(r.code, 2);
  assert.match(r.err, /--auth passkey\|token is required/);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');
});

test('an unknown --auth value is refused', async () => {
  const dir = tmpDir('bad-auth');
  const a = routine(dir);
  const r = await cliDecide(dir, [a.id, '--decision', 'approved', '--auth', 'session']);
  assert.equal(r.code, 2);
  assert.match(r.err, /passkey or token/);
});

test('a passkey claim requires --actor and is logged as a CLI claim', async () => {
  const dir = tmpDir('passkey');
  const a = routine(dir);
  const missing = await cliDecide(dir, [a.id, '--decision', 'approved', '--auth', 'passkey']);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /--actor/);

  const ok = await cliDecide(dir, [a.id, '--decision', 'approved', '--auth', 'passkey', '--actor', 'pio']);
  assert.equal(ok.code, 0, ok.err);
  const decided = approvals.getApproval(a.id, { dir });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedBy, 'pio');
  assert.equal(decided.authType, 'passkey');
  assert.equal(decided.actorAuth, 'cli-passkey');

  const log = approvals.readDecisionLog(1, { dir });
  assert.equal(log[0].actorAuth, 'cli-passkey');
  assert.equal(log[0].authType, 'passkey');
});

test('a token claim needs a resident role and a non-resident role is refused', async () => {
  const dir = tmpDir('token');
  const a = routine(dir);
  const noRole = await cliDecide(dir, [a.id, '--decision', 'approved', '--auth', 'token']);
  assert.equal(noRole.code, 2);
  assert.match(noRole.err, /--role resident-operator or --token-label/);

  const worker = await cliDecide(dir, [a.id, '--decision', 'approved', '--auth', 'token', '--role', 'worker']);
  assert.equal(worker.code, 2);
  assert.match(worker.err, /resident-operator/);

  const ok = await cliDecide(dir, [a.id, '--decision', 'approved', '--auth', 'token', '--role', 'resident-operator', '--actor', 'ops']);
  assert.equal(ok.code, 0, ok.err);
  const decided = approvals.getApproval(a.id, { dir });
  assert.equal(decided.authType, 'token');
  assert.equal(decided.actorAuth, 'cli-token');
  assert.equal(approvals.readDecisionLog(1, { dir })[0].actorAuth, 'cli-token');
});

test('a big-decision still cannot be decided by a token claim', async () => {
  const dir = tmpDir('big');
  const a = approvals.createApproval({
    agentId: 'big-1', action: 'publish', riskClass: 'big-decision', host: 'ovh',
  }, { dir, now: NOW });
  const r = await cliDecide(dir, [a.id, '--decision', 'approved', '--auth', 'token', '--role', 'resident-operator']);
  assert.equal(r.code, 2);
  assert.match(r.err, /passkey/);
});

// ---- one resume per decision ----------------------------------------------

test('a decision signals a still-live stored pid, waits, then spawns once', async () => {
  const dir = tmpDir('signal');
  const proc = fakeProc([111]);
  const a = routine(dir, { agentId: 'sig-1' });
  registry.registerWorker({ id: 'sig-1', kind: 'opencode', session: 'ses_sig', pid: 111, state: 'working' }, { dir });
  approvals.markWorkerWaitingApproval('sig-1', a, { dir, hibernated: true });

  const order = [];
  const warn = [];
  await approvals.resumeHibernatedWorker(a, {
    options: { dir },
    deps: {
      processAlive: proc.processAlive,
      kill: (pid, sig) => { order.push(`kill:${sig}`); proc.kill(pid, sig); },
      delay: async () => {},
      warn: (m) => warn.push(m),
      spawnHeadless: async (opts) => { order.push('spawn'); assert.equal(opts.session, 'ses_sig'); return { id: 'sig-1', pid: 222 }; },
    },
  });

  assert.deepEqual(order, ['kill:SIGTERM', 'spawn']);
  const w = registry.getWorker('sig-1', { dir });
  assert.equal(w.pid, 222);
  assert.equal(w.hibernated, false);
  assert.equal(w.state, 'working');
  assert.ok(w.resumedAt, 'resumedAt is recorded');
  assert.equal(w.pendingApprovalId, null);
  assert.deepEqual(warn, []);
});

test('a reused pid produces exactly one warning and is recorded', async () => {
  const dir = tmpDir('reused');
  const proc = fakeProc([333]);
  const a = routine(dir, { agentId: 'reuse-1' });
  registry.registerWorker({ id: 'reuse-1', kind: 'opencode', session: 'ses_reuse', pid: 333, state: 'working' }, { dir });
  approvals.markWorkerWaitingApproval('reuse-1', a, { dir, hibernated: true });

  const warn = [];
  let clock = 0;
  await approvals.resumeHibernatedWorker(a, {
    options: { dir },
    deps: {
      processAlive: proc.processAlive,
      kill: proc.kill,
      // The new process happens to report the old pid, and the old one never
      // leaves: the signal wait must time out rather than hang.
      now: () => clock,
      delay: async () => { clock += 100; },
      warn: (m) => warn.push(m),
      spawnHeadless: async () => ({ id: 'reuse-1', pid: 333 }),
    },
  });

  assert.equal(warn.length, 1);
  assert.match(warn[0], /333/);
  assert.match(registry.getWorker('reuse-1', { dir }).resumeWarning, /333/);
});

test('a failing resume is retried once, then the worker is failed with resumeError', async () => {
  const dir = tmpDir('retry');
  const a = routine(dir, { agentId: 'fail-1' });
  registry.registerWorker({ id: 'fail-1', kind: 'opencode', session: 'ses_fail' }, { dir });
  approvals.markWorkerWaitingApproval('fail-1', a, { dir, hibernated: true });

  let calls = 0;
  let waits = 0;
  const res = await approvals.resumeHibernatedWorker(a, {
    options: { dir },
    deps: {
      delay: async () => { waits += 1; },
      spawnHeadless: async () => { calls += 1; return { error: 'spawn exploded' }; },
    },
  });

  assert.equal(calls, 2, 'one spawn plus one retry');
  assert.equal(waits, 1, 'the retry waited once');
  assert.equal(res.ok, false);
  const w = registry.getWorker('fail-1', { dir });
  assert.equal(w.state, 'failed');
  assert.equal(w.hibernated, false);
  assert.equal(w.pendingApprovalId, null);
  assert.match(w.resumeError, /spawn exploded/);
});

// ---- TTL denial ------------------------------------------------------------

test('a TTL expiry sends the denial into the parked worker', async () => {
  const dir = tmpDir('ttl');
  const a = approvals.createApproval({
    agentId: 'ttl-1', action: 'deploy', riskClass: 'routine', host: 'ovh', ttlMs: 1, cwd: '/work',
  }, { dir, now: NOW });
  registry.registerWorker({ id: 'ttl-1', kind: 'opencode', session: 'ses_ttl', state: 'working' }, { dir });
  approvals.markWorkerWaitingApproval('ttl-1', a, { dir, hibernated: true });

  let sent = null;
  approvals.expireStaleApprovals(NOW + 10, { dir }, {
    spawnHeadless: async (opts) => { sent = opts; return { id: 'ttl-1', pid: 99 }; },
  });
  await approvals.pendingResumes.get(a.id);

  assert.equal(approvals.getApproval(a.id, { dir }).status, 'denied-timeout');
  assert.match(sent.task, /denied-timeout/);
  assert.match(sent.task, /Expired after TTL/);
  const w = registry.getWorker('ttl-1', { dir });
  assert.equal(w.hibernated, false);
  assert.equal(w.state, 'working');
});

test('a TTL expiry on a t3 mirror with no thread becomes failed, not parked', async () => {
  const dir = tmpDir('ttl-t3');
  const a = approvals.createApproval({
    agentId: 'ttl-t3-1',
    action: 'answer T3 question',
    riskClass: 'routine',
    host: 'ovh',
    ttlMs: 1,
    context: { kind: 't3-question', summary: 'question' },
  }, { dir, now: NOW });
  registry.registerWorker({ id: 'ttl-t3-1', kind: 't3', state: 'working' }, { dir });
  approvals.markWorkerWaitingApproval('ttl-t3-1', a, { dir, hibernated: true });

  approvals.expireStaleApprovals(NOW + 10, { dir }, {});
  const w = registry.getWorker('ttl-t3-1', { dir });
  assert.equal(w.state, 'failed');
  assert.match(w.resumeError, /no t3 thread/);
});

// ---- hibernated death ------------------------------------------------------

test('reconcileDeadWorkers fails a dead hibernated row but keeps t3 threads and live pids', () => {
  const updated = [];
  const reconciled = roostrd.reconcileDeadWorkers({
    workers: [
      { id: 'dead-asleep', state: 'waiting-approval', pid: 41, hibernated: true },
      { id: 'alive-asleep', state: 'waiting-approval', pid: 42, hibernated: true },
      { id: 't3-asleep', kind: 't3', session: 'thread-1', state: 'waiting-approval', pid: 43, hibernated: true },
      { id: 'no-pid', state: 'waiting-approval', pid: null, hibernated: true },
    ],
    table: new Map([[42, { ppid: 1, rss: 0 }]]),
    processAlive: () => false,
    updateStatus: (id, patch) => updated.push([id, patch]),
  });

  assert.deepEqual(reconciled, ['dead-asleep']);
  assert.equal(updated.length, 1);
  assert.equal(updated[0][0], 'dead-asleep');
  assert.equal(updated[0][1].state, 'failed');
  assert.equal(updated[0][1].note, 'died while hibernated');
  assert.equal(updated[0][1].hibernated, false);
});

test('a failed hibernated row with a pending approval still resumes when decided', async () => {
  const dir = tmpDir('revive');
  const a = routine(dir, { agentId: 'revive-1' });
  registry.registerWorker({ id: 'revive-1', kind: 'opencode', session: 'ses_revive', pid: 41, state: 'working' }, { dir });
  approvals.markWorkerWaitingApproval('revive-1', a, { dir, hibernated: true });
  roostrd.reconcileDeadWorkers({
    workers: registry.listWorkers({ dir }),
    table: new Map(),
    processAlive: () => false,
    updateStatus: (id, patch) => registry.updateStatus(id, patch, { dir }),
  });
  assert.equal(registry.getWorker('revive-1', { dir }).state, 'failed');

  let spawned = false;
  approvals.decideApproval({
    id: a.id,
    decision: 'approved',
    authType: 'passkey',
    actor: 'pio',
    options: { dir },
    deps: {
      processAlive: () => false,
      spawnHeadless: async () => { spawned = true; return { id: 'revive-1', pid: 71 }; },
    },
  });
  await approvals.pendingResumes.get(a.id);
  assert.equal(spawned, true);
  assert.equal(registry.getWorker('revive-1', { dir }).state, 'working');
});

// ---- duplicate mirror ------------------------------------------------------

test('createT3Approval reuses one pending mirror per thread and per worker', () => {
  const dir = tmpDir('mirror');
  const input = {
    agentId: 't3-1',
    action: 'answer T3 question',
    riskClass: 'routine',
    context: { kind: 't3-question', summary: 'q', threadId: 'thread-9' },
  };
  const first = approvals.createT3Approval(input, { dir, now: NOW });
  assert.equal(first.created, true);
  const second = approvals.createT3Approval(input, { dir, now: NOW + 1 });
  assert.equal(second.created, false);
  assert.equal(second.approval.id, first.approval.id);

  const byThread = approvals.createT3Approval(
    { ...input, agentId: 't3-other' },
    { dir, now: NOW + 2 }
  );
  assert.equal(byThread.created, false);
  assert.equal(byThread.approval.id, first.approval.id);
  assert.equal(approvals.loadApprovals({ dir }).length, 1);
});

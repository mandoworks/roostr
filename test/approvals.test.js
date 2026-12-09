'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvals = require('../src/approvals');
const registry = require('../src/registry');

// Use the real clock as the base so decisions taken without an explicit `now`
// (the CLI paths) do not consider freshly created approvals already expired.
const NOW = Date.now();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-approvals-'));
const dir = path.join(root, 'state');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function capture() {
  const buf = { text: '' };
  buf.write = (chunk) => { buf.text += String(chunk); return true; };
  return buf;
}

function createRoutine(overrides = {}, options = {}) {
  return approvals.createApproval({
    agentId: 'worker-1',
    action: 'run the test suite',
    riskClass: 'routine',
    host: 'ovh',
    command: ['npm', 'test'],
    cwd: '/work/roostr',
    ...overrides,
  }, { dir, now: NOW, ...options });
}

// Decide an approval from a real second process. The child runs the approvals
// CLI against the same state dir the waiter polls, and exits only after the
// decision is durable on disk, so awaiting it is the writer's completion
// handshake. A file-level env override would outrank the state dir, so those
// are dropped: the child and the waiter must resolve the same files.
function decideInAnotherProcess(id, decision = 'denied') {
  const script = [
    'const approvals = require(process.argv[1]);',
    `approvals.main(['decide', process.argv[2], '--decision', '${decision}', '--auth', 'passkey', '--actor', 'pio'])`,
    '  .then((code) => process.exit(code), () => process.exit(1));',
  ].join('\n');
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    // The worker markers are dropped too: this child stands in for a person,
    // and the suite may itself be running inside a marked worker.
    if (!/^(ROOSTR|CREW_BOARD)_(APPROVALS|DECISIONS|REGISTRY|TOKENS|STATE_DIR)$/.test(key)
      && key !== 'ROOSTR_WORKER' && key !== 'ROOSTR_RUN_ID') {
      env[key] = value;
    }
  }
  env.ROOSTR_STATE_DIR = dir;
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['-e', script, path.join(__dirname, '..', 'src', 'approvals.js'), id],
      { env, timeout: 20000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`child decision failed: ${err.message}\n${stderr}`));
        else resolve(stdout);
      }
    );
  });
}

test('defaults: TTL is 24h and created approvals persist 0600 with the full schema', () => {
  assert.equal(approvals.DEFAULT_TTL_MS, 86400000);
  const a = createRoutine();
  assert.match(a.id, /^apr_/);
  assert.equal(a.status, 'pending');
  assert.equal(a.riskClass, 'routine');
  assert.equal(a.host, 'ovh');
  assert.equal(a.decidedBy, null);
  assert.equal(a.grillSessionId, null);
  assert.equal(a.expiresAt, new Date(NOW + approvals.DEFAULT_TTL_MS).toISOString());
  assert.deepEqual(a.command, ['npm', 'test']);

  const file = path.join(dir, 'approvals.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.approvals.length, 1);
});

test('createApproval validates riskClass and required fields', () => {
  assert.throws(() => approvals.createApproval({ agentId: 'x', action: 'y', riskClass: 'wild' }, { dir, now: NOW }), /Invalid riskClass/);
  assert.throws(() => approvals.createApproval({ action: 'y' }, { dir, now: NOW }), /agentId and action are required/);
  assert.throws(() => approvals.createApproval({ agentId: 'x' }, { dir, now: NOW }), /agentId and action are required/);
});

test('routine OVH token approval is allowed for hermita and for a resident-operator role', () => {
  const a = createRoutine();
  const decided = approvals.decideApproval({
    id: a.id,
    decision: 'approved',
    actor: 'hermita',
    authType: 'token',
    now: NOW + 1000,
    options: { dir },
  });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedBy, 'hermita');
  assert.equal(decided.decidedAt, new Date(NOW + 1000).toISOString());

  const b = createRoutine({ agentId: 'worker-2' });
  const viaRole = approvals.decideApproval({
    id: b.id,
    decision: 'approved',
    actor: 'ops',
    actorRole: 'resident-operator',
    authType: 'token',
    now: NOW + 2000,
    options: { dir },
  });
  assert.equal(viaRole.status, 'approved');
});

test('routine token approval is rejected on mac and for a non-hermita actor on ovh', () => {
  const mac = createRoutine({ host: 'mac', agentId: 'mac-1' });
  assert.throws(
    () => approvals.decideApproval({
      id: mac.id, decision: 'approved', actor: 'hermita', authType: 'token', now: NOW + 1000, options: { dir },
    }),
    (err) => err.statusCode === 403 && /host=mac/.test(err.message)
  );
  assert.equal(approvals.getApproval(mac.id, { dir }).status, 'pending');

  const ovh = createRoutine({ agentId: 'ovh-2' });
  assert.throws(
    () => approvals.decideApproval({
      id: ovh.id, decision: 'approved', actor: 'someone', authType: 'token', now: NOW + 1000, options: { dir },
    }),
    (err) => err.statusCode === 403
  );
});

test('a worker token and a mismatched host scope are rejected', () => {
  const a = createRoutine({ agentId: 'w-role' });
  assert.throws(
    () => approvals.decideApproval({
      id: a.id, decision: 'approved', actor: 'w1', actorRole: 'worker', authType: 'token', now: NOW + 1000, options: { dir },
    }),
    (err) => err.statusCode === 403 && /resident-operator/.test(err.message)
  );
  assert.throws(
    () => approvals.decideApproval({
      id: a.id, decision: 'approved', actor: 'ops', actorRole: 'resident-operator', actorHostScope: 'mac', authType: 'token', now: NOW + 1000, options: { dir },
    }),
    (err) => err.statusCode === 403 && /host scope mac/.test(err.message)
  );
});

test('big-decision rejects token auth (403) and only a passkey session approves it', () => {
  const a = approvals.createApproval({
    agentId: 'w-big',
    action: 'publish to production',
    riskClass: 'big-decision',
    host: 'ovh',
  }, { dir, now: NOW });

  assert.throws(
    () => approvals.decideApproval({
      id: a.id, decision: 'approved', actor: 'hermita', authType: 'token', now: NOW + 1000, options: { dir },
    }),
    (err) => err.statusCode === 403 && /passkey/.test(err.message)
  );
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');

  // A passkey that names no session is an unverified claim and is refused too.
  assert.throws(
    () => approvals.decideApproval({
      id: a.id, decision: 'approved', actor: 'pio', authType: 'passkey', now: NOW + 1500, options: { dir },
    }),
    (err) => err.statusCode === 403 && /passkey-unverified/.test(err.message)
  );
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');

  const decided = approvals.decideApproval({
    id: a.id, decision: 'approved', actor: 'pio', authType: 'passkey', actorAuth: 'passkey-session', now: NOW + 2000, options: { dir },
  });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedBy, 'pio');
  assert.equal(decided.actorAuth, 'passkey-session');
});

test('a passkey session approves a routine approval on mac', () => {
  const a = createRoutine({ host: 'mac', agentId: 'mac-passkey' });
  const decided = approvals.decideApproval({
    id: a.id, decision: 'approved', authType: 'passkey', actorAuth: 'passkey-session', now: NOW + 1000, options: { dir },
  });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedBy, 'operator-passkey');
});

test('deciding an unknown or already-decided approval throws 404 / 409', () => {
  assert.throws(
    () => approvals.decideApproval({ id: 'apr_missing', decision: 'approved', authType: 'passkey', options: { dir } }),
    (err) => err.statusCode === 404
  );
  const a = createRoutine({ agentId: 'twice' });
  approvals.decideApproval({ id: a.id, decision: 'denied', authType: 'passkey', options: { dir } });
  assert.throws(
    () => approvals.decideApproval({ id: a.id, decision: 'approved', authType: 'passkey', options: { dir } }),
    (err) => err.statusCode === 409
  );
});

test('24h TTL expires pending approvals to denied-timeout and appends to decisions.jsonl', () => {
  const a = createRoutine({ agentId: 'ttl', ttlMs: 1000 });
  assert.equal(approvals.expireStaleApprovals(NOW + 999, { dir }).find((x) => x.id === a.id).status, 'pending');

  const list = approvals.expireStaleApprovals(NOW + 1000, { dir });
  const expired = list.find((x) => x.id === a.id);
  assert.equal(expired.status, 'denied-timeout');
  assert.equal(expired.decidedBy, 'system:ttl');

  const decisionsFile = path.join(dir, 'decisions.jsonl');
  assert.equal(fs.statSync(decisionsFile).mode & 0o777, 0o600);
  const log = approvals.readDecisionLog(10, { dir });
  assert.ok(log.some((entry) => entry.id === a.id && entry.event === 'decision' && entry.status === 'denied-timeout'));
});

test('waitForApproval resolves on an in-process decision and on timeout returns pending', async () => {
  const a = createRoutine({ agentId: 'wait-bus' });
  const pending = approvals.waitForApproval(a.id, 3000, { dir });
  setTimeout(() => {
    approvals.decideApproval({ id: a.id, decision: 'approved', authType: 'passkey', actor: 'pio', options: { dir } });
  }, 20);
  const decided = await pending;
  assert.equal(decided.status, 'approved');

  const b = createRoutine({ agentId: 'wait-timeout' });
  const res = await approvals.waitForApproval(b.id, 40, { dir });
  assert.equal(res.status, 'pending');
});

test('waitForApprovalFile observes a decision written by another process', async () => {
  const a = createRoutine({ agentId: 'wait-file' });

  // Readiness handshake: do not write the decision until the cross-process
  // wait has read the approvals file at least once. That keeps the decision
  // in flight instead of already on disk, and no sleep decides the outcome.
  // The budget only bounds a broken wait; a healthy one returns on the first
  // poll after the write, normally in a few dozen milliseconds.
  let watch;
  const firstPoll = new Promise((resolve) => { watch = resolve; });
  const pending = approvals.waitForApprovalFile(a.id, {
    timeoutMs: 15000,
    pollMs: 20,
    options: { dir },
    onPoll: watch,
  });

  const seen = await firstPoll;
  assert.ok(seen, 'the wait read the approvals file');
  assert.equal(seen.id, a.id);
  assert.equal(seen.status, 'pending');

  // The decision is written by a separate node process through the real CLI.
  const childOut = await decideInAnotherProcess(a.id);
  assert.match(childOut, /denied by pio/);

  const decided = await pending;
  assert.equal(decided.status, 'denied');
  assert.equal(decided.decidedBy, 'pio');

  const b = createRoutine({ agentId: 'wait-file-timeout' });
  const res = await approvals.waitForApprovalFile(b.id, { timeoutMs: 60, pollMs: 20, options: { dir } });
  assert.equal(res.status, 'pending');
});

test('request marks the worker waiting-approval without hibernating it', async () => {
  const out = capture();
  const err = capture();
  const code = await approvals.main(
    ['request', '--agent', 'cli-a', '--action', 'deploy', '--risk', 'routine', '--host', 'ovh', '--command', 'git push'],
    { dir, stdout: out, stderr: err }
  );
  assert.equal(code, 0);
  const id = out.text.trim();
  assert.match(id, /^apr_/);

  const worker = registry.getWorker('cli-a', { dir });
  assert.equal(worker.state, 'waiting-approval');
  assert.equal(worker.hibernated, false);
  assert.equal(worker.pendingApprovalId, id);
});

test('routine wait hibernates after the timeout and exits 0, then auto-resumes on decision', async () => {
  const a = createRoutine({ agentId: 'hib-1' });
  registry.registerWorker({ id: 'hib-1', kind: 'claude', session: 'ses_hib', host: 'ovh', cwd: '/work', owner: 'beto' }, { dir });

  const out = capture();
  const err = capture();
  const code = await approvals.main(
    ['wait', a.id, '--timeout-sec', '0.05', '--worker', 'hib-1', '--poll-ms', '10'],
    { dir, stdout: out, stderr: err }
  );
  assert.equal(code, 0);
  assert.match(out.text, /HIBERNATED_FOR_APPROVAL/);

  const hibernated = registry.getWorker('hib-1', { dir });
  assert.equal(hibernated.state, 'waiting-approval');
  assert.equal(hibernated.hibernated, true);
  assert.equal(hibernated.rssKb, 0);
  assert.equal(hibernated.pendingApprovalId, a.id);

  let spawned = null;
  approvals.decideApproval({
    id: a.id,
    decision: 'approved',
    actor: 'pio',
    authType: 'passkey',
    note: 'ship it',
    grillSpecPath: '/specs/grilled.md',
    options: { dir },
    deps: { spawnHeadless: async (opts) => { spawned = opts; return { id: 'hib-1', pid: 7777, state: 'working' }; } },
  });
  await approvals.pendingResumes.get(a.id);

  assert.ok(spawned, 'the hibernated worker was resumed');
  assert.equal(spawned.session, 'ses_hib');
  assert.equal(spawned.kind, 'claude');
  assert.match(spawned.task, /ship it/);
  assert.match(spawned.task, /\/specs\/grilled\.md/);

  const resumed = registry.getWorker('hib-1', { dir });
  assert.equal(resumed.hibernated, false);
  assert.equal(resumed.state, 'working');
  assert.equal(resumed.pid, 7777);
  assert.equal(resumed.pendingApprovalId, null);
});

test('resumeHibernatedWorker prefers a runner.resumeAfterApproval hook when injected', async () => {
  const a = createRoutine({ agentId: 'hook-1' });
  registry.registerWorker({ id: 'hook-1', kind: 'opencode', session: 'ses_hook' }, { dir });
  const calls = [];
  await approvals.resumeHibernatedWorker(a, {
    options: { dir },
    deps: { resumeAfterApproval: async (worker, approval, extra) => { calls.push({ worker, approval, extra }); return { id: 'hook-1', pid: 5 }; } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].worker.session, 'ses_hook');
  assert.match(calls[0].extra.task, /Continue your task/);
});

test('a big-decision wait hibernates immediately without polling', async () => {
  const a = approvals.createApproval({ agentId: 'big-wait', action: 'rotate credentials', riskClass: 'big-decision', host: 'ovh' }, { dir, now: NOW });
  const out = capture();
  const err = capture();
  const code = await approvals.main(['wait', a.id, '--worker', 'big-wait'], { dir, stdout: out, stderr: err });
  assert.equal(code, 0);
  assert.match(out.text, /HIBERNATED_FOR_APPROVAL/);
  assert.equal(registry.getWorker('big-wait', { dir }).hibernated, true);
});

test('decide via CLI enforces authority and exits 2 on rejection', async () => {
  const mac = createRoutine({ host: 'mac', agentId: 'cli-mac' });
  const out = capture();
  const err = capture();
  const code = await approvals.main(
    ['decide', mac.id, '--decision', 'approved', '--auth', 'token', '--actor', 'hermita'],
    { dir, stdout: out, stderr: err }
  );
  assert.equal(code, 2);
  assert.match(err.text, /passkey/);
});

test('list sorts big-decision first then oldest, and reports decisions', async () => {
  const routine = approvals.createApproval({ agentId: 'list-r', action: 'routine thing', riskClass: 'routine' }, { dir, now: NOW });
  const big = approvals.createApproval({ agentId: 'list-b', action: 'big thing', riskClass: 'big-decision' }, { dir, now: NOW + 5000 });
  approvals.decideApproval({ id: big.id, decision: 'denied', authType: 'passkey', actorAuth: 'passkey-session', actor: 'pio', options: { dir } });

  const out = capture();
  const err = capture();
  const code = await approvals.main(['list', '--json'], { dir, stdout: out, stderr: err });
  assert.equal(code, 0);
  const parsed = JSON.parse(out.text);
  const idxBig = parsed.approvals.findIndex((a) => a.id === big.id);
  const idxRoutine = parsed.approvals.findIndex((a) => a.id === routine.id);
  assert.ok(idxBig >= 0 && idxRoutine >= 0);
  assert.ok(idxBig < idxRoutine, 'big-decision sorts ahead of routine');
  // Every big-decision appears before every routine in the ordering.
  const ranks = parsed.approvals.map((a) => (a.riskClass === 'big-decision' ? 0 : 1));
  assert.deepEqual(ranks.slice().sort((x, y) => x - y), ranks);
  assert.ok(parsed.decisions.some((d) => d.id === big.id));
  assert.ok(parsed.approvals.some((a) => a.id === routine.id));

  const pendingOut = capture();
  await approvals.main(['list', '--status', 'pending', '--json'], { dir, stdout: pendingOut, stderr: capture() });
  const pending = JSON.parse(pendingOut.text);
  assert.ok(pending.approvals.every((a) => a.status === 'pending'));
});

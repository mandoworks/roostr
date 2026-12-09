'use strict';
// ru-authority: the CLI cannot decide a big decision, and a marked worker
// cannot run the human-only commands. Every spawn path marks its child with
// ROOSTR_WORKER=1 and ROOSTR_RUN_ID.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const approvals = require('../src/approvals');
const runner = require('../src/runner');
const tasks = require('../src/tasks');
const ledger = require('../src/ledger');
const daemon = require('../src/daemon');
const config = require('../src/config');

const REPO = path.join(__dirname, '..');
const BIN = path.join(REPO, 'bin', 'roostr');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-authority-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;
function tmpDir(name) {
  seq += 1;
  const d = path.join(root, `${name}-${seq}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function capture() {
  const buf = { text: '' };
  buf.write = (chunk) => { buf.text += String(chunk); return true; };
  return buf;
}

async function cli(argv, deps) {
  const out = capture();
  const err = capture();
  const code = await approvals.main(argv, { stdout: out, stderr: err, ...deps });
  return { code, out: out.text, err: err.text };
}

function create(dir, input) {
  return approvals.createApproval({ agentId: 'w-1', action: 'do the thing', ...input }, { dir });
}

// A clean environment for a child roostr process: no worker markers inherited
// from whatever runs this suite, and state isolated in `dir`.
function childEnv(dir, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(ROOSTR|CREW_BOARD)_/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ROOSTR_STATE_DIR: dir, ROOSTR_HOME: path.join(dir, 'home'), HOME: dir, ...extra };
}

function runBin(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env, cwd: env.HOME, timeout: 20000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------- authority

test('a CLI passkey claim cannot decide a big-decision: 403, exit non-zero, still pending', async () => {
  const dir = tmpDir('cli-big');
  const a = create(dir, { riskClass: 'big-decision', host: 'ovh' });
  const r = await cli(['decide', a.id, '--decision', 'approved', '--auth', 'passkey', '--actor', 'pio'], { dir, env: {} });
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /human passkey session/);
  assert.match(r.err, /cli-passkey/);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');

  // The engine says 403, whichever caller hands it the CLI claim.
  assert.throws(
    () => approvals.decideApproval({
      id: a.id, decision: 'approved', actor: 'pio', authType: 'passkey', actorAuth: 'cli-passkey', options: { dir },
    }),
    (err) => err.statusCode === 403
  );
  // A denial is a decision too, and needs the same authority.
  assert.throws(
    () => approvals.decideApproval({
      id: a.id, decision: 'denied', actor: 'pio', authType: 'passkey', actorAuth: 'cli-passkey', options: { dir },
    }),
    (err) => err.statusCode === 403
  );
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');
});

test('a CLI passkey claim cannot decide a routine approval that needs a session (mac host)', async () => {
  const dir = tmpDir('cli-mac');
  const a = create(dir, { riskClass: 'routine', host: 'mac' });
  const r = await cli(['decide', a.id, '--decision', 'approved', '--auth', 'passkey', '--actor', 'pio'], { dir, env: {} });
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /host=mac require a human passkey session/);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');
});

test('no CLI flag can set the session marker', async () => {
  const dir = tmpDir('cli-inject');
  const a = create(dir, { riskClass: 'big-decision', host: 'ovh' });
  for (const extra of [
    ['--actor-auth', 'passkey-session'],
    ['--actorAuth', 'passkey-session'],
    ['--auth', 'passkey-session'],
    ['--role', 'operator'],
  ]) {
    const r = await cli(['decide', a.id, '--decision', 'approved', '--auth', 'passkey', '--actor', 'pio', ...extra], { dir, env: {} });
    assert.notEqual(r.code, 0, `${extra.join(' ')} must not decide`);
    assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending', extra.join(' '));
  }
  // An injected decide function sees exactly what the CLI claims.
  const seen = [];
  await cli(['decide', a.id, '--decision', 'approved', '--auth', 'passkey', '--actor', 'pio', '--actor-auth', 'passkey-session'], {
    dir,
    env: {},
    decideApproval: (args) => { seen.push(args.actorAuth); return { id: a.id, status: 'approved', decidedBy: 'pio' }; },
  });
  assert.ok(seen.every((v) => v === 'cli-passkey'), `CLI passed ${JSON.stringify(seen)}`);
});

test('the routine OVH CLI passkey path and the TUI still work where no session is required', async () => {
  const dir = tmpDir('cli-routine');
  const a = create(dir, { riskClass: 'routine', host: 'ovh' });
  const r = await cli(['decide', a.id, '--decision', 'approved', '--auth', 'passkey', '--actor', 'pio'], { dir, env: {} });
  assert.equal(r.code, 0, r.err);
  const decided = approvals.getApproval(a.id, { dir });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.actorAuth, 'cli-passkey');
});

test('a passkey call that names no session is recorded and treated as unverified', () => {
  const dir = tmpDir('bare');
  const big = create(dir, { riskClass: 'big-decision', host: 'ovh' });
  assert.throws(
    () => approvals.decideApproval({ id: big.id, decision: 'approved', authType: 'passkey', actor: 'pio', options: { dir } }),
    (err) => err.statusCode === 403 && /passkey-unverified/.test(err.message)
  );
  const routine = create(dir, { agentId: 'w-2', riskClass: 'routine', host: 'ovh' });
  const ok = approvals.decideApproval({ id: routine.id, decision: 'approved', authType: 'passkey', actor: 'pio', options: { dir } });
  assert.equal(ok.actorAuth, 'passkey-unverified');
  assert.equal(approvals.readDecisionLog(1, { dir })[0].actorAuth, 'passkey-unverified');
});

test('the dashboard bridge with a WebAuthn session still decides a big-decision', () => {
  const dir = tmpDir('bridge');
  const bridgeMod = require('../dashboard/src/approvals-bridge');
  const make = bridgeMod.createApprovalsBridge || bridgeMod;
  const bridge = make({ roostrStateDir: dir, fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) }), sendRelay: async () => ({ ok: true }) });

  const refused = create(dir, { agentId: 'w-b1', riskClass: 'big-decision', host: 'ovh' });
  assert.throws(
    () => bridge.decide(refused.id, { decision: 'approved', actor: 'pio', authType: 'passkey', actorAuth: 'cli-passkey' }),
    (err) => err.statusCode === 403
  );

  const a = create(dir, { agentId: 'w-b2', riskClass: 'big-decision', host: 'ovh' });
  const out = bridge.decide(a.id, {
    decision: 'approved', actor: 'pio', authType: 'passkey', actorRole: 'operator', actorAuth: 'passkey-session',
  });
  assert.equal(out.ok, true);
  assert.equal(out.approval.status, 'approved');
  assert.equal(out.approval.actorAuth, 'passkey-session');
});

test('requiresHumanSession: big-decision, off-primary routine and unknown classes', () => {
  assert.equal(approvals.requiresHumanSession({ riskClass: 'big-decision', host: 'ovh' }), true);
  assert.equal(approvals.requiresHumanSession({ riskClass: 'routine', host: 'mac' }), true);
  assert.equal(approvals.requiresHumanSession({ riskClass: 'surprise', host: 'ovh' }), true);
  assert.equal(approvals.requiresHumanSession({ riskClass: 'routine', host: 'ovh' }), false);
  assert.equal(approvals.requiresHumanSession({ riskClass: 'routine' }), false);
});

// ---------------------------------------------------------------- worker refusals

const WORKER = { ROOSTR_WORKER: '1', ROOSTR_RUN_ID: 'run-test' };

test('inside a worker: approval decide and policy add/enable refuse; request, wait and list stay allowed', async () => {
  const dir = tmpDir('worker-approval');
  const env = { ...WORKER, ROOSTR_STATE_DIR: dir };
  const a = create(dir, { riskClass: 'routine', host: 'ovh' });

  const decide = await cli(['decide', a.id, '--decision', 'approved', '--auth', 'token', '--role', 'resident-operator'], { dir, env });
  assert.equal(decide.code, 4);
  assert.match(decide.err, /refused inside a worker/);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');

  const add = await cli(['policy', 'add', 'npm test'], { dir, env });
  assert.equal(add.code, 4);
  assert.match(add.err, /approval policy add: refused inside a worker/);
  const enable = await cli(['policy', 'enable', 'rule-1'], { dir, env });
  assert.equal(enable.code, 4);

  const request = await cli(['request', '--agent', 'w-9', '--action', 'publish', '--risk', 'big-decision'], { dir, env });
  assert.equal(request.code, 0, request.err);
  const id = request.out.trim();
  assert.match(id, /^apr_/);
  const wait = await cli(['wait', id, '--json'], { dir, env });
  assert.equal(wait.code, 0, wait.err);
  assert.match(wait.out, /hibernated/);
  const list = await cli(['list'], { dir, env });
  assert.equal(list.code, 0, list.err);
  const policyList = await cli(['policy', 'list'], { dir, env });
  assert.equal(policyList.code, 0, policyList.err);
});

function planFile(dir, { approved = true } = {}) {
  const file = path.join(dir, 'tasks.json');
  const raw = {
    version: 1,
    tasks: [{ id: 't1', title: 'one', kind: 'docs', brief: 'b.md', report: 'r.md', tool: 'opencode', status: 'pending' }],
  };
  if (approved) raw.approval = { approved: true, hash: tasks.planHash(raw) };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  return file;
}

function reviewedPlan(dir) {
  const file = path.join(dir, 'tasks.json');
  const raw = {
    version: 1,
    tasks: [{ id: 't1', title: 'one', kind: 'docs', brief: 'b.md', report: 'r.md', status: 'review', runId: 'run-1' }],
  };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  return file;
}

test('inside a worker: tasks approve, accept, reject and dispatch --force refuse and change nothing', async () => {
  const dir = tmpDir('worker-tasks');
  const quiet = { write: () => true };

  const err1 = capture();
  const approveCode = await tasks.approve(['--file', planFile(dir, { approved: false })], {
    env: WORKER, stdin: { isTTY: true }, stdout: { isTTY: true, write: () => true }, stderr: err1, ask: async () => 'y',
  });
  assert.equal(approveCode, 4);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).approval, undefined);

  for (const fn of [tasks.acceptTask, tasks.rejectTask]) {
    const file = reviewedPlan(dir);
    const before = fs.readFileSync(file, 'utf8');
    const err = capture();
    const code = await fn(['t1', '--file', file], { env: WORKER, stdout: quiet, stderr: err, ledgerFile: path.join(dir, 'ledger.jsonl') });
    assert.equal(code, 4, err.text);
    assert.match(err.text, /refused inside a worker/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }

  for (const how of [{ argv: ['--force'] }, { deps: { forceApproval: true } }]) {
    const file = planFile(dir, { approved: false });
    let spawned = 0;
    let git = 0;
    const err = capture();
    const code = await tasks.dispatch(['--file', file, ...(how.argv || [])], {
      env: WORKER,
      stdout: quiet,
      stderr: err,
      cwd: dir,
      config: config.defaultConfig(),
      skillsIndex: null,
      execFile: async () => { git += 1; return { code: 0, stdout: '', stderr: '', error: null }; },
      spawnHeadless: async () => { spawned += 1; return { id: 'x', pid: 1 }; },
      ...(how.deps || {}),
    });
    assert.equal(code, 4, err.text);
    assert.match(err.text, /tasks dispatch --force: refused inside a worker/);
    assert.equal(spawned, 0);
    assert.equal(git, 0);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].status, 'pending');
  }
});

test('inside a worker: outcome refuses and writes no ledger line', () => {
  const dir = tmpDir('worker-outcome');
  const file = path.join(dir, 'ledger.jsonl');
  const prevLedger = process.env.ROOSTR_LEDGER;
  const prevError = console.error;
  const errors = [];
  process.env.ROOSTR_LEDGER = file;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    const code = ledger.main(['outcome', '--run', 'run-1', '--result', 'pass'], { env: WORKER });
    assert.equal(code, 4);
    assert.match(errors.join('\n'), /refused inside a worker/);
    // The legacy flag-only form is the same command.
    assert.equal(ledger.main(['--run', 'run-1', '--result', 'pass'], { env: WORKER }), 4);
    assert.equal(fs.existsSync(file), false);
  } finally {
    console.error = prevError;
    if (prevLedger === undefined) delete process.env.ROOSTR_LEDGER;
    else process.env.ROOSTR_LEDGER = prevLedger;
  }
});

test('the real CLI exits non-zero for each refused command under ROOSTR_WORKER=1', async () => {
  const dir = tmpDir('bin');
  const a = create(dir, { riskClass: 'routine', host: 'ovh' });
  const file = reviewedPlan(dir);
  const env = childEnv(dir, WORKER);
  const cases = [
    ['approval', 'decide', a.id, '--decision', 'approved', '--auth', 'passkey', '--actor', 'pio'],
    ['approval', 'policy', 'add', 'npm test'],
    ['tasks', 'approve', '--file', file],
    ['tasks', 'accept', 't1', '--file', file],
    ['tasks', 'reject', 't1', '--file', file],
    ['tasks', 'dispatch', '--force', '--file', file, '--dry-run'],
    ['outcome', '--run', 'run-1', '--result', 'pass'],
  ];
  for (const args of cases) {
    const r = await runBin(args, env);
    assert.notEqual(r.code, 0, `${args.slice(0, 2).join(' ')} exited 0`);
    assert.match(r.stderr, /worker/, `${args.slice(0, 2).join(' ')}: ${r.stderr}`);
  }
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');

  // The same decide without the marker goes through (routine on the primary host).
  const clean = await runBin(cases[0], childEnv(dir));
  assert.equal(clean.code, 0, clean.stderr);
});

// ---------------------------------------------------------------- spawn paths

function fakeSpawn(captured) {
  return (bin, args, options) => {
    captured.push({ bin, args, options });
    return { pid: 4242, on() {}, unref() {} };
  };
}

function withStateDir(dir, fn) {
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = dir;
  return Promise.resolve().then(fn).finally(() => {
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
  });
}

function assertMarked(captured, runId) {
  assert.equal(captured.length, 1, 'exactly one spawn');
  const env = captured[0].options.env;
  assert.ok(env, 'spawn passes an explicit env');
  assert.equal(env.ROOSTR_WORKER, '1');
  if (runId) assert.equal(env.ROOSTR_RUN_ID, runId);
  else assert.match(env.ROOSTR_RUN_ID, /\S/);
  // The parent's environment is still inherited.
  assert.equal(env.PATH, process.env.PATH);
}

test('spawn path: roostr run marks the worker with its run id', () => withStateDir(tmpDir('run'), async () => {
  const captured = [];
  const out = capture();
  const code = await runner.main(['--kind', 'opencode', '--task', 'hello', '--json'], {
    stdout: out, stderr: capture(), spawn: fakeSpawn(captured), samplePidRssKb: async () => null,
  });
  assert.equal(code, 0);
  const id = JSON.parse(out.text).id;
  assertMarked(captured, id);
}));

test('spawn path: a worker spawned by a worker gets its own run id, not the parent one', () => withStateDir(tmpDir('nested'), async () => {
  const captured = [];
  const prev = { w: process.env.ROOSTR_WORKER, r: process.env.ROOSTR_RUN_ID };
  process.env.ROOSTR_WORKER = '1';
  process.env.ROOSTR_RUN_ID = 'parent-run';
  try {
    const r = await runner.spawnHeadless({ kind: 'opencode', task: 't', id: 'child-1', runId: 'child-run' }, {
      spawn: fakeSpawn(captured), samplePidRssKb: async () => null,
    });
    assert.equal(r.error, undefined, r.error);
    assertMarked(captured, 'child-run');
  } finally {
    if (prev.w === undefined) delete process.env.ROOSTR_WORKER; else process.env.ROOSTR_WORKER = prev.w;
    if (prev.r === undefined) delete process.env.ROOSTR_RUN_ID; else process.env.ROOSTR_RUN_ID = prev.r;
  }
}));

test('spawn path: dsh keeps its key and gains both markers', () => withStateDir(tmpDir('dsh'), async () => {
  const dir = process.env.ROOSTR_STATE_DIR;
  const secrets = path.join(dir, 'secrets');
  fs.mkdirSync(secrets, { recursive: true });
  const keyFile = path.join(secrets, 'explabs.key');
  fs.writeFileSync(keyFile, 'k-123\n', { mode: 0o600 });
  const captured = [];
  const r = await runner.spawnHeadless({
    kind: 'dsh', task: 't', id: 'dsh-1', runId: 'dsh-run', dshKeyFile: keyFile, dshDir: path.join(dir, 'dsh'),
  }, { spawn: fakeSpawn(captured), samplePidRssKb: async () => null });
  assert.equal(r.error, undefined, r.error);
  assertMarked(captured, 'dsh-run');
  assert.equal(captured[0].options.env.EXPLABS_API_KEY, 'k-123');
}));

test('spawn path: tasks dispatch passes its ledger run id into the worker env', () => withStateDir(tmpDir('dispatch'), async () => {
  const dir = process.env.ROOSTR_STATE_DIR;
  const file = planFile(dir);
  const captured = [];
  // --ignore-governor: with an explicit env the capacity gate would otherwise
  // read the real host load and could hold the task on a busy machine.
  const code = await tasks.dispatch(['--file', file, '--root', path.join(dir, 'wt'), '--ignore-governor'], {
    env: {},
    stdout: { write: () => true },
    stderr: { write: () => true },
    cwd: dir,
    ledgerFile: path.join(dir, 'ledger.jsonl'),
    config: config.defaultConfig(),
    skillsIndex: null,
    registryFile: path.join(dir, 'registry.json'),
    memory: {
      repoBank: () => 'test',
      recall: async () => ({ ok: true, enabled: false, block: '', memories: [] }),
      retain: async () => ({ ok: true }),
    },
    execFile: async () => ({ code: 0, stdout: '', stderr: '', error: null }),
    spawnHeadless: (opts) => runner.spawnHeadless(opts, { spawn: fakeSpawn(captured), samplePidRssKb: async () => null }),
  });
  assert.equal(code, 0);
  const runId = JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].runId;
  assert.match(String(runId), /\S/);
  assertMarked(captured, runId);
}));

test('spawn path: the daemon executor marks what it spawns', () => withStateDir(tmpDir('daemon'), async () => {
  const dir = process.env.ROOSTR_STATE_DIR;
  const captured = [];
  const plan = { approved: true, tasks: [{ id: 'd1', title: 'daemon task', tier: 'balanced' }] };
  const crew = { tiers: { balanced: { model: 'm', effort: 'low', tool: 'opencode' } } };
  const res = await daemon.executePlan(plan, crew, {
    spawn: true,
    recordLedger: false,
    worktreesRoot: dir,
    registryFile: path.join(dir, 'registry.json'),
    logsDir: path.join(dir, 'logs'),
    spawnDeps: { spawn: fakeSpawn(captured), samplePidRssKb: async () => null },
  });
  assert.equal(res.dispatches.length, 1);
  assertMarked(captured, null);
}));

test('spawn path: an approval resume keeps the worker run id', () => withStateDir(tmpDir('resume'), async () => {
  const dir = process.env.ROOSTR_STATE_DIR;
  const a = create(dir, { agentId: 'resume-1', riskClass: 'routine', host: 'ovh' });
  // The row as spawnHeadless writes it (runId included, no live pid to signal).
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify({
    workers: [{ id: 'resume-1', runId: 'resume-run', kind: 'opencode', session: 'ses_1', cwd: dir, state: 'working', mode: 'headless', host: 'ovh' }],
  }));
  approvals.markWorkerWaitingApproval('resume-1', a, { dir, hibernated: true });
  const worker = approvals.findWorkerForApproval(a, { dir });
  assert.equal(worker.runId, 'resume-run');
  assert.equal(worker.hibernated, true);
  const captured = [];
  const out = await approvals.resumeHibernatedWorker(a, {
    options: { dir },
    worker,
    deps: {
      resumeAfterApproval: null,
      spawnDeps: { spawn: fakeSpawn(captured), samplePidRssKb: async () => null },
      resumeRetryMs: 0,
    },
  });
  assert.ok(out, 'resume returned');
  assertMarked(captured, 'resume-run');
}));

test('spawn path: a mac ssh run marks the local process', () => withStateDir(tmpDir('remote'), async () => {
  const captured = [];
  const exec = (bin, args, options, cb) => {
    const stdout = args.includes('list') ? JSON.stringify({ threads: [{ threadId: 'th-1', title: 'mac-env' }] }) : '';
    cb(null, stdout, '');
  };
  const r = await runner.spawnHeadless({
    kind: 't3',
    task: 'do it',
    id: 'mac-env',
    runId: 'mac-run',
    t3Provider: 'claude',
    placement: 'mac',
    placementReason: 'needs macOS',
    cwd: '/tmp/local-repo/pkg',
    transport: 'ssh',
    remote: { sshHost: 'mac', cwdMap: { '/tmp/local-repo': '/mnt/mac/repo' }, connectTimeoutMs: 2000, transport: 'ssh' },
  }, { spawn: fakeSpawn(captured), execFile: exec, samplePidRssKb: async () => null });
  assert.equal(r.error, undefined, r.error);
  assert.equal(captured[0].args[4], 'ssh');
  assertMarked(captured, 'mac-run');
}));

// ---------------------------------------------------------------- gate gaps

function unapprovedPlan() {
  const dir = tmpDir('force');
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    plan: 'p',
    tasks: [{ id: 'a', title: 'A', kind: 'docs', brief: 'b.md', report: 'r.md', status: 'pending', depends_on: [] }],
  }));
  return { dir, file };
}

async function forceDispatch(extra) {
  const { dir, file } = unapprovedPlan();
  const out = capture();
  const err = capture();
  const launched = [];
  const asked = [];
  const code = await tasks.dispatch(['--file', file, '--force'], {
    cwd: dir,
    env: {},
    stdout: Object.assign(out, { isTTY: extra.tty }),
    stderr: err,
    stdin: { isTTY: extra.tty },
    ask: async (q) => { asked.push(q); return extra.answer; },
    execFile: async () => ({ code: 0, stdout: '', stderr: '', error: null }),
    spawnHeadless: async (opts) => { launched.push(opts); return { id: opts.id, pid: 1 }; },
    ledgerFile: path.join(dir, 'ledger.jsonl'),
    registryOptions: { dir },
    config: config.defaultConfig(),
    skillsIndex: null,
    drawName: () => null,
    memory: { repoBank: () => 'x', recall: async () => ({ ok: true, enabled: false, block: null }) },
  });
  return { code, err: err.text, launched, asked };
}

test('dispatch --force without a terminal launches nothing', async () => {
  const r = await forceDispatch({ tty: false, answer: 'y' });
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, /interactive terminal/);
  assert.equal(r.asked.length, 0);
  assert.equal(r.launched.length, 0);
});

test('dispatch --force launches only on a typed yes', async () => {
  const no = await forceDispatch({ tty: true, answer: '' });
  assert.equal(no.code, 1, no.err);
  assert.equal(no.launched.length, 0);
  const yes = await forceDispatch({ tty: true, answer: 'y' });
  assert.equal(yes.code, 0, yes.err);
  assert.equal(yes.asked.length, 1);
  assert.equal(yes.launched.length, 1);
});

test('a token cannot decide an unknown risk class', () => {
  const dir = tmpDir('unknown-class');
  const a = create(dir, { riskClass: 'routine', host: 'ovh' });
  const store = path.join(dir, 'approvals.json');
  fs.writeFileSync(store, fs.readFileSync(store, 'utf8').replace(/"routine"/g, '"surprise"'));
  assert.throws(() => approvals.decideApproval({
    id: a.id, decision: 'approved', authType: 'token', actor: 'ops',
    actorRole: 'resident-operator', actorAuth: 'cli-token', options: { dir },
  }), (e) => e.statusCode === 403);
});

test('trust, verify and token issue refuse inside a worker', async () => {
  const dir = tmpDir('trust');
  const env = childEnv(dir, { ROOSTR_WORKER: '1' });
  for (const args of [
    ['skills', 'verify', 'x', 'y'],
    ['skills', 'trust', dir],
    ['skills', 'sync', dir, '--trust'],
    ['skills', 'sync', '--from-repo', dir],
    ['workflows', 'verify', 'x', 'y'],
    ['workflows', 'trust', dir],
    ['registry', 'token', '--label', 'x', '--role', 'resident-operator'],
  ]) {
    const r = await runBin(args, env);
    assert.equal(r.code, 4, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /refused inside a worker/);
  }
});

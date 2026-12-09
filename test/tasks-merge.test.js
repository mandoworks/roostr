'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tasks = require('../src/tasks');
const config = require('../src/config');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tipOf(dir, id) {
  try {
    return git(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/crew/${id}`);
  } catch {
    return '';
  }
}

// A task's own verify command runs only under a current plan approval.
function approved(r) {
  const raw = r.read();
  raw.approval = { approved: true, hash: tasks.planHash(raw) };
  fs.writeFileSync(r.file, JSON.stringify(raw));
}

function row(id, extra = {}) {
  return { id, title: id, kind: 'docs', brief: 'brief.md', report: 'report.md', status: 'pending', depends_on: [], ...extra };
}

// A real repo whose tasks file is ignored, so runtime writes never dirty it.
function repo(t, rows, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-merge-')));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-merge-state-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  const all = { '.gitignore': '.worktrees/\ntasks.json\n', 'brief.md': 'brief\n', 'a.txt': 'one\n', ...files };
  for (const [name, body] of Object.entries(all)) fs.writeFileSync(path.join(dir, name), body);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, plan: 'p', tasks: rows }));
  const io = { out: '', err: '' };
  const spawned = [];
  const deps = {
    cwd: dir,
    file,
    env: {},
    keeper: false,
    forceApproval: true,
    stdin: { isTTY: true },
    stdout: { isTTY: true, write: (s) => { io.out += s; } },
    stderr: { write: (s) => { io.err += s; } },
    ask: async () => 'y',
    config: { ...config.defaultConfig(), headLanguage: 'en' },
    skillsIndex: null,
    memory: { recall: async () => ({}), retain: async () => ({}), bankFor: () => null },
    spawnHeadless: async (opts) => { spawned.push(opts); return { id: opts.id, pid: 1 }; },
    ledgerFile: path.join(state, 'ledger.jsonl'),
    ledgerAppend: () => {},
    // A passing verify of each task's own run, at its branch tip as it is now.
    readLedger: () => JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks
      .map((x) => ({ event: 'verify', runId: x.runId, task: x.id, result: 'pass', verifiedSha: tipOf(dir, x.id) })),
    registryOptions: { dir: state },
    registryFile: path.join(state, 'registry.json'),
    drawName: () => null,
    hostSample: () => ({ availableKb: 8 * 1024 * 1024, totalKb: 16 * 1024 * 1024, swapUsedPct: 0, load1: 0.5, cpus: 8 }),
  };
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { dir, file, deps, io, spawned, read, wt: (id) => path.join(dir, '.worktrees', id) };
}

function commit(dir, name, body) {
  fs.writeFileSync(path.join(dir, name), body);
  git(dir, 'add', name);
  git(dir, 'commit', '-q', '-m', `edit ${name}`);
}

async function dispatched(t, files) {
  const r = repo(t, [row('t1', { verify: 'true' })], files);
  assert.equal(await tasks.dispatch(['--file', r.file], r.deps), 0, r.io.err + r.io.out);
  return r;
}

const accept = async (r) => assert.equal(await tasks.acceptTask(['t1'], r.deps), 0, r.io.err);
const branches = (r) => git(r.dir, 'branch', '--list', 'crew/*', '--format=%(refname:short)');

test('dispatch stores a relative worktree path; relative and old absolute values both resolve', async (t) => {
  const r = await dispatched(t);
  assert.equal(r.read().tasks[0].worktree, '.worktrees/t1');
  // From inside a linked worktree the relative value still means the main checkout.
  assert.equal(tasks.resolveVerifyCwd('other', { worktree: '.worktrees/t1' }, r.wt('t1')), r.wt('t1'));
  assert.equal(tasks.resolveVerifyCwd('other', { worktree: r.wt('t1') }, r.dir), r.wt('t1'));
});

test('merge refuses an unaccepted task and a worker', async (t) => {
  const r = await dispatched(t);
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 1);
  assert.match(r.io.err, /not accepted/);
  await accept(r);
  assert.equal(await tasks.mergeTask(['t1'], { ...r.deps, env: { ROOSTR_WORKER: '1' } }), 4);
  assert.ok(fs.existsSync(r.wt('t1')));
  assert.equal(branches(r), 'crew/t1');
});

test('merge refuses a dirty worktree', async (t) => {
  const r = await dispatched(t);
  await accept(r);
  fs.writeFileSync(path.join(r.wt('t1'), 'loose.txt'), 'x\n');
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 1);
  assert.match(r.io.err, /dirty \(loose\.txt\)/);
  assert.ok(fs.existsSync(r.wt('t1')));
});

test('merge conflict leaves branch, worktree and base intact', async (t) => {
  const r = await dispatched(t);
  commit(r.wt('t1'), 'a.txt', 'task\n');
  commit(r.dir, 'a.txt', 'base\n');
  const tip = git(r.wt('t1'), 'rev-parse', 'HEAD');
  const main = git(r.dir, 'rev-parse', 'main');
  await accept(r);
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 1);
  assert.match(r.io.err, /aborted/);
  assert.equal(git(r.wt('t1'), 'rev-parse', 'HEAD'), tip);
  assert.equal(git(r.wt('t1'), 'symbolic-ref', '--short', 'HEAD'), 'crew/t1');
  assert.equal(git(r.wt('t1'), 'status', '--porcelain'), '');
  assert.equal(git(r.dir, 'rev-parse', 'main'), main);
});

test('merge puts the task branch back when the fast-forward is refused', async (t) => {
  const r = await dispatched(t);
  commit(r.wt('t1'), 'new.txt', 'task\n');
  commit(r.dir, 'other.txt', 'base\n');
  fs.writeFileSync(path.join(r.dir, 'new.txt'), 'in the way\n');
  const tip = git(r.wt('t1'), 'rev-parse', 'HEAD');
  await accept(r);
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 1);
  assert.match(r.io.err, /could not fast-forward main; nothing was merged/);
  assert.equal(git(r.wt('t1'), 'rev-parse', 'HEAD'), tip);
  assert.equal(fs.readFileSync(path.join(r.dir, 'new.txt'), 'utf8'), 'in the way\n');
});

test('merge rebases, fast-forwards and removes worktree and branch', async (t) => {
  const r = await dispatched(t, { '.roostr.toml': '[worktree]\nsymlink = ["local.env"]\n' });
  fs.writeFileSync(path.join(r.dir, 'local.env'), 'x\n');
  // The asset did not exist at dispatch, so make the link dispatch would have made.
  fs.symlinkSync(path.join(r.dir, 'local.env'), path.join(r.wt('t1'), 'local.env'));
  commit(r.wt('t1'), 'task.txt', 'task\n');
  commit(r.dir, 'base.txt', 'base\n');
  await accept(r);
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 0, r.io.err);
  assert.equal(fs.readFileSync(path.join(r.dir, 'task.txt'), 'utf8'), 'task\n');
  assert.equal(git(r.dir, 'rev-list', '--merges', '--count', 'main'), '0');
  assert.equal(fs.existsSync(r.wt('t1')), false);
  assert.equal(branches(r), '');
  assert.equal(fs.readFileSync(path.join(r.dir, 'local.env'), 'utf8'), 'x\n');
});

test('reject then dispatch reuses the worktree and keeps baseSha', async (t) => {
  const r = await dispatched(t);
  const { baseSha } = r.read().tasks[0];
  commit(r.wt('t1'), 'task.txt', 'task\n');
  commit(r.dir, 'base.txt', 'base\n');
  assert.equal(await tasks.rejectTask(['t1'], r.deps), 0);
  assert.equal(await tasks.dispatch(['--file', r.file], r.deps), 0, r.io.err + r.io.out);
  assert.equal(r.spawned.length, 2);
  assert.equal(r.read().tasks[0].baseSha, baseSha);
  assert.ok(fs.existsSync(path.join(r.wt('t1'), 'task.txt')));
});

test('re-dispatch refuses a dirty worktree and reattaches a branch that has none', async (t) => {
  const r = await dispatched(t);
  assert.equal(await tasks.rejectTask(['t1'], r.deps), 0);
  const loose = path.join(r.wt('t1'), 'loose.txt');
  fs.writeFileSync(loose, 'x\n');
  assert.equal(await tasks.dispatch(['--file', r.file], r.deps), 1);
  assert.match(r.io.out, /is dirty/);
  assert.equal(fs.readFileSync(loose, 'utf8'), 'x\n');
  assert.equal(r.spawned.length, 1);
  fs.rmSync(loose);
  git(r.dir, 'worktree', 'remove', r.wt('t1'));
  assert.equal(await tasks.dispatch(['--file', r.file], r.deps), 0, r.io.out);
  assert.equal(git(r.wt('t1'), 'symbolic-ref', '--short', 'HEAD'), 'crew/t1');
});

test('a task with no check is refused and launches nothing from the wave', async (t) => {
  const r = repo(t, [row('checked', { verify: 'true' }), row('unchecked')]);
  for (const extra of [['--dry-run'], []]) {
    r.io.err = '';
    assert.equal(await tasks.dispatch(['--file', r.file, ...extra], r.deps), 3);
    assert.match(r.io.err, /blocked unchecked: no verify command/);
  }
  assert.equal(r.spawned.length, 0);
  assert.equal(branches(r), '');
  // An unapproved dry run still names the task.
  r.io.err = '';
  assert.equal(await tasks.dispatch(['--file', r.file, '--dry-run'], { ...r.deps, forceApproval: false }), 3);
  assert.match(r.io.err, /blocked unchecked: no verify command/);
  fs.writeFileSync(path.join(r.dir, 'verify.sh'), '#!/bin/sh\n');
  assert.equal(await tasks.dispatch(['--file', r.file, '--dry-run'], r.deps), 0, r.io.err);
});

test('verify with a missing worktree fails instead of checking the current directory', async (t) => {
  const r = repo(t, [row('t1', { verify: 'true', worktree: '.worktrees/gone' })]);
  const calls = [];
  const execFile = async (...a) => { calls.push(a); return { code: 0, stdout: '' }; };
  assert.equal(await tasks.verifyTask(['t1'], { ...r.deps, execFile }), 1);
  assert.match(r.io.err, /cannot find the worktree of t1/);
  assert.deepEqual(calls, []);
});

test('validate warns on overlapping owns only without a dependency path', () => {
  const warn = (rows) => tasks.validate({ version: 1, tasks: rows }, { index: null })
    .warnings.filter((w) => /overlapping owns/.test(w));
  const pair = (a, b) => warn([row('a', { owns: a }), row('b', { owns: b })]).length;
  assert.equal(pair(['src/a.js'], ['src/a.js']), 1);
  assert.equal(pair(['src/'], ['src/a.js']), 1);
  assert.equal(pair(['src/*.js'], ['src/a*']), 1);
  assert.equal(pair(['**/a.js'], ['src']), 1);
  assert.equal(pair(['src/*.js'], ['src/*.md', 'test/a.js']), 0);
  assert.equal(warn([
    row('a', { owns: ['x'] }), row('m', { depends_on: ['a'] }), row('b', { owns: ['x'], depends_on: ['m'] }),
  ]).length, 0);
});

// Rework: the six reproduced review findings.

const roostrd = require('../src/roostrd');
const mainTip = (r) => git(r.dir, 'rev-parse', 'main');
const untouched = (r, main) => {
  assert.equal(mainTip(r), main);
  assert.ok(fs.existsSync(r.wt('t1')));
  assert.equal(branches(r), 'crew/t1');
};
const editRow = (r, patch) => {
  const raw = r.read();
  Object.assign(raw.tasks[0], patch);
  fs.writeFileSync(r.file, JSON.stringify(raw));
};
const outsideDir = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-merge-out-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('a row the daemon moved to review was never accepted and does not merge', async (t) => {
  const r = await dispatched(t);
  commit(r.wt('t1'), 'task.txt', 'task\n');
  roostrd.syncTaskOutcomes([{ id: 't1', state: 'done' }], { tasksFile: r.file });
  assert.equal(r.read().tasks[0].status, 'review');
  const main = mainTip(r);
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 1);
  assert.match(r.io.err, /not accepted/);
  untouched(r, main);
});

test('merge refuses a branch that moved after accept, naming both commits', async (t) => {
  const r = await dispatched(t);
  commit(r.wt('t1'), 'task.txt', 'task\n');
  const accepted = git(r.dir, 'rev-parse', 'crew/t1');
  await accept(r);
  assert.ok(r.read().tasks[0].acceptedAt);
  assert.equal(r.read().tasks[0].acceptedSha, accepted);
  commit(r.wt('t1'), 'late.txt', 'late\n');
  const main = mainTip(r);
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 1);
  assert.ok(r.io.err.includes(accepted), r.io.err);
  assert.ok(r.io.err.includes(git(r.dir, 'rev-parse', 'crew/t1')), r.io.err);
  untouched(r, main);
});

test('reject and dispatch both clear the acceptance', async (t) => {
  const r = await dispatched(t);
  const cleared = () => {
    assert.equal(r.read().tasks[0].acceptedAt, undefined);
    assert.equal(r.read().tasks[0].acceptedSha, undefined);
  };
  await accept(r);
  assert.ok(r.read().tasks[0].acceptedAt);
  assert.equal(await tasks.rejectTask(['t1'], r.deps), 0);
  cleared();
  await accept(r);
  editRow(r, { status: 'pending' });
  assert.equal(await tasks.dispatch(['--file', r.file], r.deps), 0, r.io.err + r.io.out);
  cleared();
});

test('an approved plan stays approved after accept', async (t) => {
  const r = repo(t, [row('t1', { verify: 'true' })]);
  assert.equal(await tasks.approve(['--file', r.file], r.deps), 0, r.io.err);
  assert.equal(await tasks.dispatch(['--file', r.file], { ...r.deps, forceApproval: false }), 0, r.io.err);
  await accept(r);
  assert.ok(r.read().tasks[0].acceptedSha);
  assert.equal(tasks.approvalStatus(r.read(), { file: r.file }).ok, true);
});

test('merge --file from another repository changes neither of them', async (t) => {
  const a = await dispatched(t);
  const b = await dispatched(t);
  commit(a.wt('t1'), 'unreviewed.txt', 'a\n');
  commit(b.wt('t1'), 'task.txt', 'b\n');
  commit(b.dir, 'base.txt', 'base\n');
  await accept(b);
  const before = [mainTip(a), mainTip(b), git(b.dir, 'rev-parse', 'crew/t1')];
  for (const worktree of ['.worktrees/t1', b.wt('t1')]) {
    editRow(b, { worktree });
    b.io.err = '';
    assert.equal(await tasks.mergeTask(['t1', '--file', b.file], { ...b.deps, cwd: a.dir }), 1);
    assert.match(b.io.err, /not the same git repository/);
    untouched(a, before[0]);
    untouched(b, before[1]);
    assert.equal(git(b.dir, 'rev-parse', 'crew/t1'), before[2]);
  }
});

test('accept, verify and dispatch take the repository from --file', async (t) => {
  const a = await dispatched(t);
  const b = await dispatched(t);
  const out = outsideDir(t);
  commit(b.wt('t1'), 'task.txt', 'b\n');
  assert.equal(await tasks.acceptTask(['t1', '--file', b.file], { ...b.deps, cwd: a.dir }), 0, b.io.err);
  assert.equal(b.read().tasks[0].acceptedSha, git(b.dir, 'rev-parse', 'crew/t1'));
  editRow(b, { owns: ['task.txt'] });
  approved(b);
  for (const cwd of [a.dir, out]) {
    b.io.out = '';
    assert.equal(await tasks.verifyTask(['t1', '--file', b.file, '--json'], { ...b.deps, cwd }), 0, b.io.out + b.io.err);
    assert.equal(JSON.parse(b.io.out).cwd, b.wt('t1'));
  }
  const c = repo(t, [row('t1')]);
  assert.equal(await tasks.dispatch(['--file', c.file, '--dry-run'], { ...c.deps, cwd: out }), 3);
  assert.match(c.io.err, /blocked t1: no verify command/);
  const d = repo(t, [row('t1', { verify: 'true' })]);
  assert.equal(await tasks.dispatch(['--file', d.file], { ...d.deps, cwd: a.dir }), 1);
  assert.match(d.io.err, /not the same git repository/);
  assert.equal(d.spawned.length, 0);
  assert.equal(branches(d), '');
});

test('re-dispatch does not take up another repository as the task worktree', async (t) => {
  const a = await dispatched(t);
  const b = repo(t, [row('t1', { verify: 'true' })]);
  assert.equal(await tasks.dispatch(['--file', b.file, '--root', path.join(a.dir, '.worktrees')], b.deps), 1);
  assert.match(b.io.out, /another repository/);
  assert.equal(b.spawned.length, 0);
});

test('merge removes a configured link with a non-ASCII name', async (t) => {
  const r = await dispatched(t, { '.roostr.toml': '[worktree]\nsymlink = ["señal.env"]\n' });
  fs.writeFileSync(path.join(r.dir, 'señal.env'), 'x\n');
  fs.symlinkSync(path.join(r.dir, 'señal.env'), path.join(r.wt('t1'), 'señal.env'));
  commit(r.wt('t1'), 'task.txt', 'task\n');
  await accept(r);
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 0, r.io.err);
  assert.equal(fs.existsSync(r.wt('t1')), false);
  assert.equal(branches(r), '');
});

// Each of these would make a step after the fast-forward fail.
async function refusedBeforeBase(t, arrange, pattern, files) {
  const r = await dispatched(t, files);
  commit(r.wt('t1'), 'task.txt', 'task\n');
  await arrange(r);
  commit(r.dir, 'base.txt', 'base\n');
  await accept(r);
  const main = mainTip(r);
  const tip = git(r.dir, 'rev-parse', 'crew/t1');
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 1);
  assert.match(r.io.err, pattern);
  untouched(r, main);
  assert.equal(git(r.dir, 'rev-parse', 'crew/t1'), tip);
}

test('merge refuses a locked worktree before moving the base branch', async (t) => {
  await refusedBeforeBase(t, (r) => git(r.dir, 'worktree', 'lock', r.wt('t1')), /is locked/);
});

const asRoot = Boolean(process.getuid && process.getuid() === 0);
test('merge refuses a directory it cannot empty before moving the base branch', { skip: asRoot }, async (t) => {
  let sub = null;
  // Registered before the repo cleanup runs, so the tree can be removed.
  t.after(() => { if (sub && fs.existsSync(sub)) fs.chmodSync(sub, 0o755); });
  await refusedBeforeBase(t, (r) => {
    sub = path.join(r.wt('t1'), 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(r.dir, 'local.env'), 'x\n');
    fs.symlinkSync(path.join(r.dir, 'local.env'), path.join(sub, 'local.env'));
    fs.chmodSync(sub, 0o555);
  }, /is not writable/, { '.roostr.toml': '[worktree]\nsymlink = ["sub/local.env"]\n' });
});

test('merge refuses a worktree holding a submodule before moving the base branch', async (t) => {
  await refusedBeforeBase(t, (r) => {
    const sub = path.join(r.wt('t1'), 'vendor');
    fs.mkdirSync(sub);
    git(sub, 'init', '-q');
    git(sub, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'x');
    git(r.wt('t1'), 'add', 'vendor');
    git(r.wt('t1'), 'commit', '-q', '-m', 'vendor');
  }, /holds a submodule/);
});

test('merge refuses a branch git would not delete before moving the base branch', async (t) => {
  await refusedBeforeBase(t, (r) => {
    git(r.dir, 'branch', 'elsewhere', 'main');
    git(r.dir, 'branch', '--set-upstream-to=elsewhere', 'crew/t1');
  }, /upstream/);
});

test('re-dispatch and merge from a subdirectory still read the symlink config', async (t) => {
  const r = repo(t, [row('t1', { verify: 'true' })], { '.roostr.toml': '[worktree]\nsymlink = ["local.env"]\n' });
  fs.writeFileSync(path.join(r.dir, 'local.env'), 'x\n');
  const sub = path.join(r.dir, 'sub');
  fs.mkdirSync(sub);
  assert.equal(await tasks.dispatch(['--file', r.file], r.deps), 0, r.io.err + r.io.out);
  assert.equal(git(r.wt('t1'), 'status', '--porcelain'), '?? local.env');
  assert.equal(await tasks.rejectTask(['t1'], r.deps), 0);
  assert.equal(await tasks.dispatch(['--file', r.file], { ...r.deps, cwd: sub }), 0, r.io.err + r.io.out);
  await accept(r);
  assert.equal(await tasks.mergeTask(['t1'], { ...r.deps, cwd: sub }), 0, r.io.err);
  assert.equal(fs.existsSync(r.wt('t1')), false);
});

test('a stored worktree naming the main checkout is not a worktree', async (t) => {
  const r = repo(t, [row('t1', { verify: 'true', worktree: '.' })]);
  for (const worktree of ['.', r.dir]) {
    assert.equal(tasks.resolveVerifyCwd('t1', { worktree }, r.dir), null);
  }
  assert.equal(await tasks.verifyTask(['t1'], r.deps), 1);
  assert.match(r.io.err, /cannot find the worktree of t1/);
});

test('flags may come before the task id', async (t) => {
  const r = await dispatched(t);
  editRow(r, { owns: ['task.txt'] });
  approved(r);
  assert.equal(await tasks.verifyTask(['--file', r.file, '--cwd', r.wt('t1'), 't1'], r.deps), 0, r.io.err);
  assert.equal(await tasks.rejectTask(['--file', r.file, '--note', 'again', 't1'], r.deps), 0, r.io.err);
  assert.equal(await tasks.acceptTask(['--rework', '1', '--cost', '2', '--file', r.file, 't1'], r.deps), 0, r.io.err);
  assert.equal(await tasks.mergeTask(['--file', r.file, '--root', path.join(r.dir, '.worktrees'), 't1'], r.deps), 0, r.io.err);
});

test('dispatch refuses to run from a task worktree', async (t) => {
  const r = repo(t, [row('t1', { verify: 'true' }), row('t2', { verify: 'true' })]);
  assert.equal(await tasks.dispatch(['--file', r.file, '--max', '1'], r.deps), 0, r.io.err);
  const code = await tasks.dispatch(['--file', r.file], { ...r.deps, cwd: r.wt('t1') });
  assert.equal(code, 1, r.io.err);
  assert.match(r.io.err, /is a task worktree/);
  assert.equal(fs.existsSync(path.join(r.wt('t1'), '.worktrees')), false);
});

test('merge refuses a worktree that holds another worktree', async (t) => {
  const r = await dispatched(t);
  commit(r.wt('t1'), 'b.txt', 'two\n');
  await accept(r);
  const nested = path.join(r.wt('t1'), '.worktrees', 'inner');
  git(r.dir, 'worktree', 'add', '-q', nested, '-b', 'inner');
  assert.equal(await tasks.mergeTask(['t1'], r.deps), 1);
  assert.match(r.io.err, /is a worktree inside/);
  assert.equal(fs.existsSync(nested), true);
});

test('verify still gates only the task after its branch is rebased', async (t) => {
  const r = repo(t, [row('t1', { verify: 'true', owns: ['b.txt'] })]);
  assert.equal(await tasks.dispatch(['--file', r.file], r.deps), 0, r.io.err);
  commit(r.wt('t1'), 'b.txt', 'two\n');
  commit(r.dir, 'a.txt', 'moved\n');
  git(r.wt('t1'), 'rebase', '-q', 'main');
  approved(r);
  assert.equal(await tasks.verifyTask(['t1'], r.deps), 0, r.io.err + r.io.out);
  commit(r.wt('t1'), 'c.txt', 'not owned\n');
  assert.equal(await tasks.verifyTask(['t1'], r.deps), 1);
});

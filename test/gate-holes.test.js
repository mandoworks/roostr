'use strict';
// The owns gate and the verify/accept ladder cannot be talked past: one test per
// hole from the gate review (P1, P2, P5, L1, L2, L3, E1). Each one passed
// unowned or unchecked work before the fix.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-gate-holes-')));
const tasks = require('../src/tasks');
const ledger = require('../src/ledger');

test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, prefix));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

function commitFile(dir, name, body) {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), body);
  git(dir, 'add', '-f', name);
  git(dir, 'commit', '-q', '-m', `edit ${name}`);
}

// A main checkout, an ignored tasks file with an approved plan, and the task's
// worktree on crew/t1. Git is real; only the verify command itself is stubbed.
function fixture(row = {}) {
  const dir = initRepo('repo-');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.worktrees/\ndocs/orchestration/tasks.json\nnode_modules/\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  const baseSha = git(dir, 'rev-parse', 'HEAD');
  const wt = path.join(dir, '.worktrees', 't1');
  git(dir, 'worktree', 'add', '-q', wt, '-b', 'crew/t1');
  const file = path.join(dir, 'docs', 'orchestration', 'tasks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = {
    version: 1,
    plan: 'p',
    tasks: [{
      id: 't1', title: 't1', kind: 'docs', brief: 'b.md', report: 'r.md', owns: ['a.txt'],
      status: 'working', runId: 'run-1', attempt: 1, worktree: '.worktrees/t1', baseSha, ...row,
    }],
  };
  raw.approval = { approved: true, hash: tasks.planHash(raw) };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  const io = { out: '', err: '' };
  const entries = [];
  const runs = [];
  const deps = {
    file,
    cwd: dir,
    env: {},
    verifyEnvSource: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: '/home/test', OPERATOR_DEPLOY_TOKEN: 'secret' },
    ledgerAppend: (e) => entries.push(e),
    memory: { retain: async () => ({}), repoBank: () => null },
    stdout: { write: (s) => { io.out += s; } },
    stderr: { write: (s) => { io.err += s; } },
    execFile: async (bin, args, opts) => {
      if (bin === 'env') {
        runs.push({ args, opts });
        return { code: 0, stdout: 'ok\n', stderr: '' };
      }
      return tasks.execFileP(bin, args, opts);
    },
  };
  const verify = (argv = [], extra = {}) => tasks.verifyTask(['t1', '--file', file, ...argv], { ...deps, ...extra });
  const editRow = (patch, { restamp = false } = {}) => {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(doc.tasks[0], patch);
    if (restamp) doc.approval.hash = tasks.planHash(doc);
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  };
  return { dir, wt, file, baseSha, io, entries, runs, deps, verify, editRow };
}

test('1. owns gate: a committed symlink outside owns is not filtered out (P5)', async () => {
  const fx = fixture();
  commitFile(fx.wt, 'a.txt', 'two\n');
  fs.symlinkSync('a.txt', path.join(fx.wt, 'link.txt'));
  git(fx.wt, 'add', 'link.txt');
  git(fx.wt, 'commit', '-q', '-m', 'link');
  assert.equal(await fx.verify(), 1);
  assert.match(fx.io.out, /unowned: link\.txt/);
  assert.equal(fx.runs.length, 0);
});

test('1. owns gate: a committed file under node_modules outside owns is not filtered out (P5)', async () => {
  const fx = fixture();
  commitFile(fx.wt, 'node_modules/evil/index.js', 'module.exports = 1;\n');
  assert.equal(await fx.verify(), 1);
  assert.match(fx.io.out, /unowned: node_modules\/evil\/index\.js/);
  assert.equal(fx.runs.length, 0);
});

test('2. gate base: a baseSha moved onto the branch tip cannot hide committed work (P2)', async () => {
  const fx = fixture();
  commitFile(fx.wt, 'unowned.txt', 'x\n');
  fx.editRow({ baseSha: git(fx.wt, 'rev-parse', 'HEAD') });
  assert.equal(await fx.verify(), 1);
  assert.match(fx.io.out, /unowned: unowned\.txt/);
  assert.equal(fx.runs.length, 0);
});

test('2. gate base: a rebased branch is still charged only with its own commits', async () => {
  const fx = fixture();
  commitFile(fx.wt, 'a.txt', 'task\n');
  commitFile(fx.dir, 'base.txt', 'base\n');
  git(fx.wt, 'rebase', '-q', 'main');
  assert.equal(await fx.verify(), 0, fx.io.out + fx.io.err);
});

test('3. verify is refused inside a worker', async () => {
  const fx = fixture();
  commitFile(fx.wt, 'a.txt', 'two\n');
  assert.equal(await fx.verify([], { env: { ROOSTR_WORKER: '1' } }), 4);
  assert.match(fx.io.err, /refused inside a worker/);
  assert.equal(fx.runs.length, 0);
  assert.equal(fx.entries.length, 0);
});

test('4. --cwd naming a checkout of another repository is refused (L1)', async () => {
  const fx = fixture();
  const fake = initRepo('fake-');
  commitFile(fake, 'a.txt', 'fake\n');
  git(fake, 'checkout', '-q', '-b', 'crew/t1');
  assert.equal(await fx.verify(['--cwd', fake]), 1);
  assert.match(fx.io.err, /not the same git repository/);
  assert.equal(fx.runs.length, 0);
  assert.equal(fx.entries.length, 0);
});

test('4. --cwd naming a checkout of the same repository on another branch is refused (L1)', async () => {
  const fx = fixture();
  const other = path.join(fx.dir, '.worktrees', 'other');
  git(fx.dir, 'worktree', 'add', '-q', other, '-b', 'crew/other');
  assert.equal(await fx.verify(['--cwd', other]), 1);
  assert.match(fx.io.err, /does not have crew\/t1 checked out/);
  assert.equal(fx.runs.length, 0);
});

test('5. a task verify command runs only under a current plan approval (P1)', async () => {
  const fx = fixture({ verify: 'true' });
  commitFile(fx.wt, 'a.txt', 'two\n');
  fx.editRow({ verify: 'echo changed after approval' });
  assert.equal(await fx.verify(), 1);
  assert.match(fx.io.err, /refused to run the verify command of t1: plan changed since approval/);
  assert.equal(fx.runs.length, 0);
  fx.editRow({}, { restamp: true });
  assert.equal(await fx.verify(), 0, fx.io.out + fx.io.err);
  assert.deepEqual(fx.runs[0].args, ['-u', 'HERDR_ENV', 'sh', '-c', 'echo changed after approval']);
});

test('6. the verify command gets the allow-listed worker environment plus ROOSTR_WORKER=1 (E1)', async () => {
  const fx = fixture();
  commitFile(fx.wt, 'a.txt', 'two\n');
  assert.equal(await fx.verify(), 0, fx.io.out + fx.io.err);
  const env = fx.runs[0].opts.env;
  assert.ok(env, 'verify must pass an explicit environment');
  assert.equal(env.ROOSTR_WORKER, '1');
  assert.equal(env.PATH, fx.deps.verifyEnvSource.PATH);
  assert.equal(env.OPERATOR_DEPLOY_TOKEN, undefined);
});

test('7. verify refuses a dirty worktree, and a pass records the verified commit (L2)', async () => {
  const fx = fixture();
  commitFile(fx.wt, 'a.txt', 'two\n');
  fs.writeFileSync(path.join(fx.wt, 'a.txt'), 'uncommitted\n');
  assert.equal(await fx.verify(), 1);
  assert.match(fx.io.out, /blocked, worktree is dirty \(a\.txt\)/);
  assert.equal(fx.runs.length, 0);
  assert.equal(fx.entries.at(-1).result, 'blocked');
  git(fx.wt, 'checkout', '--', 'a.txt');
  assert.equal(await fx.verify(), 0, fx.io.out + fx.io.err);
  const row = fx.entries.find((e) => e.event === 'verify' && e.result === 'pass');
  assert.equal(row.verifiedSha, git(fx.wt, 'rev-parse', 'HEAD'));
  assert.equal(row.task, 't1');
});

test('7. accept needs this task\'s verify at the current tip (L2, L3)', async () => {
  const fx = fixture();
  const ledgerFile = path.join(fx.dir, 'ledger.jsonl');
  const deps = { ...fx.deps, keeper: false, ledgerFile, ledgerAppend: (e) => ledger.append(e, ledgerFile) };
  commitFile(fx.wt, 'a.txt', 'two\n');
  // A pass for another task carried under this run id does not count.
  ledger.append({ event: 'verify', runId: 'run-1', task: 'other', result: 'pass', verifiedSha: git(fx.wt, 'rev-parse', 'HEAD') }, ledgerFile);
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], deps), 1);
  assert.match(fx.io.err, /run run-1 has no verify/);
  assert.equal(await tasks.verifyTask(['t1', '--file', fx.file], deps), 0, fx.io.out + fx.io.err);
  commitFile(fx.wt, 'a.txt', 'after verify\n');
  fx.io.err = '';
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], deps), 1);
  assert.match(fx.io.err, /crew\/t1 moved since the verify/);
  assert.equal(await tasks.verifyTask(['t1', '--file', fx.file], deps), 0, fx.io.out + fx.io.err);
  assert.equal(await tasks.acceptTask(['t1', '--file', fx.file], deps), 0, fx.io.err);
  const doc = JSON.parse(fs.readFileSync(fx.file, 'utf8'));
  assert.equal(doc.tasks[0].acceptedSha, git(fx.wt, 'rev-parse', 'HEAD'));
});

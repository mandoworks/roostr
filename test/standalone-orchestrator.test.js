'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../src/registry');
const tasks = require('../src/tasks');
const model = require('../src/board/model');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    out: () => out,
    err: () => err,
  };
}

test('registry register --role orchestrator upserts orchestrator mode with resolved cwd', () => {
  const prevHerdr = process.env.HERDR_ENV;
  delete process.env.HERDR_ENV;
  const dir = makeTempDir('roostr-orch-reg-');
  const io = makeIo();
  try {
    const code = registry.main([
      'register',
      '--id', 'chief-orch',
      '--role', 'orchestrator',
      '--cwd', path.join(dir, 'repo', '.'),
      '--task', 'coordinate release',
      '--json',
    ], {
      stdout: io.stdout,
      stderr: io.stderr,
      dir,
    });
    assert.equal(code, 0, io.err());
    const rec = JSON.parse(io.out());
    assert.equal(rec.id, 'chief-orch');
    assert.equal(rec.role, 'orchestrator');
    assert.equal(rec.mode, 'orchestrator');
    assert.equal(rec.state, 'working');
    assert.equal(rec.cwd, path.resolve(dir, 'repo'));
    assert.equal(rec.task, 'coordinate release');
    assert.ok(rec.lastHeartbeat);

    const saved = registry.getWorker('chief-orch', { dir });
    assert.equal(saved.role, 'orchestrator');
    assert.equal(saved.cwd, path.resolve(dir, 'repo'));
  } finally {
    if (prevHerdr !== undefined) process.env.HERDR_ENV = prevHerdr;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tasks approve and dispatch with --owner auto-register an orchestrator', async () => {
  const prevHerdr = process.env.HERDR_ENV;
  delete process.env.HERDR_ENV;
  const dir = makeTempDir('roostr-orch-tasks-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const taskFile = path.join(repoDir, 'tasks.json');
  fs.writeFileSync(taskFile, JSON.stringify({
    version: 1,
    plan: 'test plan',
    tasks: [
      {
        id: 't1',
        title: 'already done',
        kind: 'docs',
        brief: 'docs/a.md',
        report: 'docs/r.md',
        status: 'done',
      },
    ],
  }, null, 2));

  try {
    const io1 = makeIo();
    // Approval is human-only: inject the terminal and the person's answer.
    const approveCode = await tasks.approve(['--file', taskFile, '--owner', 'lead-a'], {
      stdout: Object.assign(io1.stdout, { isTTY: true }),
      stdin: { isTTY: true },
      env: {},
      ask: async () => 'y',
      stderr: io1.stderr,
      cwd: repoDir,
      registryOptions: { dir },
    });
    assert.equal(approveCode, 0, io1.err());
    const orchA = registry.getWorker('lead-a', { dir });
    assert.ok(orchA);
    assert.equal(orchA.role, 'orchestrator');
    assert.equal(orchA.mode, 'orchestrator');
    assert.equal(orchA.state, 'working');
    assert.equal(orchA.cwd, path.resolve(repoDir));

    const io2 = makeIo();
    const dispatchCode = await tasks.dispatch(['--file', taskFile, '--owner', 'lead-b'], {
      stdout: io2.stdout,
      stderr: io2.stderr,
      cwd: repoDir,
      registryOptions: { dir },
    });
    assert.equal(dispatchCode, 0, io2.err());
    const orchB = registry.getWorker('lead-b', { dir });
    assert.ok(orchB);
    assert.equal(orchB.role, 'orchestrator');
    assert.equal(orchB.mode, 'orchestrator');
    assert.equal(orchB.state, 'working');
    assert.equal(orchB.cwd, path.resolve(repoDir));
  } finally {
    if (prevHerdr !== undefined) process.env.HERDR_ENV = prevHerdr;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildModel with hereCwd keeps matching repo orchestrators and worktree workers, excludes unrelated repos', () => {
  const prevHerdr = process.env.HERDR_ENV;
  delete process.env.HERDR_ENV;
  const hereRoot = '/tmp/work/roostr';
  const otherRoot = '/tmp/work/other-repo';

  try {
    const built = model.buildModel({
      snap: { panes: [], tabs: [], workspaces: [], agents: [] },
      agents: [],
      mem: { tags: {}, status: {}, prefs: {} },
      now: Date.now(),
      hereCwd: hereRoot,
      registry: [
        {
          id: 'orch-here',
          role: 'orchestrator',
          mode: 'headless',
          state: 'working',
          cwd: hereRoot,
          lastHeartbeat: new Date().toISOString(),
        },
        {
          id: 'worker-here',
          role: 'worker',
          owner: 'orch-here',
          mode: 'headless',
          state: 'working',
          cwd: path.join(hereRoot, '.worktrees', 'pkg-a'),
          lastHeartbeat: new Date().toISOString(),
        },
        {
          id: 'orch-owner-only',
          role: 'orchestrator',
          mode: 'headless',
          state: 'working',
          cwd: '/tmp/elsewhere',
          lastHeartbeat: new Date().toISOString(),
        },
        {
          id: 'worker-owned-by-elsewhere',
          role: 'worker',
          owner: 'orch-owner-only',
          mode: 'headless',
          state: 'working',
          cwd: path.join(hereRoot, '.worktrees', 'pkg-b'),
          lastHeartbeat: new Date().toISOString(),
        },
        {
          id: 'orch-other',
          role: 'orchestrator',
          mode: 'headless',
          state: 'working',
          cwd: otherRoot,
          lastHeartbeat: new Date().toISOString(),
        },
        {
          id: 'worker-other',
          role: 'worker',
          owner: 'orch-other',
          mode: 'headless',
          state: 'working',
          cwd: path.join(otherRoot, '.worktrees', 'pkg-c'),
          lastHeartbeat: new Date().toISOString(),
        },
      ],
    });

    const ids = new Set(built.rows.map((r) => r.paneId || r.id));
    assert.equal(ids.has('orch-here'), true);
    assert.equal(ids.has('worker-here'), true);
    assert.equal(ids.has('orch-owner-only'), true);
    assert.equal(ids.has('worker-owned-by-elsewhere'), true);
    assert.equal(ids.has('orch-other'), false);
    assert.equal(ids.has('worker-other'), false);
  } finally {
    if (prevHerdr !== undefined) process.env.HERDR_ENV = prevHerdr;
  }
});

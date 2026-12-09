'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-board-tasks-'));
const savedSummary = process.env.CREW_BOARD_SUMMARY;
process.env.CREW_BOARD_SUMMARY = path.join(tmpRoot, 'missing-summary.json');

const tasks = require('../src/tasks');
const config = require('../src/config');
const registry = require('../src/registry');
const boardModel = require('../src/board/model');

test.after(() => {
  if (savedSummary === undefined) delete process.env.CREW_BOARD_SUMMARY;
  else process.env.CREW_BOARD_SUMMARY = savedSummary;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('tasks: a valid list validates and keeps optional fields', () => {
  const out = tasks.validate({
    version: 1,
    plan: 'docs/orchestration-plan.md',
    tasks: [{
      id: 'board-settings',
      title: 'Add task settings',
      kind: 'feature',
      brief: 'docs/orchestration/tasks/board-settings.md',
      report: 'docs/orchestration/reports/board-settings.md',
      owns: ['src/board.js'],
      depends_on: [],
      status: 'pending',
      effort: 'medium',
      model: 'model-a',
      fallbacks: ['model-b'],
    }],
  });
  assert.deepEqual(out.errors, []);
  assert.equal(out.plan, 'docs/orchestration-plan.md');
  assert.equal(out.tasks[0].id, 'board-settings');
  assert.deepEqual(out.tasks[0].owns, ['src/board.js']);
  assert.deepEqual(out.tasks[0].fallbacks, ['model-b']);
});

test('tasks validate: rejects an effort the model does not support', () => {
  const bad = tasks.validate({
    tasks: [{
      id: 'ds-medium', title: 'x', kind: 'feature', brief: 'b', report: 'r',
      model: 'explabs/deepseek-v4.1-flash', effort: 'medium',
    }],
  });
  assert.ok(bad.errors.some((e) => /does not support effort "medium"/.test(e)));

  const ok = tasks.validate({
    tasks: [{
      id: 'ds-high', title: 'x', kind: 'feature', brief: 'b', report: 'r',
      model: 'explabs/deepseek-v4.1-flash', effort: 'high',
    }],
  });
  assert.deepEqual(ok.errors, []);
});

test('tasks validate: a tool that cannot pass effort warns without failing', () => {
  const out = tasks.validate({
    tasks: [{
      id: 'oc-high', title: 'x', kind: 'feature', brief: 'b', report: 'r',
      tool: 'opencode', model: 'explabs/deepseek-v4.1-flash', effort: 'high',
    }],
  });
  assert.deepEqual(out.errors, []);
  assert.ok(out.warnings.some((w) => /cannot pass effort/.test(w)));
});


test('tasks: schema, owners and dependsOn aliases are accepted', () => {
  const out = tasks.validate({
    schema: 1,
    tasks: [{
      id: 'a', title: 'x', kind: 'docs', brief: 'a', report: 'b', owners: ['tomas'], dependsOn: [],
    }],
  });
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.tasks[0].owns, ['tomas']);
  assert.deepEqual(out.tasks[0].depends_on, []);
});

test('tasks: bad ids, kinds and dependencies are errors', () => {
  const out = tasks.validate({
    tasks: [
      { id: 'Bad ID', title: 'x', kind: 'nope', brief: 'a', report: 'b' },
      { id: 'ok', title: 'x', kind: 'docs', brief: 'a', report: 'b', depends_on: ['missing'] },
    ],
  });
  assert.ok(out.errors.some((e) => /lowercase letters/.test(e)));
  assert.ok(out.errors.some((e) => /kind must be one of/.test(e)));
  assert.ok(out.errors.some((e) => /unknown task/.test(e)));
});

test('tasks: enrich recommends per kind and task-file overrides win', () => {
  const checked = tasks.validate({
    plan: 'plan.md',
    tasks: [{
      id: 'look',
      title: 'fix the lighting and shadows',
      kind: 'complex',
      brief: 'b.md',
      report: 'r.md',
      tool: 'opencode',
      effort: 'low',
      model: 'primary',
      fallbacks: ['backup'],
    }],
  });
  const rows = tasks.enrich(checked, { config: config.defaultConfig() });
  const rec = rows[0].recommendation;
  assert.equal(rec.kind, 'complex');
  assert.equal(rec.recommendedEffort, 'low');
  assert.equal(rec.recommendedTier, 'fast');
  assert.equal(rec.source, 'task-file');
  assert.equal(rec.recommendedTool, 'opencode');
  assert.equal(rec.toolSource, 'task-file');
  assert.equal(rec.recommendedModel, 'primary');
  assert.deepEqual(rec.fallbacks, ['backup']);
});

test('tasks: the CLI prints a table and rejects a broken file', () => {
  const file = path.join(tmpRoot, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({
    plan: 'plan.md',
    tasks: [{ id: 'docs-1', title: 'update the readme', kind: 'docs', brief: 'b.md', report: 'r.md' }],
  }));
  const savedOut = process.stdout.write;
  const savedErr = process.stderr.write;
  const logs = [];
  const errs = [];
  process.stdout.write = (m) => { logs.push(String(m)); return true; };
  process.stderr.write = (m) => { errs.push(String(m)); return true; };
  try {
    assert.equal(tasks.main(['--file', file]), 0);
    assert.match(logs.join('\n'), /docs-1/);
    assert.match(logs.join('\n'), /effort/);
    fs.writeFileSync(file, '{not json');
    assert.equal(tasks.main(['--file', file]), 1);
    assert.match(errs.join('\n'), /(roostr|crew-board) tasks/);
  } finally {
    process.stdout.write = savedOut;
    process.stderr.write = savedErr;
  }
});

function dispatchFixture(count) {
  const repoDir = fs.mkdtempSync(path.join(tmpRoot, 'repo-'));
  const stateDir = fs.mkdtempSync(path.join(tmpRoot, 'state-'));
  const taskFile = path.join(repoDir, 'tasks.json');
  const rows = [];
  for (let i = 1; i <= count; i += 1) {
    rows.push({
      id: `t${i}`,
      title: `task ${i}`,
      kind: 'docs',
      brief: 'docs/brief.md',
      report: 'docs/report.md',
      status: 'pending',
      depends_on: [],
    });
  }
  const raw = { version: 1, plan: 'plan', tasks: rows };
  raw.approval = { approved: true, by: 'test', at: new Date().toISOString(), hash: tasks.planHash(raw) };
  fs.writeFileSync(taskFile, JSON.stringify(raw, null, 2));
  return { repoDir, stateDir, taskFile };
}

function dispatchDeps(fx, drawName) {
  const captured = [];
  const io = { out: '', err: '' };
  return {
    captured,
    out: () => io.out,
    err: () => io.err,
    deps: {
      cwd: fx.repoDir,
      file: fx.taskFile,
      stdout: { write: (s) => { io.out += s; } },
      stderr: { write: (s) => { io.err += s; } },
      execFile: async () => ({ code: 0, stdout: '', stderr: '', error: null }),
      spawnHeadless: async (opts) => {
        captured.push(opts);
        registry.registerWorker({
          id: opts.id,
          name: opts.name,
          owner: opts.owner,
          orchestrator: opts.orchestrator,
          role: 'worker',
          mode: 'headless',
          state: 'working',
          cwd: opts.cwd,
        }, { dir: fx.stateDir });
        return { id: opts.id, pid: 1234 };
      },
      ledgerFile: path.join(fx.stateDir, 'ledger.jsonl'),
      registryOptions: { dir: fx.stateDir },
      config: { ...config.defaultConfig(), headLanguage: 'en' },
      skillsIndex: null,
      drawName,
      // The capacity gate reads the real host unless a sample is injected: on a
      // loaded machine the dispatch wave is held and these tests fail. The
      // host-full test below overrides this with a loaded sample on purpose.
      hostSample: () => ({
        availableKb: 8 * 1024 * 1024,
        totalKb: 16 * 1024 * 1024,
        swapUsedPct: 0,
        load1: 0.5,
        cpus: 8,
      }),
    },
  };
}

test('tasks dispatch --owner stamps owner and orchestrator, stores a drawn name', async () => {
  const fx = dispatchFixture(1);
  try {
    const h = dispatchDeps(fx, () => 'mateo');
    const code = await tasks.dispatch(['--file', fx.taskFile, '--owner', 'jefa-a', '--force'], h.deps);
    assert.equal(code, 0, h.err());
    const orch = registry.getWorker('jefa-a', { dir: fx.stateDir });
    assert.ok(orch);
    assert.equal(orch.role, 'orchestrator');
    assert.equal(orch.mode, 'orchestrator');
    const worker = registry.getWorker('t1', { dir: fx.stateDir });
    assert.ok(worker);
    assert.equal(worker.owner, 'jefa-a');
    assert.equal(worker.orchestrator, 'jefa-a');
    assert.equal(worker.name, 'mateo');
    assert.equal(worker.mode, 'headless');
    assert.equal(h.captured[0].name, 'mateo');

    const built = boardModel.buildModel({
      snap: { workspaces: [], panes: [], tabs: [], agents: [] },
      agents: [],
      mem: { tags: {}, status: {} },
      now: Date.now(),
      registry: registry.listWorkers({ dir: fx.stateDir }),
    });
    const row = built.rows.find((r) => r.paneId === 't1');
    assert.equal(row.name, 'mateo');
    assert.equal(row.displayName, 'mateo');
    const node = built.orchestrators.find((n) => n.id === 'jefa-a');
    assert.ok(node);
    assert.equal(node.children[0].paneId, 't1');
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.stateDir, { recursive: true, force: true });
  }
});

test('tasks dispatch survives a naming draw that returns nothing and the board falls back to the id', async () => {
  const fx = dispatchFixture(1);
  try {
    const h = dispatchDeps(fx, () => null);
    const code = await tasks.dispatch(['--file', fx.taskFile, '--owner', 'jefa-b'], h.deps);
    assert.equal(code, 0, h.err());
    const worker = registry.getWorker('t1', { dir: fx.stateDir });
    assert.ok(worker);
    assert.equal(worker.name, null);
    assert.equal(worker.owner, 'jefa-b');

    const built = boardModel.buildModel({
      snap: { workspaces: [], panes: [], tabs: [], agents: [] },
      agents: [],
      mem: { tags: {}, status: {} },
      now: Date.now(),
      registry: registry.listWorkers({ dir: fx.stateDir }),
    });
    const row = built.rows.find((r) => r.paneId === 't1');
    assert.equal(row.name, 't1');
    assert.equal(row.displayName, 't1');
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.stateDir, { recursive: true, force: true });
  }
});

test('tasks dispatch: a pinned opencode records effort null, never the request', async () => {
  const fx = dispatchFixture(1);
  try {
    const h = dispatchDeps(fx, () => 'mateo');
    const doc = JSON.parse(fs.readFileSync(fx.taskFile, 'utf8'));
    doc.tasks[0].tool = 'opencode';
    doc.tasks[0].effort = 'high';
    doc.tasks[0].model = 'explabs/deepseek-v4.1-flash';
    doc.approval.hash = tasks.planHash(doc);
    fs.writeFileSync(fx.taskFile, JSON.stringify(doc, null, 2));
    const code = await tasks.dispatch(['--file', fx.taskFile, '--owner', 'jefa-c'], h.deps);
    assert.equal(code, 0, h.err());
    assert.equal(h.captured[0].kind, 'opencode');
    assert.equal(h.captured[0].effort, null);
    assert.match(h.err(), /cannot pass effort/);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.stateDir, { recursive: true, force: true });
  }
});

test('tasks dispatch persists runId, increments reworkCount on re-dispatch, and verify/accept/reject record joined outcomes', async () => {
  const fx = dispatchFixture(1);
  try {
    const ledgerFile = path.join(fx.stateDir, 'ledger.jsonl');
    const h = dispatchDeps(fx, () => 'mateo');
    h.deps.ledgerFile = ledgerFile;

    const doc = JSON.parse(fs.readFileSync(fx.taskFile, 'utf8'));
    doc.tasks[0].owns = ['src/t1.js'];
    doc.approval.hash = tasks.planHash(doc);
    fs.writeFileSync(fx.taskFile, JSON.stringify(doc, null, 2));

    const code = await tasks.dispatch(['--file', fx.taskFile, '--owner', 'jefa-a'], h.deps);
    assert.equal(code, 0, h.err());

    const afterDispatch = JSON.parse(fs.readFileSync(fx.taskFile, 'utf8'));
    const t1 = afterDispatch.tasks.find((t) => t.id === 't1');
    assert.ok(t1.runId);
    const firstRunId = t1.runId;

    const entries = [];
    let verifyOut = '';
    let verifyErr = '';
    const tipSha = 'c'.repeat(40);
    const verifyCode = await tasks.verifyTask(['t1', '--file', fx.taskFile, '--json'], {
      file: fx.taskFile,
      cwd: fx.repoDir,
      env: {},
      verifyCwd: fx.repoDir,
      execFile: async (cmd, args) => {
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') return { code: 0, stdout: `${tipSha}\n`, stderr: '' };
        if (cmd === 'git') return { code: 0, stdout: '', stderr: '' };
        return { code: 0, stdout: 'ok\n', stderr: '' };
      },
      ledgerAppend: (e) => entries.push(e),
      stdout: { write: (s) => { verifyOut += s; } },
      stderr: { write: (s) => { verifyErr += s; } },
    });
    assert.equal(verifyCode, 0, `${verifyOut}\n${verifyErr}`);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].event, 'verify');
    assert.equal(entries[0].stage, 'verify');
    assert.equal(entries[0].runId, firstRunId);
    assert.equal(entries[1].event, 'outcome');
    assert.equal(entries[1].stage, 'verify');
    assert.equal(entries[1].runId, firstRunId);
    assert.equal(entries[1].outcome, 'pass');
    assert.equal(entries[1].label, 'L1');
    assert.equal(entries[1].attempt, 1);
    assert.equal(entries[1].rework, 0);

    const rejectEntries = [];
    const rejectCode = await tasks.rejectTask(['t1', '--file', fx.taskFile, '--note', 'needs tests'], {
      file: fx.taskFile,
      ledgerAppend: (e) => rejectEntries.push(e),
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(rejectCode, 0);
    const afterReject = JSON.parse(fs.readFileSync(fx.taskFile, 'utf8'));
    assert.equal(afterReject.tasks[0].status, 'pending');
    assert.equal(afterReject.tasks[0].reworkCount, 1);
    assert.equal(afterReject.tasks[0].rejectionNote, 'needs tests');
    assert.equal(tasks.approvalStatus(afterReject).ok, true);
    assert.equal(rejectEntries[0].stage, 'review');
    assert.equal(rejectEntries[0].outcome, 'fail');
    assert.equal(rejectEntries[0].runId, firstRunId);
    assert.equal(rejectEntries[0].rework, 1);
    assert.equal(rejectEntries[0].note, 'needs tests');

    const acceptEntries = [];
    const acceptCode = await tasks.acceptTask(['t1', '--file', fx.taskFile, '--cost', '0.12', '--note', 'lgtm'], {
      file: fx.taskFile,
      env: {},
      // Accept reads the passing verify of this run from the ledger, and the
      // branch tip must still be the commit it verified.
      readLedger: () => entries,
      execFile: async (cmd, args) => ({ code: 0, stdout: args[0] === 'rev-parse' ? `${tipSha}\n` : '', stderr: '' }),
      ledgerAppend: (e) => acceptEntries.push(e),
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(acceptCode, 0);
    const afterAccept = JSON.parse(fs.readFileSync(fx.taskFile, 'utf8'));
    assert.equal(afterAccept.tasks[0].status, 'done');
    assert.equal(afterAccept.tasks[0].rejectionNote, undefined);
    assert.equal(acceptEntries[0].stage, 'review');
    assert.equal(acceptEntries[0].outcome, 'pass');
    assert.equal(acceptEntries[0].cost, 0.12);
    assert.equal(acceptEntries[0].note, 'lgtm');
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.stateDir, { recursive: true, force: true });
  }
});

test('resolveAutoAccept: auto-accepts docs/tests after 24h when verify passed cleanly without review', () => {
  const now = new Date('2026-11-26T12:00:00.000Z');
  assert.equal(tasks.resolveAutoAccept({
    kind: 'docs',
    verifyResult: 'pass',
    ownsClean: true,
    verifiedAt: '2026-11-25T11:00:00.000Z',
  }, now), true);
  assert.equal(tasks.resolveAutoAccept({
    kind: 'feature',
    verifyResult: 'pass',
    ownsClean: true,
    verifiedAt: '2026-11-25T11:00:00.000Z',
  }, now), false);
  assert.equal(tasks.resolveAutoAccept({
    kind: 'tests',
    verifyResult: 'pass',
    ownsClean: true,
    verifiedAt: '2026-11-26T10:00:00.000Z',
  }, now), false);
});

test('validate: accepts optional baseSha and verify strings and rejects non-strings', () => {
  const ok = tasks.validate({
    tasks: [{
      id: 't-opt',
      title: 'Optional fields',
      kind: 'feature',
      brief: 'b.md',
      report: 'r.md',
      baseSha: 'abc1234',
      verify: '  npm test -- --grep foo  ',
    }],
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.tasks[0].baseSha, 'abc1234');
  assert.equal(ok.tasks[0].verify, 'npm test -- --grep foo');

  const bad = tasks.validate({
    tasks: [{
      id: 't-bad',
      title: 'Bad optional fields',
      kind: 'feature',
      brief: 'b.md',
      report: 'r.md',
      baseSha: 123,
      verify: ['not-a-string'],
    }],
  });
  assert.ok(bad.errors.some((e) => /baseSha must be a string/.test(e)));
  assert.ok(bad.errors.some((e) => /verify must be a string/.test(e)));
});

test('checkOwns: supports exact, directory prefix, and glob patterns while rejecting traversal and absolute paths', () => {
  assert.equal(tasks.normalizeOwn('../secret.js'), '');
  assert.equal(tasks.normalizeOwn('a/../secret.js'), '');
  assert.equal(tasks.normalizeOwn('/etc/passwd'), '');
  assert.equal(tasks.normalizeOwn('./tests/'), 'tests');

  const dirMatch = tasks.checkOwns(
    ['tests/foo.js', 'tests/sub/bar.js'],
    ['tests/'],
  );
  assert.equal(dirMatch.ok, true);

  const dirNoFalsePrefix = tasks.checkOwns(
    ['tests/foo.js', 'tests-extra/foo.js'],
    ['tests'],
  );
  assert.equal(dirNoFalsePrefix.ok, false);
  assert.deepEqual(dirNoFalsePrefix.offenders, ['tests-extra/foo.js']);

  const globMatch = tasks.checkOwns(
    ['test/a.test.js', 'src/a.js', 'src/nested/b.js'],
    ['test/*.test.js', 'src/**/*.js'],
  );
  assert.equal(globMatch.ok, true);

  const globRejectsDeep = tasks.checkOwns(
    ['test/sub/a.test.js'],
    ['test/*.test.js'],
  );
  assert.equal(globRejectsDeep.ok, false);
  assert.deepEqual(globRejectsDeep.offenders, ['test/sub/a.test.js']);

  const traversal = tasks.checkOwns(
    ['../evil.js', '/etc/passwd'],
    ['../evil.js', '/etc/passwd', '**'],
  );
  assert.equal(traversal.ok, false);
  assert.deepEqual(traversal.offenders, ['../evil.js', '/etc/passwd']);
});

test('changedFiles: includes committed changes via baseSha or merge-base, uncommitted, and untracked sorted', async () => {
  const repo = fs.mkdtempSync(path.join(tmpRoot, 'git-changed-'));
  try {
    const git = (args, cwd = repo) => tasks.execFileP('git', args, { cwd });
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'base.js'), 'const a = 1;\n');
    await git(['add', '.']);
    await git(['commit', '-m', 'init']);
    const baseSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();

    await git(['checkout', '-b', 'crew/t1']);
    fs.writeFileSync(path.join(repo, 'src', 'committed.js'), 'const b = 2;\n');
    await git(['add', '.']);
    await git(['commit', '-m', 'worker commit']);

    fs.writeFileSync(path.join(repo, 'src', 'base.js'), 'const a = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'untracked.js'), 'const c = 3;\n');

    const withBase = await tasks.changedFiles(tasks.execFileP, repo, baseSha);
    assert.deepEqual(withBase, ['src/base.js', 'src/committed.js', 'src/untracked.js']);

    const withMergeBase = await tasks.changedFiles(tasks.execFileP, repo);
    assert.deepEqual(withMergeBase, ['src/base.js', 'src/committed.js', 'src/untracked.js']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('dispatch: persists baseSha and symlinks [worktree].symlink assets safely', async () => {
  const fx = dispatchFixture(1);
  try {
    fs.writeFileSync(path.join(fx.repoDir, '.roostr.toml'), [
      '[worktree]',
      'symlink = [".env", "nested/config.json", "missing-asset", "../escape", "/etc/passwd"]',
    ].join('\n'));
    fs.writeFileSync(path.join(fx.repoDir, '.env'), 'SECRET=1\n');
    fs.mkdirSync(path.join(fx.repoDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, 'nested', 'config.json'), '{}');

    const wtDir = path.join(fx.repoDir, '.worktrees', 't1');
    const h = dispatchDeps(fx, () => 'mateo');
    h.deps.execFile = async (bin, args) => {
      if (bin === 'git' && args[0] === 'worktree' && args[1] === 'add') {
        fs.mkdirSync(wtDir, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (bin === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { code: 0, stdout: 'deadbeef12345678\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const code = await tasks.dispatch(['--file', fx.taskFile, '--force'], h.deps);
    assert.equal(code, 0, h.err());

    const after = JSON.parse(fs.readFileSync(fx.taskFile, 'utf8'));
    assert.equal(after.tasks[0].baseSha, 'deadbeef12345678');

    assert.equal(fs.lstatSync(path.join(wtDir, '.env')).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(wtDir, '.env'), 'utf8'), 'SECRET=1\n');
    assert.equal(fs.lstatSync(path.join(wtDir, 'nested', 'config.json')).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(wtDir, 'missing-asset')), false);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.stateDir, { recursive: true, force: true });
  }
});

test('verifyTask: runs custom task.verify via sh -c when set and defaults to ./verify.sh', async () => {
  const fx = dispatchFixture(2);
  try {
    const doc = JSON.parse(fs.readFileSync(fx.taskFile, 'utf8'));
    doc.tasks[0].owns = ['src/a.js'];
    doc.tasks[0].verify = 'node --test test/a.test.js';
    doc.tasks[1].owns = ['src/b.js'];
    doc.approval.hash = tasks.planHash(doc);
    fs.writeFileSync(fx.taskFile, JSON.stringify(doc, null, 2));

    const calls = [];
    const exec = async (bin, args) => {
      calls.push([bin, args]);
      if (bin === 'git') return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: 'ok\n', stderr: '' };
    };

    const code1 = await tasks.verifyTask(['t1', '--file', fx.taskFile], {
      file: fx.taskFile,
      cwd: fx.repoDir,
      verifyCwd: fx.repoDir,
      env: {},
      execFile: exec,
      ledgerAppend: () => {},
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(code1, 0);
    const envCall1 = calls.find(([b]) => b === 'env');
    assert.deepEqual(envCall1, ['env', ['-u', 'HERDR_ENV', 'sh', '-c', 'node --test test/a.test.js']]);

    calls.length = 0;
    const code2 = await tasks.verifyTask(['t2', '--file', fx.taskFile], {
      file: fx.taskFile,
      cwd: fx.repoDir,
      verifyCwd: fx.repoDir,
      env: {},
      execFile: exec,
      ledgerAppend: () => {},
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(code2, 0);
    const envCall2 = calls.find(([b]) => b === 'env');
    assert.deepEqual(envCall2, ['env', ['-u', 'HERDR_ENV', './verify.sh']]);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.stateDir, { recursive: true, force: true });
  }
});

test('archiveTasks: moves done tasks to dated archive, merges existing archive, and handles zero done tasks', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'archive-'));
  try {
    const file = path.join(dir, 'tasks.json');
    const fixedNow = () => new Date('2026-11-27T10:00:00.000Z');

    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      plan: 'plan.md',
      tasks: [
        { id: 't1', title: 'Pending', kind: 'docs', brief: 'b', report: 'r', status: 'pending' },
      ],
    }, null, 2));

    let out0 = '';
    const code0 = await tasks.archiveTasks(['--file', file, '--json'], {
      stdout: { write: (s) => { out0 += s; } },
      stderr: { write: () => {} },
      now: fixedNow,
    });
    assert.equal(code0, 0);
    assert.equal(JSON.parse(out0).archived, 0);
    assert.equal(fs.existsSync(path.join(dir, 'archive', '2026-11-27.json')), false);

    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      plan: 'plan.md',
      tasks: [
        { id: 't1', title: 'Done 1', kind: 'docs', brief: 'b', report: 'r', status: 'done' },
        { id: 't2', title: 'Pending 2', kind: 'docs', brief: 'b', report: 'r', status: 'pending' },
      ],
    }, null, 2));

    let out1 = '';
    const code1 = await tasks.archiveTasks(['--file', file, '--json'], {
      stdout: { write: (s) => { out1 += s; } },
      stderr: { write: () => {} },
      now: fixedNow,
    });
    assert.equal(code1, 0);
    const res1 = JSON.parse(out1);
    assert.equal(res1.archived, 1);
    assert.equal(res1.remaining, 1);

    const active1 = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(active1.tasks.map((t) => t.id), ['t2']);

    const archiveFile = path.join(dir, 'archive', '2026-11-27.json');
    const arch1 = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
    assert.deepEqual(arch1.tasks.map((t) => t.id), ['t1']);

    // Mark t2 done and archive again on the same day -> should merge/append
    active1.tasks[0].status = 'done';
    fs.writeFileSync(file, JSON.stringify(active1, null, 2));

    let out2 = '';
    const code2 = await tasks.archiveTasks(['--file', file], {
      stdout: { write: (s) => { out2 += s; } },
      stderr: { write: () => {} },
      now: fixedNow,
    });
    assert.equal(code2, 0);
    assert.match(out2, /archived 1 done task/);

    const active2 = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(active2.tasks, []);

    const arch2 = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
    assert.deepEqual(arch2.tasks.map((t) => t.id), ['t1', 't2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyTask: evaluates worktree changes and ignores untracked root files', async () => {
  const repo = fs.mkdtempSync(path.join(tmpRoot, 'git-wt-verify-'));
  try {
    const git = (args, cwd = repo) => tasks.execFileP('git', args, { cwd });
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'orchestration'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'const a = 1;\n');
    await git(['add', '.']);
    await git(['commit', '-m', 'init']);
    const baseSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();

    // Unrelated untracked file in main root must not fail the worktree owns gate.
    fs.writeFileSync(path.join(repo, 'root-noise.txt'), 'unrelated\n');

    const wtDir = path.join(repo, '.worktrees', 't1');
    await git(['worktree', 'add', wtDir, '-b', 'crew/t1']);
    fs.writeFileSync(path.join(wtDir, 'src', 'a.js'), 'const a = 2;\n');
    // A pass names one commit, so the work is committed before verify.
    await git(['commit', '-qam', 'task work'], wtDir);

    const taskFile = path.join(repo, 'docs', 'orchestration', 'tasks.json');
    fs.writeFileSync(taskFile, JSON.stringify({
      version: 1,
      plan: 'plan.md',
      tasks: [{
        id: 't1',
        title: 'Edit a.js in worktree',
        kind: 'feature',
        brief: 'docs/brief.md',
        report: 'docs/report.md',
        status: 'working',
        owns: ['src/a.js'],
        baseSha,
      }],
    }, null, 2));

    const verifyCalls = [];
    let out = '';
    let err = '';
    const code = await tasks.verifyTask(['t1', '--file', taskFile, '--json'], {
      file: taskFile,
      cwd: repo,
      env: {},
      execFile: async (bin, args, opts) => {
        if (bin === 'env') {
          verifyCalls.push({ bin, args, cwd: opts && opts.cwd });
          return { code: 0, stdout: 'ok\n', stderr: '' };
        }
        return tasks.execFileP(bin, args, opts);
      },
      ledgerAppend: () => {},
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    });
    assert.equal(code, 0, `${out}\n${err}`);
    const parsed = JSON.parse(out);
    assert.equal(parsed.result, 'pass');
    assert.equal(parsed.gate, 'ok');
    assert.equal(parsed.cwd, wtDir);
    assert.equal(parsed.changed, 1);
    assert.equal(verifyCalls.length, 1);
    assert.equal(verifyCalls[0].cwd, wtDir);

    // Explicit --cwd must name a checkout of crew/t1 in the same repository:
    // a directory on another branch is refused before anything runs (L1).
    const customDir = path.join(repo, 'custom-wt');
    await git(['worktree', 'add', customDir, '-b', 'crew/custom']);
    fs.writeFileSync(path.join(customDir, 'src', 'a.js'), 'const a = 3;\n');
    const viaCwd = async (dir) => {
      let out2 = '';
      let err2 = '';
      const code2 = await tasks.verifyTask(['t1', '--file', taskFile, '--cwd', dir, '--json'], {
        file: taskFile,
        cwd: repo,
        env: {},
        execFile: async (bin, args, opts) => {
          if (bin === 'env') {
            verifyCalls.push({ bin, args, cwd: opts && opts.cwd });
            return { code: 0, stdout: 'ok\n', stderr: '' };
          }
          return tasks.execFileP(bin, args, opts);
        },
        ledgerAppend: () => {},
        stdout: { write: (s) => { out2 += s; } },
        stderr: { write: (s) => { err2 += s; } },
      });
      return { code: code2, out: out2, err: err2 };
    };
    const refused = await viaCwd(customDir);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /does not have crew\/t1 checked out/);
    assert.equal(verifyCalls.length, 1);
    const named = await viaCwd(wtDir);
    assert.equal(named.code, 0, named.err);
    assert.equal(JSON.parse(named.out).cwd, wtDir);
    assert.equal(verifyCalls[1].cwd, wtDir);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});


test('tasks dispatch holds the wave when the host is full, and --ignore-governor lets it through', async () => {
  const fx = dispatchFixture(2);
  try {
    const full = { availableKb: 100 * 1024, totalKb: 16 * 1024 * 1024, swapUsedPct: 10, load1: 1, cpus: 8 };
    const h = dispatchDeps(fx, () => 'mateo');
    h.deps.env = {};
    h.deps.hostSample = () => full;
    const held = await tasks.dispatch(['--file', fx.taskFile, '--owner', 'jefa-h', '--force', '--json'], h.deps);
    assert.equal(held, 0, h.err());
    assert.equal(h.captured.length, 0, 'nothing was started');
    assert.match(h.err(), /host is full \(100 MB RAM available/);
    assert.equal(registry.getWorker('t1', { dir: fx.stateDir }), null);

    const h2 = dispatchDeps(fx, () => 'mateo');
    h2.deps.env = {};
    h2.deps.hostSample = () => full;
    const code = await tasks.dispatch(['--file', fx.taskFile, '--owner', 'jefa-h', '--force', '--ignore-governor'], h2.deps);
    assert.equal(code, 0, h2.err());
    assert.ok(h2.captured.length >= 1, 'the override dispatches');
    assert.equal(h2.captured[0].ungoverned, true);
  } finally {
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.stateDir, { recursive: true, force: true });
  }
});

test('tasks dispatch deps replace the real host sample with the injected one', async () => {
  const fx = dispatchFixture(1);
  const ram = require('../src/ram');
  const realHostCapacity = ram.hostCapacity;
  ram.hostCapacity = () => { throw new Error('read the real host'); };
  try {
    const h = dispatchDeps(fx, () => 'mateo');
    const code = await tasks.dispatch(['--file', fx.taskFile, '--owner', 'jefa-host', '--force'], h.deps);
    assert.equal(code, 0, h.err());
    assert.equal(h.captured.length, 1, 'the injected sample allowed the spawn');
    assert.doesNotMatch(h.err(), /host is full/);
  } finally {
    ram.hostCapacity = realHostCapacity;
    fs.rmSync(fx.repoDir, { recursive: true, force: true });
    fs.rmSync(fx.stateDir, { recursive: true, force: true });
  }
});

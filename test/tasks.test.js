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
    },
  };
}

test('tasks dispatch --owner stamps owner and orchestrator, stores a drawn name', async () => {
  const fx = dispatchFixture(1);
  try {
    const h = dispatchDeps(fx, () => 'mateo');
    const code = await tasks.dispatch(['--file', fx.taskFile, '--owner', 'jefa-a'], h.deps);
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


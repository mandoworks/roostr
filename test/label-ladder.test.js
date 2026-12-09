'use strict';
// The label ladder (L0 exit, L1 verify, L2 review, L3 survived), one run per
// attempt, and rework scored on the attempt that caused it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-label-ladder-'));
const savedSummary = process.env.CREW_BOARD_SUMMARY;
process.env.CREW_BOARD_SUMMARY = path.join(tmpRoot, 'missing-summary.json');

const tasks = require('../src/tasks');
const ledger = require('../src/ledger');
const evidence = require('../src/evidence');
const config = require('../src/config');

test.after(() => {
  if (savedSummary === undefined) delete process.env.CREW_BOARD_SUMMARY;
  else process.env.CREW_BOARD_SUMMARY = savedSummary;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const quiet = { write: () => {} };

function fixture() {
  const repoDir = fs.mkdtempSync(path.join(tmpRoot, 'repo-'));
  const stateDir = fs.mkdtempSync(path.join(tmpRoot, 'state-'));
  const taskFile = path.join(repoDir, 'tasks.json');
  const raw = {
    version: 1,
    plan: 'plan',
    tasks: [{
      id: 't1', title: 'task 1', kind: 'docs', brief: 'docs/brief.md', report: 'docs/report.md',
      status: 'pending', depends_on: [], owns: ['src/t1.js'], model: 'model-a',
    }],
  };
  raw.approval = { approved: true, by: 'test', at: new Date().toISOString(), hash: tasks.planHash(raw) };
  fs.writeFileSync(taskFile, JSON.stringify(raw, null, 2));
  const ledgerFile = path.join(stateDir, 'ledger.jsonl');
  const err = { text: '' };
  const deps = {
    cwd: repoDir,
    file: taskFile,
    env: {},
    keeper: false,
    stdout: quiet,
    stderr: { write: (s) => { err.text += s; } },
    execFile: async () => ({ code: 0, stdout: '', stderr: '', error: null }),
    spawnHeadless: async (opts) => ({ id: opts.id, pid: 1 }),
    memory: { recall: async () => ({}), retain: async () => ({}), bankFor: () => null },
    ledgerFile,
    registryOptions: { dir: stateDir },
    registryFile: path.join(stateDir, 'registry.json'),
    config: { ...config.defaultConfig(), headLanguage: 'en' },
    skillsIndex: null,
    drawName: () => null,
    hostSample: () => ({ availableKb: 8 * 1024 * 1024, totalKb: 16 * 1024 * 1024, swapUsedPct: 0, load1: 0.5, cpus: 8 }),
  };
  const read = () => JSON.parse(fs.readFileSync(taskFile, 'utf8')).tasks[0];
  const setModel = (model) => {
    const doc = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
    doc.tasks[0].model = model;
    doc.approval.hash = tasks.planHash(doc);
    fs.writeFileSync(taskFile, JSON.stringify(doc, null, 2));
  };
  // Stubbed git reports one fixed commit as both the verified HEAD and the
  // branch tip accept compares it with.
  const tip = 'd'.repeat(40);
  const gitAt = (args) => ({ code: 0, stdout: args[0] === 'rev-parse' ? `${tip}\n` : '', stderr: '' });
  const verify = (code = 0) => tasks.verifyTask(['t1', '--file', taskFile], {
    ...deps,
    verifyCwd: repoDir,
    execFile: async (cmd, args) => (cmd === 'git' ? gitAt(args) : { code, stdout: '', stderr: '' }),
  });
  const accept = () => tasks.acceptTask(['t1', '--file', taskFile], { ...deps, execFile: async (cmd, args) => gitAt(args) });
  const cleanup = () => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  };
  return { repoDir, stateDir, taskFile, ledgerFile, deps, err, read, setModel, verify, accept, cleanup };
}

test('label ladder: reject then re-dispatch is attempt 2 with rework 0 on its own row', async () => {
  const fx = fixture();
  try {
    assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
    const first = fx.read();
    assert.equal(first.attempt, 1);
    assert.equal(first.parentRunId, undefined);
    const run1 = first.runId;

    assert.equal(await fx.verify(), 0);
    assert.equal(await tasks.rejectTask(['t1', '--file', fx.taskFile], fx.deps), 0, fx.err.text);
    assert.equal(fx.read().reworkCount, 1);

    fx.setModel('model-b');
    assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
    const second = fx.read();
    const run2 = second.runId;
    assert.notEqual(run2, run1);
    assert.equal(second.attempt, 2);
    assert.equal(second.parentRunId, run1);
    // One rejection is one rework, not two.
    assert.equal(second.reworkCount, 1);

    assert.equal(await fx.verify(), 0);
    assert.equal(await fx.accept(), 0, fx.err.text);

    const entries = ledger.readEntries(fx.ledgerFile);
    const spawn2 = entries.find((e) => e.event === 'spawn' && e.runId === run2);
    assert.equal(spawn2.attempt, 2);
    assert.equal(spawn2.parentRunId, run1);

    const verify2 = entries.find((e) => e.event === 'outcome' && e.stage === 'verify' && e.runId === run2);
    assert.equal(verify2.label, 'L1');
    assert.equal(verify2.rework, 0);
    const review1 = entries.find((e) => e.event === 'outcome' && e.stage === 'review' && e.runId === run1);
    assert.equal(review1.label, 'L2');
    assert.equal(review1.outcome, 'fail');
    assert.equal(review1.rework, 1);
    const review2 = entries.find((e) => e.event === 'outcome' && e.stage === 'review' && e.runId === run2);
    assert.equal(review2.label, 'L2');
    assert.equal(review2.outcome, 'pass');
    assert.equal(review2.attempt, 2);
    assert.equal(review2.rework, 0);

    // Each model is scored on its own attempt.
    const rows = evidence.rowsFromEntries(entries);
    const row1 = rows.find((r) => r.runId === run1);
    const row2 = rows.find((r) => r.runId === run2);
    assert.equal(row1.model, 'model-a');
    assert.equal(row1.outcome, 'fail');
    assert.equal(row1.rework, 1);
    assert.equal(row1.label, 'L2');
    assert.equal(row2.model, 'model-b');
    assert.equal(row2.attempt, 2);
    assert.equal(row2.parentRunId, run1);
    assert.equal(row2.rework, 0);
    assert.equal(row2.firstTryPass, true);
  } finally {
    fx.cleanup();
  }
});

test('label ladder: a review label outranks a later verify of the same run', () => {
  const rows = evidence.rowsFromEntries([
    { event: 'spawn', runId: 'r1', model: 'm' },
    { event: 'outcome', runId: 'r1', stage: 'exit', label: 'L0', outcome: 'pass' },
    { event: 'outcome', runId: 'r1', stage: 'review', label: 'L2', outcome: 'fail', rework: 1 },
    { event: 'outcome', runId: 'r1', stage: 'verify', label: 'L1', outcome: 'pass', rework: 0 },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, 'L2');
  assert.equal(rows[0].outcome, 'fail');
});

test('label ladder: L3 survived outranks review', () => {
  const rows = evidence.rowsFromEntries([
    { event: 'spawn', runId: 'r1', model: 'm' },
    { event: 'outcome', runId: 'r1', stage: 'review', label: 'L2', outcome: 'pass' },
    { event: 'outcome', runId: 'r1', label: 'L3', outcome: 'fail' },
  ]);
  assert.equal(rows[0].label, 'L3');
  assert.equal(rows[0].outcome, 'fail');
});

test('label ladder: old ledger rows without label, attempt or parentRunId still summarise', () => {
  const at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const old = [
    // A spawn from before schema 2, an outcome with no stage.
    { at, event: 'spawn', runId: 'old-1', kind: 'docs', tool: 'claude', model: 'model-a', effort: 'low', outcome: null, rework: 0 },
    { at, event: 'outcome', runId: 'old-1', outcome: 'pass', rework: 0, cost: 0.1, durationMs: 1000 },
    // Stage only, no label: the level comes from the stage.
    { at, event: 'spawn', schema: 2, runId: 'old-2', kind: 'docs', tool: 'claude', model: 'model-a', effort: 'low' },
    { at, event: 'outcome', stage: 'exit', runId: 'old-2', outcome: 'pass', rework: 0 },
    { at, event: 'outcome', stage: 'review', runId: 'old-2', outcome: 'fail', rework: 2 },
    // A global row written by hand, no event at all.
    { date: at, kind: 'tests', tool: 'codex', model: 'model-b', effort: 'medium', outcome: 'accepted', rework: 'none' },
  ];
  const rows = evidence.rowsFromEntries(old);
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.equal(r.attempt, 1);
    assert.equal(r.parentRunId, null);
  }
  assert.equal(rows.find((r) => r.runId === 'old-1').label, null);
  const old2 = rows.find((r) => r.runId === 'old-2');
  assert.equal(old2.label, 'L2');
  assert.equal(old2.outcome, 'fail');
  assert.equal(old2.rework, 2);

  const summary = evidence.summarizeRows(rows);
  assert.equal(summary.total_runs, 3);
  assert.equal(summary.by_model['model-a'].count, 2);
  assert.equal(summary.by_model['model-a'].avg_rework, 1);
  assert.equal(summary.by_model['model-b'].count, 1);
  assert.equal(summary.by_model['model-b'].first_try_pass_rate > 0, true);
});

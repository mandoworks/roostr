'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const evidence = require('../src/evidence');
const analytics = require('../src/analytics');

test('evidence: normalizeModel folds built-in and custom aliases while preserving unknowns', () => {
  assert.equal(
    evidence.normalizeModel('deepseek-v4.1-flash-1017'),
    'explabs/deepseek-v4.1-flash-1017'
  );
  assert.equal(
    evidence.normalizeModel('custom-short', { 'custom-short': 'provider/custom-long' }),
    'provider/custom-long'
  );
  assert.equal(evidence.normalizeModel('anthropic/claude-sonnet-4'), 'anthropic/claude-sonnet-4');
  assert.equal(evidence.normalizeModel(''), 'unknown');
  assert.equal(evidence.normalizeModel(null), 'unknown');
});

test('evidence: tool is what ran, never the recommendation', () => {
  const rows = evidence.rowsFromEntries([
    { event: 'spawn', runId: 'r-no-tool', recommendedTool: 'claude', effort: 'max' },
    { event: 'outcome', runId: 'r-no-tool', outcome: 'pass' },
  ]);
  assert.equal(rows[0].tool, 'unknown');
  assert.equal(rows[0].effort, 'max');
  assert.equal(rows[0].tier, 'reasoning');
});

test('evidence: isFirstTryPass requires pass outcome and zero rework', () => {
  assert.equal(evidence.isFirstTryPass({ outcome: 'pass', rework: 0 }), true);
  assert.equal(evidence.isFirstTryPass({ outcome: 'pass' }), true);
  assert.equal(evidence.isFirstTryPass({ outcome: 'pass', rework: 1 }), false);
  assert.equal(evidence.isFirstTryPass({ outcome: 'fail', rework: 0 }), false);
  assert.equal(evidence.isFirstTryPass(null), false);
});

test('evidence: rowsFromEntries joins spawn and outcome with review > verify > exit precedence', () => {
  const entries = [
    {
      event: 'spawn',
      runId: 'run-1',
      at: '2026-11-26T10:00:00Z',
      kind: 'feature',
      tool: 'codex',
      model: 'deepseek-v4.1-flash-1017',
      effort: 'medium',
      skills: ['tdd'],
    },
    {
      event: 'outcome',
      runId: 'run-1',
      stage: 'exit',
      outcome: 'pass',
      rework: 0,
      cost: 0.05,
      durationMs: 1200,
    },
    {
      event: 'outcome',
      runId: 'run-1',
      stage: 'verify',
      outcome: 'fail',
      rework: 1,
      cost: 0.08,
      durationMs: 1800,
    },
    {
      event: 'outcome',
      runId: 'run-1',
      stage: 'review',
      outcome: 'pass',
      rework: 1,
      cost: 0.12,
      durationMs: 2400,
    },
    {
      date: '2026-11-26T11:00:00Z',
      kind: 'docs',
      tool: 'claude',
      model: 'anthropic/claude-haiku-4',
      effort: 'low',
      outcome: 'accepted',
      rework: 'none',
      cost_usd: 0.01,
    },
  ];

  const rows = evidence.rowsFromEntries(entries);
  assert.equal(rows.length, 2);

  const pluginRow = rows[0];
  assert.equal(pluginRow.runId, 'run-1');
  assert.equal(pluginRow.model, 'explabs/deepseek-v4.1-flash-1017');
  assert.equal(pluginRow.stage, 'review');
  assert.equal(pluginRow.outcome, 'pass');
  assert.equal(pluginRow.rework, 1);
  assert.equal(pluginRow.firstTryPass, false);
  assert.equal(pluginRow.tier, 'balanced');
  assert.deepEqual(pluginRow.skills, ['tdd']);

  const globalRow = rows[1];
  assert.equal(globalRow.outcome, 'pass');
  assert.equal(globalRow.rework, 0);
  assert.equal(globalRow.firstTryPass, true);
  assert.equal(globalRow.tier, 'fast');
});

test('evidence: loadCachedSummary computes live summary and invalidates on ledger mtime change', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-evidence-'));
  const ledgerPath = path.join(dir, 'orchestration.jsonl');
  const summaryPath = path.join(dir, 'summary.json');

  try {
    evidence.clearSummaryCache();
    const now = Date.now();
    const spawn1 = {
      event: 'spawn',
      runId: 'r1',
      at: new Date(now - 1000).toISOString(),
      kind: 'feature',
      model: 'm1',
      effort: 'medium',
    };
    const out1 = {
      event: 'outcome',
      runId: 'r1',
      outcome: 'pass',
      rework: 0,
    };
    fs.writeFileSync(ledgerPath, `${JSON.stringify(spawn1)}\n${JSON.stringify(out1)}\n`);

    const s1 = evidence.loadCachedSummary({ ledgerPath, summaryPath, now });
    assert.equal(s1.total_runs, 1);
    assert.equal(s1.first_try_pass_rate, 100);

    // Second call with same mtime hits cache.
    const s1Cached = evidence.loadCachedSummary({ ledgerPath, summaryPath, now });
    assert.equal(s1Cached, s1);

    // Append a failing run and bump mtime so cache invalidates.
    const spawn2 = {
      event: 'spawn',
      runId: 'r2',
      at: new Date(now - 500).toISOString(),
      kind: 'feature',
      model: 'm1',
      effort: 'medium',
    };
    const out2 = {
      event: 'outcome',
      runId: 'r2',
      outcome: 'fail',
      rework: 1,
    };
    fs.appendFileSync(ledgerPath, `${JSON.stringify(spawn2)}\n${JSON.stringify(out2)}\n`);
    const future = new Date(now + 5000);
    fs.utimesSync(ledgerPath, future, future);

    const s2 = evidence.loadCachedSummary({ ledgerPath, summaryPath, now });
    assert.equal(s2.total_runs, 2);
    assert.equal(s2.first_try_pass_rate, 50);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    evidence.clearSummaryCache();
  }
});

test('evidence: analytics analyzeByModel uses isFirstTryPass (excludes rework > 0)', () => {
  const samples = [
    { pane: 'p1', model: 'deepseek-v4.1-flash-1017', tokens: 100, cost: 0.01 },
  ];
  const ledgerEntries = [
    { model: 'explabs/deepseek-v4.1-flash-1017', outcome: 'pass', rework: 0 },
    { model: 'deepseek-v4.1-flash-1017', outcome: 'pass', rework: 2 },
  ];

  const result = analytics.analyzeByModel(samples, ledgerEntries);
  assert.equal(result.length, 1);
  assert.equal(result[0].model, 'explabs/deepseek-v4.1-flash-1017');
  assert.equal(result[0].runs, 2);
  assert.equal(result[0].first_try_pass_rate, 50);
});

test('evidence: later outcome wins at the same label level while lower never replaces higher', () => {
  const warnings = [];
  const baseSpawn = {
    event: 'spawn',
    at: '2026-12-08T00:00:00Z',
    kind: 'feature',
    tool: 'claude',
    model: 'm1',
    effort: 'low',
  };

  // L1 pass then L1 fail -> later fail wins.
  const l1PassThenFail = evidence.rowsFromEntries([
    { ...baseSpawn, runId: 'r-l1' },
    { event: 'outcome', runId: 'r-l1', stage: 'verify', label: 'L1', outcome: 'pass', rework: 0 },
    { event: 'outcome', runId: 'r-l1', stage: 'verify', label: 'L1', outcome: 'fail', rework: 0 },
  ], { onWarn: (m) => warnings.push(m) });
  assert.equal(l1PassThenFail.length, 1);
  assert.equal(l1PassThenFail[0].label, 'L1');
  assert.equal(l1PassThenFail[0].outcome, 'fail');
  assert.equal(l1PassThenFail[0].firstTryPass, false);

  // L2 pass then L2 fail -> later fail wins; a subsequent L1 pass cannot downgrade L2.
  const l2PassThenFail = evidence.rowsFromEntries([
    { ...baseSpawn, runId: 'r-l2' },
    { event: 'outcome', runId: 'r-l2', stage: 'review', label: 'L2', outcome: 'pass', rework: 0 },
    { event: 'outcome', runId: 'r-l2', stage: 'review', label: 'L2', outcome: 'fail', rework: 1 },
    { event: 'outcome', runId: 'r-l2', stage: 'verify', label: 'L1', outcome: 'pass', rework: 0 },
  ], { onWarn: (m) => warnings.push(m) });
  assert.equal(l2PassThenFail.length, 1);
  assert.equal(l2PassThenFail[0].label, 'L2');
  assert.equal(l2PassThenFail[0].outcome, 'fail');
  assert.equal(l2PassThenFail[0].rework, 1);

  // L0 pass then L0 fail -> later fail wins; L3 pass then L3 fail -> later fail wins.
  const l0AndL3 = evidence.rowsFromEntries([
    { ...baseSpawn, runId: 'r-l0' },
    { event: 'outcome', runId: 'r-l0', stage: 'exit', outcome: 'pass', rework: 0 },
    { event: 'outcome', runId: 'r-l0', label: 'L0', outcome: 'fail', rework: 0 },
    { ...baseSpawn, runId: 'r-l3' },
    { event: 'outcome', runId: 'r-l3', label: 'L3', outcome: 'pass', rework: 0 },
    { event: 'outcome', runId: 'r-l3', label: 'L3', outcome: 'fail', rework: 0 },
    { event: 'outcome', runId: 'r-l3', label: 'L2', outcome: 'pass', rework: 0 },
  ], { onWarn: (m) => warnings.push(m) });
  assert.equal(l0AndL3.find((r) => r.runId === 'r-l0').outcome, 'fail');
  assert.equal(l0AndL3.find((r) => r.runId === 'r-l3').label, 'L3');
  assert.equal(l0AndL3.find((r) => r.runId === 'r-l3').outcome, 'fail');

  // Equal-rank labelled updates do not emit duplicate-outcome warnings.
  assert.deepEqual(warnings, []);
});

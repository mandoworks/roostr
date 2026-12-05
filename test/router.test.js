'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const router = require('../src/router');
const evidence = require('../src/evidence');
const config = require('../src/config');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-router-test-'));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeConfig(overrides = {}) {
  const base = config.defaultConfig();
  return { ...base, ...overrides };
}

function makeRng(seq) {
  let i = 0;
  return () => {
    const val = seq[i % seq.length];
    i++;
    return val;
  };
}

test('router: detectKind scores archetypes and breaks ties by severity', () => {
  assert.equal(router.detectKind('fix the race condition in the CSS build'), 'complex');
  assert.equal(router.detectKind('audit diff and security review'), 'review');
  assert.equal(router.detectKind('write unit tests for css formatting'), 'tests');
  assert.equal(router.detectKind('update README and fix formatting typos'), 'docs');
  assert.equal(router.detectKind('build ci pipeline script'), 'tooling');
  assert.equal(router.detectKind('implement user profile modal'), 'feature');
});

test('router: capability filtering excludes disabledModels and respects tool efforts', () => {
  const cfg = makeConfig({
    tools: ['claude', 'opencode'],
    disabledModels: ['blocked-model'],
    models: { fast: 'fast-model', balanced: 'blocked-model', reasoning: 'reason-model' },
  });
  const dec = router.route('implement user profile modal', {
    config: cfg,
    rows: [],
    rng: makeRng([0.5]),
  });

  assert.equal(dec.policyVersion, 'v2.0');
  assert.ok(dec.candidates.length > 0);
  for (const c of dec.candidates) {
    assert.notEqual(c.model, 'blocked-model');
    if (c.tool === 'opencode') assert.equal(c.effort, null);
    if (c.tool === 'claude') assert.ok(['low', 'medium', 'high'].includes(c.effort));
  }
});

test('router: a DeepSeek model adds the dsh harness to the arm space', () => {
  const cfg = makeConfig({
    tools: ['opencode'],
    defaultTool: 'opencode',
    models: { fast: 'x', balanced: 'explabs/deepseek-v4.1-flash', reasoning: 'x' },
  });
  const dec = router.route('implement user profile modal', { config: cfg, rows: [], rng: makeRng([0.5]) });
  const tools = new Set(dec.candidates.map((c) => c.tool));
  assert.ok(tools.has('dsh'), 'dsh joins the candidate space');
  assert.ok(tools.has('opencode'), 'opencode stays available');
  assert.deepEqual(
    dec.candidates
      .filter((c) => c.tool === 'dsh' && c.model === 'explabs/deepseek-v4.1-flash')
      .map((c) => c.effort).sort(),
    ['high', 'low'],
  );
  // A non-DeepSeek model leaves the arm space unchanged.
  const plain = makeConfig({ tools: ['opencode'], defaultTool: 'opencode', models: { balanced: 'gpt-5' } });
  const pdec = router.route('implement user profile modal', { config: plain, rows: [], rng: makeRng([0.5]) });
  assert.ok(!pdec.candidates.some((c) => c.tool === 'dsh'));
});

test('router: explicit pins and config kind pins win and set overridden', () => {
  const cfg = makeConfig({
    tools: ['claude', 'codex'],
    models: { balanced: 'model-a', reasoning: 'model-b' },
    taskKinds: {
      ...makeConfig().taskKinds,
      docs: { tool: 'codex', model: 'pinned-docs-model', fallbacks: [], effort: 'high' },
    },
  });

  const configPinned = router.route('update README', { config: cfg, rows: [] });
  assert.equal(configPinned.overridden, true);
  assert.equal(configPinned.tool, 'codex');
  assert.equal(configPinned.model, 'pinned-docs-model');
  assert.equal(configPinned.effort, 'high');
  assert.equal(configPinned.explored, false);
  assert.equal(configPinned.propensity, 1);

  const explicitPinned = router.route('update README', {
    config: cfg,
    rows: [],
    pins: { tool: 'claude', model: 'override-model', effort: 'low' },
  });
  assert.equal(explicitPinned.overridden, true);
  assert.equal(explicitPinned.tool, 'claude');
  assert.equal(explicitPinned.model, 'override-model');
  assert.equal(explicitPinned.effort, 'low');
});

test('router: hierarchical backoff uses L1 -> L2 -> L3 -> config default prior', () => {
  const rows = evidence.rowsFromEntries([
    { runId: 'r1', event: 'spawn', kind: 'tests', tool: 'claude', model: 'm1', effort: 'medium' },
    { runId: 'r1', event: 'outcome', outcome: 'pass', rework: 0 },
    { runId: 'r2', event: 'spawn', kind: 'feature', tool: 'claude', model: 'm2', effort: 'medium' },
    { runId: 'r2', event: 'outcome', outcome: 'pass', rework: 0 },
    { runId: 'r3', event: 'spawn', kind: 'tests', tool: 'codex', model: 'm3', effort: 'high' },
    { runId: 'r3', event: 'outcome', outcome: 'fail', rework: 1 },
  ]);

  const defaultArm = { tool: 'claude', model: 'm-default', effort: 'medium' };

  const l1 = router.posteriorForArm({ tool: 'claude', model: 'm1', effort: 'medium' }, 'tests', rows, defaultArm);
  assert.equal(l1.level, 'kind_tool_model_effort');
  assert.equal(l1.alpha, 2);
  assert.equal(l1.beta, 1);

  const l2 = router.posteriorForArm({ tool: 'claude', model: 'm2', effort: 'medium' }, 'tests', rows, defaultArm);
  assert.equal(l2.level, 'tool_model_effort');
  assert.equal(l2.alpha, 2);

  const l3 = router.posteriorForArm({ tool: 'claude', model: 'm-none', effort: 'high' }, 'tests', rows, defaultArm);
  assert.equal(l3.level, 'kind_effort');
  assert.equal(l3.alpha, 1);
  assert.equal(l3.beta, 2);

  const l4 = router.posteriorForArm(defaultArm, 'docs', rows, defaultArm);
  assert.equal(l4.level, 'default_prior');
  assert.equal(l4.alpha, 4);
  assert.equal(l4.beta, 2);
});

test('router: monotonic effort prior prevents higher effort having lower prior than lower effort', () => {
  const arms = [
    { tool: 'claude', model: 'm1', effort: 'low', alpha: 6, beta: 2 },
    { tool: 'claude', model: 'm1', effort: 'medium', alpha: 1, beta: 1 },
    { tool: 'claude', model: 'm1', effort: 'high', alpha: 1, beta: 1 },
  ];
  router.enforceMonotonicPriors(arms);
  const meanLow = arms[0].alpha / (arms[0].alpha + arms[0].beta);
  const meanMed = arms[1].alpha / (arms[1].alpha + arms[1].beta);
  const meanHigh = arms[2].alpha / (arms[2].alpha + arms[2].beta);
  assert.ok(meanMed >= meanLow - 1e-9);
  assert.ok(meanHigh >= meanMed - 1e-9);
});

test('router: deterministic Thompson sampling with injected rng and exploration guardrails', () => {
  const cfg = makeConfig({
    tools: ['claude'],
    models: { fast: 'm-fast', balanced: 'm-bal', reasoning: 'm-reason' },
  });
  const rows = evidence.rowsFromEntries([
    { runId: 'c1', event: 'spawn', kind: 'complex', tool: 'claude', model: 'm-reason', effort: 'high' },
    { runId: 'c1', event: 'outcome', outcome: 'pass', rework: 0, cost: 0.5, durationMs: 10000 },
    { runId: 'f1', event: 'spawn', kind: 'feature', tool: 'claude', model: 'm-bal', effort: 'medium' },
    { runId: 'f1', event: 'outcome', outcome: 'pass', rework: 0, cost: 0.2, durationMs: 5000 },
  ]);

  // Complex blocks exploration by default even if rng returns 0.01 (< 0.10).
  const complexBlocked = router.route('fix concurrency race condition', {
    config: cfg,
    rows,
    rng: makeRng([0.01, 0.2, 0.8, 0.3, 0.7]),
  });
  assert.equal(complexBlocked.kind, 'complex');
  assert.equal(complexBlocked.explored, false);
  assert.equal(complexBlocked.propensity, 1);

  // Complex allows exploration when options.explore === true.
  const complexAllowed = router.route('fix concurrency race condition', {
    config: cfg,
    rows,
    explore: true,
    rng: makeRng([0.01, 0.99, 0.01, 0.5, 0.5]),
  });
  assert.equal(complexAllowed.kind, 'complex');
  assert.ok(complexAllowed.propensity > 0 && complexAllowed.propensity <= 1);

  // Determinism check: identical rng sequence produces identical decision.
  const d1 = router.route('implement profile modal', { config: cfg, rows, rng: makeRng([0.05, 0.3, 0.7, 0.4, 0.6]) });
  const d2 = router.route('implement profile modal', { config: cfg, rows, rng: makeRng([0.05, 0.3, 0.7, 0.4, 0.6]) });
  assert.equal(d1.tool, d2.tool);
  assert.equal(d1.model, d2.model);
  assert.equal(d1.effort, d2.effort);
  assert.equal(d1.explored, d2.explored);
  assert.equal(d1.propensity, d2.propensity);

  // maxCostUsd constraint excludes expensive arms.
  const capped = router.route('fix concurrency race condition', {
    config: cfg,
    rows,
    constraints: { maxCostUsd: 0.25 },
    rng: makeRng([0.5]),
  });
  for (const c of capped.candidates) {
    assert.ok(c.avgCost === null || c.avgCost <= 0.25);
  }
});

test('router: skills integration yields [] when index is missing and attaches ranked skills when present', () => {
  const cfg = makeConfig({ tools: ['claude'], models: { fast: 'm-fast' } });
  const noIndex = router.route('update README', { config: cfg, rows: [], skillsIndex: null });
  assert.deepEqual(noIndex.skills, []);

  const fakeIndex = {
    skills: [
      { name: 'docs-helper', tags: ['docs', 'readme'], description: 'update readme docs', bytes: 1024, root: tmpRoot, relPath: 'docs-helper/SKILL.md' },
    ],
  };
  const withIndex = router.route('update README', { config: cfg, rows: [], skillsIndex: fakeIndex });
  assert.equal(withIndex.skills.length, 1);
  assert.equal(withIndex.skills[0].name, 'docs-helper');
});

test('router: CLI main and bin/roostr route support --explain --json', () => {
  const chunks = [];
  const code = router.main(
    ['fix the race condition in the CSS build', '--owns', 'src/router.js,bin/roostr', '--explain', '--json'],
    { stdout: { write: (s) => chunks.push(s) } },
  );
  assert.equal(code, 0);
  const parsed = JSON.parse(chunks.join(''));
  assert.equal(parsed.kind, 'complex');
  assert.equal(parsed.policyVersion, 'v2.0');
  assert.ok(Array.isArray(parsed.candidates) && parsed.candidates.length > 0);

  const binPath = path.resolve(__dirname, '..', 'bin', 'roostr');
  const out = execFileSync(process.execPath, [binPath, 'route', 'update README', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, ROOSTR_CONFIG: path.join(tmpRoot, 'missing-cfg.json') },
  });
  const cliJson = JSON.parse(out);
  assert.equal(cliJson.kind, 'docs');
  assert.equal(cliJson.policyVersion, 'v2.0');
});

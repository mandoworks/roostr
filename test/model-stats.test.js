'use strict';
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const config = require('../src/config');
const modelStats = require('../src/model-stats');
const { createModelsBridge } = require('../dashboard/src/models-bridge');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-model-stats-'));
const configPath = path.join(tmpRoot, 'config.json');
const ledgerPath = path.join(tmpRoot, 'orchestration.jsonl');
const summaryPath = path.join(tmpRoot, 'summary.json');

process.env.ROOSTR_CONFIG = configPath;
process.env.ROOSTR_LEDGER = ledgerPath;
process.env.ROOSTR_SUMMARY = summaryPath;
delete process.env.CREW_BOARD_CONFIG;
delete process.env.CREW_BOARD_LEDGER;
delete process.env.CREW_BOARD_SUMMARY;

const now = Date.parse('2026-11-25T12:00:00.000Z');
const at = (minutesAgo) => new Date(now - minutesAgo * 60 * 1000).toISOString();

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

let mtimeSeq = 0;
function writeConfig(extra = {}) {
  const base = {
    version: 1,
    tools: ['claude', 'opencode'],
    models: { fast: '', balanced: '', reasoning: '' },
    taskKinds: {},
    roles: {},
    disabledModels: [],
    ...extra,
  };
  fs.writeFileSync(configPath, `${JSON.stringify(base, null, 2)}\n`, { mode: 0o600 });
  // A unique mtime defeats the config loader's mtime cache between tests.
  const stamp = new Date(now + (++mtimeSeq) * 1000);
  fs.utimesSync(configPath, stamp, stamp);
}

function spawn(runId, tool, model, effort, minutesAgo) {
  return {
    at: at(minutesAgo),
    event: 'spawn',
    runId,
    paneId: 'w1:p1',
    role: 'worker',
    kind: 'feature',
    task: 'a prompt body that must not appear in stats',
    tier: 'balanced',
    effort,
    model,
    recommendedTier: 'balanced',
    recommendedEffort: effort,
    tool,
    outcome: null,
    rework: 0,
    cost: null,
    durationMs: null,
  };
}

function outcome(runId, result, cost, durationMs, rework, minutesAgo) {
  return {
    at: at(minutesAgo),
    event: 'outcome',
    runId,
    outcome: result,
    rework,
    cost,
    durationMs,
    note: 'memo',
  };
}

function fixtureEntries() {
  const entries = [];
  // low confidence: one run
  entries.push(spawn('r1', 'opencode', 'low-model', 'low', 30));
  entries.push(outcome('r1', 'pass', 0.1, 1000, 0, 29));
  // medium confidence: three runs, one failure and one rework
  entries.push(spawn('r2', 'opencode', 'mid-model', 'medium', 28));
  entries.push(outcome('r2', 'pass', 0.2, 2000, 0, 27));
  entries.push(spawn('r3', 'opencode', 'mid-model', 'medium', 26));
  entries.push(outcome('r3', 'fail', 0.4, 4000, 2, 25));
  entries.push(spawn('r4', 'claude', 'mid-model', 'medium', 24));
  entries.push(outcome('r4', 'pass', 0.3, 3000, 1, 23));
  entries.push(spawn('r5', 'opencode', 'mid-model', 'medium', 22.5));
  entries.push(outcome('r5', 'pass', 0.6, 5000, 0, 22.5));
  // high confidence: ten runs, all first try
  for (let i = 0; i < 10; i++) {
    entries.push(spawn(`h${i}`, 'claude', 'high-model', 'high', 22 - i));
    entries.push(outcome(`h${i}`, 'pass', 0.5, 5000, 0, 21 - i));
  }
  // a running spawn with no outcome must not count
  entries.push(spawn('pending', 'claude', 'pending-model', 'low', 1));
  return entries;
}

function findBy(tuples, tool, model, effort) {
  return tuples.find((t) => t.tool === tool && t.model === model && t.effort === effort);
}

beforeEach(() => {
  writeConfig();
  fs.writeFileSync(ledgerPath, '', { mode: 0o600 });
  fs.rmSync(summaryPath, { force: true });
});

test('stats group by tool, model and effort with pass, cost, duration and last used', () => {
  const stats = modelStats.buildStats({ entries: fixtureEntries(), now, config: config.loadConfig().config });
  const tuple = findBy(stats.tuples, 'opencode', 'mid-model', 'medium');
  assert.ok(tuple);
  assert.equal(tuple.runs, 3);
  assert.equal(tuple.firstTryPass, 2);
  assert.equal(tuple.passRate, 66.7);
  assert.equal(tuple.rework, 2);
  assert.equal(tuple.avgCostUsd, 0.4);
  assert.equal(tuple.avgDurationMs, 3667);
  assert.equal(tuple.lastUsedAt, at(22.5));
  assert.equal(stats.totals.runs, 15);
  assert.equal(stats.totals.firstTryPass, 13);
  assert.equal(findBy(stats.tuples, 'claude', 'mid-model', 'medium').runs, 1);
  assert.equal(findBy(stats.tuples, 'claude', 'pending-model', 'low'), undefined);
});

test('confidence is low under 3 runs, medium under 10 and high above', () => {
  const stats = modelStats.buildStats({ entries: fixtureEntries(), now, config: config.loadConfig().config });
  assert.equal(findBy(stats.tuples, 'opencode', 'low-model', 'low').confidence, 'low');
  assert.equal(findBy(stats.tuples, 'opencode', 'mid-model', 'medium').confidence, 'medium');
  assert.equal(findBy(stats.tuples, 'claude', 'high-model', 'high').confidence, 'high');
});

test('empty ledger returns configured models with zero runs', () => {
  writeConfig({ models: { fast: 'fast-model', balanced: '', reasoning: '' }, taskKinds: { docs: { model: 'docs-model', fallbacks: ['fallback-model'] } } });
  const stats = modelStats.buildStats({ entries: [], now, config: config.loadConfig().config });
  const fast = findBy(stats.tuples, 'unknown', 'fast-model', '');
  const docs = findBy(stats.tuples, 'unknown', 'docs-model', '');
  const fallback = findBy(stats.tuples, 'unknown', 'fallback-model', '');
  assert.ok(fast && docs && fallback);
  assert.equal(fast.runs, 0);
  assert.equal(fast.passRate, null);
  assert.equal(fast.confidence, 'low');
  assert.equal(fast.configured, true);
  assert.equal(stats.totals.runs, 0);
});

test('minRuns filters evidence but keeps zero-run configured models', () => {
  writeConfig({ models: { fast: 'configured-only', balanced: '', reasoning: '' } });
  const stats = modelStats.buildStats({
    entries: fixtureEntries(),
    now,
    minRuns: 3,
    config: config.loadConfig().config,
  });
  assert.equal(findBy(stats.tuples, 'opencode', 'low-model', 'low'), undefined);
  assert.ok(findBy(stats.tuples, 'opencode', 'mid-model', 'medium'));
  assert.ok(findBy(stats.tuples, 'claude', 'high-model', 'high'));
  assert.ok(findBy(stats.tuples, 'unknown', 'configured-only', ''));
  assert.equal(stats.minRuns, 3);
});

test('summary.json is used when the ledger is empty', () => {
  fs.writeFileSync(summaryPath, JSON.stringify({
    runs: 4,
    by_model: { 'summary-model': { count: 4, first_try_pass_rate: 75, avg_cost_usd: 0.2, avg_duration_ms: 1500, avg_rework: 0.5 } },
    by_kind_model_effort: { feature: { 'summary-model': { medium: { count: 4, first_try_pass_rate: 75 } } } },
  }));
  const stats = modelStats.buildStats({ entries: [], now, config: config.loadConfig().config });
  const tuple = findBy(stats.tuples, 'unknown', 'summary-model', 'medium');
  assert.ok(tuple);
  assert.equal(tuple.runs, 4);
  assert.equal(tuple.firstTryPass, 3);
  assert.equal(tuple.avgCostUsd, 0.2);
  assert.equal(stats.sources.summaryRows, 4);
});

test('pinned and disabled badges come from config', () => {
  writeConfig({ models: { fast: 'low-model', balanced: '', reasoning: '' }, disabledModels: ['mid-model'] });
  const stats = modelStats.buildStats({ entries: fixtureEntries(), now, config: config.loadConfig().config });
  assert.equal(findBy(stats.tuples, 'opencode', 'low-model', 'low').pinned, true);
  assert.equal(findBy(stats.tuples, 'opencode', 'mid-model', 'medium').disabled, true);
});

test('pin writes a tier, kind and role and clears with an empty model', () => {
  const tier = modelStats.pinModel({ scope: 'tier', key: 'fast', model: 'low-model' });
  assert.equal(tier.ok, true);
  assert.equal(config.loadConfig().config.models.fast, 'low-model');

  const kind = modelStats.pinModel({ scope: 'kind', key: 'docs', model: 'docs-model', fallbacks: ['alt-model'] });
  assert.equal(kind.ok, true);
  assert.deepEqual(config.loadConfig().config.taskKinds.docs.fallbacks, ['alt-model']);

  const role = modelStats.pinModel({ scope: 'role', key: 'reviewer', model: 'review-model' });
  assert.equal(role.ok, true);
  assert.equal(config.loadConfig().config.roles.reviewer.model, 'review-model');

  const cleared = modelStats.pinModel({ scope: 'tier', key: 'fast', model: '' });
  assert.equal(cleared.ok, true);
  assert.equal(config.loadConfig().config.models.fast, undefined);
});

test('pin validates scope and key', () => {
  assert.equal(modelStats.pinModel({ scope: 'nope', key: 'fast', model: 'x' }).status, 400);
  assert.equal(modelStats.pinModel({ scope: 'tier', key: 'turbo', model: 'x' }).status, 400);
  assert.equal(modelStats.pinModel({ scope: 'kind', key: 'unknown-kind', model: 'x' }).status, 400);
  assert.equal(modelStats.pinModel({ scope: 'role', key: 'unknown-role', model: 'x' }).status, 400);
  assert.equal(modelStats.pinModel({ scope: 'tier', key: 'fast', model: 7 }).status, 400);
  assert.equal(modelStats.pinModel({ scope: 'kind', key: 'docs', model: 'x', fallbacks: 'nope' }).status, 400);
});

test('a disabled model is refused unless force is set', () => {
  writeConfig({ disabledModels: ['blocked-model'] });
  const refused = modelStats.pinModel({ scope: 'tier', key: 'fast', model: 'blocked-model' });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 409);
  assert.equal(config.loadConfig().config.models.fast, undefined);

  const forced = modelStats.pinModel({ scope: 'tier', key: 'fast', model: 'blocked-model', force: true });
  assert.equal(forced.ok, true);
  assert.match(forced.warning, /disabled/);
  assert.equal(config.loadConfig().config.models.fast, 'blocked-model');
});

test('an unknown model is allowed with a warning', () => {
  const result = modelStats.pinModel({ scope: 'tier', key: 'fast', model: 'never-seen-model' });
  assert.equal(result.ok, true);
  assert.match(result.warning, /unknown model never-seen-model/);
  assert.equal(config.loadConfig().config.models.fast, 'never-seen-model');
});

test('pin never drops unrelated config keys', () => {
  writeConfig({ headName: 'don', orchestration: { enabled: true }, customTools: ['my-tool'] });
  modelStats.pinModel({ scope: 'tier', key: 'fast', model: 'low-model' });
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.headName, 'don');
  assert.equal(saved.orchestration.enabled, true);
  assert.deepEqual(saved.customTools, ['my-tool']);
});

test('config writes stay mode 0600', () => {
  modelStats.pinModel({ scope: 'tier', key: 'fast', model: 'low-model' });
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
});

test('disable adds, dedupes and removes a model', () => {
  const on = modelStats.disableModel({ model: 'bad-model', disabled: true });
  assert.equal(on.ok, true);
  assert.deepEqual(on.disabledModels, ['bad-model']);

  const again = modelStats.disableModel({ model: 'bad-model', disabled: true });
  assert.deepEqual(again.disabledModels, ['bad-model']);

  const off = modelStats.disableModel({ model: 'bad-model', disabled: false });
  assert.equal(off.ok, true);
  assert.deepEqual(off.disabledModels, []);
  assert.deepEqual(config.loadConfig().config.disabledModels, []);
});

test('disable validates model and flag', () => {
  assert.equal(modelStats.disableModel({ model: '', disabled: true }).status, 400);
  assert.equal(modelStats.disableModel({ model: 'x', disabled: 'yes' }).status, 400);
});

test('provider health lists direct tools and marks t3 unavailable without claiming auth', async () => {
  const report = await modelStats.buildModelReport({
    entries: [],
    now,
    config: config.loadConfig().config,
    t3Available: false,
  });
  assert.deepEqual(report.providers.direct.map((d) => d.tool), ['claude', 'opencode']);
  assert.equal(report.providers.t3.available, false);
  assert.equal(report.providers.t3.binaryAnswered, false);
  assert.deepEqual(report.providers.t3.providers, []);
});

test('provider health lists t3 providers when the binary answered', async () => {
  const report = await modelStats.buildModelReport({
    entries: [],
    now,
    config: config.loadConfig().config,
    t3Available: true,
    t3BinaryAnswered: true,
    t3Capabilities: {
      drivers: [{ driver: 'codex', models: [{ slug: 'gpt-6.1-sol', name: 'Sol' }] }],
    },
  });
  assert.equal(report.providers.t3.available, true);
  assert.equal(report.providers.t3.binaryAnswered, true);
  assert.equal(report.providers.t3.providers[0].provider, 'codex');
  assert.equal(report.providers.t3.providers[0].models[0].slug, 'gpt-6.1-sol');
  assert.equal(report.providers.t3.providers[0].authenticated, null);
});

test('report has the four documented top-level fields', async () => {
  const report = await modelStats.buildModelReport({ entries: [], now, config: config.loadConfig().config, t3Available: false });
  assert.deepEqual(Object.keys(report).sort(), ['config', 'generatedAt', 'providers', 'stats']);
  assert.equal(report.generatedAt, new Date(now).toISOString());
  assert.ok(report.config.tiers);
  assert.ok(report.config.taskKinds);
  assert.ok(report.config.roles);
  assert.deepEqual(report.config.disabledModels, []);
});

test('GET /agents/api/models requires a session and returns the report with one', async () => {
  const bridge = createModelsBridge({ entries: [], now, t3Available: false });
  const unauth = await bridge.handle({ method: 'GET', pathname: '/agents/api/models', session: null });
  assert.equal(unauth.status, 401);

  const authed = await bridge.handle({ method: 'GET', pathname: '/agents/api/models', session: { sub: 'pio' } });
  assert.equal(authed.status, 200);
  assert.ok(authed.body.stats);
  assert.ok(authed.body.providers.direct.length);
  assert.equal(authed.body.generatedAt, new Date(now).toISOString());
});

test('POST pin and disable routes require a session and write config', async () => {
  const bridge = createModelsBridge({ entries: [], now, t3Available: false });

  const unauth = await bridge.handle({ method: 'POST', pathname: '/agents/api/models/pin', body: { scope: 'tier', key: 'fast', model: 'low-model' }, session: null });
  assert.equal(unauth.status, 401);

  const pin = await bridge.handle({
    method: 'POST',
    pathname: '/agents/api/models/pin',
    body: { scope: 'tier', key: 'fast', model: 'low-model' },
    session: { sub: 'pio' },
  });
  assert.equal(pin.status, 200);
  assert.equal(pin.body.ok, true);
  assert.equal(config.loadConfig().config.models.fast, 'low-model');

  const refused = await bridge.handle({
    method: 'POST',
    pathname: '/agents/api/models/pin',
    body: { scope: 'tier', key: 'fast', model: 'bad-model' },
    session: { sub: 'pio' },
  });
  assert.equal(refused.status, 200);

  const disable = await bridge.handle({
    method: 'POST',
    pathname: '/agents/api/models/disable',
    body: { model: 'low-model', disabled: true },
    session: { sub: 'pio' },
  });
  assert.equal(disable.status, 200);
  assert.deepEqual(disable.body.disabledModels, ['low-model']);
});

test('both write routes surface validation errors with a status', async () => {
  const bridge = createModelsBridge({ entries: [], now, t3Available: false });
  const pin = await bridge.handle({
    method: 'POST',
    pathname: '/agents/api/models/pin',
    body: { scope: 'tier', key: 'nope', model: 'x' },
    session: { sub: 'pio' },
  });
  assert.equal(pin.status, 400);
  assert.equal(pin.body.error.includes('tier'), true);

  const disable = await bridge.handle({
    method: 'POST',
    pathname: '/agents/api/models/disable',
    body: { model: 'x', disabled: 'yes' },
    session: { sub: 'pio' },
  });
  assert.equal(disable.status, 400);
});

test('bridge only claims its three paths', () => {
  const bridge = createModelsBridge({});
  assert.equal(bridge.matches('/agents/api/models'), true);
  assert.equal(bridge.matches('/agents/api/models/pin'), true);
  assert.equal(bridge.matches('/agents/api/models/disable'), true);
  assert.equal(bridge.matches('/agents/api/models/other'), false);
});

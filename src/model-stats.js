'use strict';
// Model and effort routing evidence, in one read/write place.
//
// The orchestration ledger already records, per finished run, which tool, model
// and effort was used and whether it passed on the first try. This module turns
// those rows into per-tuple stats, reads the configured pins and disabled list,
// reports provider health, and offers the two writes the Web models screen
// needs: pin a model to a tier, task kind or role, and toggle the disabled set.
//
// The stats carry counts and averages only. Task text and prompts never appear.
//
// Sources:
//   orchestration.jsonl  the primary evidence, joined by run id
//   summary.json         a pre-aggregated fallback when the ledger is empty
//   config.json          tiers, task kinds, roles and disabledModels
//
// Zero external dependencies. Config writes go through src/config.js, which
// writes atomically with mode 0600.

const fs = require('fs');
const configModule = require('./config');
const ledgerModule = require('./ledger');
const stateDir = require('./state-dir');
const summaryModule = require('./summary');

const SCOPES = ['tier', 'kind', 'role'];
const DIRECT_TOOL_NOTE = 'direct tool';
const MODEL_MAX = 120;
const FALLBACK_MAX = 5;
const REWORK_MAX = 8;

function lazyRequire(specifier) {
  try {
    return require(specifier);
  } catch {
    return null;
  }
}

function round(n, digits) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function reworkOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, value) : 0;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || /^none$/i.test(text)) return 0;
    const n = Number(text);
    return Number.isFinite(n) ? Math.max(0, n) : 1;
  }
  return 0;
}

function outcomeOf(value) {
  if (value === 'accepted') return 'pass';
  if (value === 'abandoned') return 'fail';
  return typeof value === 'string' && value ? value : 'unknown';
}

function text(value, max = MODEL_MAX) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max);
}

function confidenceFor(runs) {
  if (runs >= 10) return 'high';
  if (runs >= 3) return 'medium';
  return 'low';
}

function statKey(tool, model, effort) {
  return `${tool}\u0000${model}\u0000${effort}`;
}

function emptyBucket(tool, model, effort) {
  return {
    tool,
    model,
    effort,
    runs: 0,
    firstTryPass: 0,
    reworkSum: 0,
    costSum: 0,
    costN: 0,
    durationSum: 0,
    durationN: 0,
    lastUsedAt: null,
  };
}

function addRow(bucket, row) {
  bucket.runs++;
  if (row.outcome === 'pass' && row.rework === 0) bucket.firstTryPass++;
  bucket.reworkSum += row.rework;
  if (Number.isFinite(row.cost)) {
    bucket.costSum += row.cost;
    bucket.costN++;
  }
  if (Number.isFinite(row.durationMs)) {
    bucket.durationSum += row.durationMs;
    bucket.durationN++;
  }
  if (row.at && (!bucket.lastUsedAt || row.at > bucket.lastUsedAt)) bucket.lastUsedAt = row.at;
}

// Ledger rows: plugin spawn entries joined to their outcome, plus global
// single-line rows that already carry an outcome. A spawn with no outcome is
// still running and does not count.
function rowsFromEntries(entries) {
  const spawns = new Map();
  const outcomes = new Map();
  const globals = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.event === 'spawn' && entry.runId) {
      spawns.set(entry.runId, entry);
    } else if (entry.event === 'outcome' && entry.runId) {
      if (!outcomes.has(entry.runId)) outcomes.set(entry.runId, entry);
    } else if (!entry.event && typeof entry.outcome === 'string' && entry.outcome) {
      globals.push(entry);
    }
  }

  const rows = [];
  for (const [runId, spawn] of spawns) {
    const outcome = outcomes.get(runId);
    if (!outcome) continue;
    rows.push({
      at: outcome.at || spawn.at || null,
      tool: text(spawn.tool || spawn.recommendedTool, 40) || 'unknown',
      model: text(spawn.model) || 'unknown',
      effort: text(spawn.effort, 12) || 'unknown',
      outcome: outcomeOf(outcome.outcome),
      rework: reworkOf(outcome.rework),
      cost: finiteNumber(outcome.cost),
      durationMs: finiteNumber(outcome.durationMs),
    });
  }
  for (const entry of globals) {
    rows.push({
      at: entry.date || entry.at || entry.ts || null,
      tool: text(entry.tool, 40) || 'unknown',
      model: text(entry.model) || 'unknown',
      effort: text(entry.effort, 12) || 'unknown',
      outcome: outcomeOf(entry.outcome),
      rework: reworkOf(entry.rework),
      cost: finiteNumber(entry.cost_usd !== undefined ? entry.cost_usd : entry.cost),
      durationMs: finiteNumber(entry.durationMs),
    });
  }
  return rows;
}

// summary.json has no tool column, so a summary-only report groups by model and
// effort under the "unknown" tool. This is only used when the ledger is empty.
function rowsFromSummary(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
  const byModel = doc.by_model && typeof doc.by_model === 'object' ? doc.by_model : {};
  const byKindModelEffort = doc.by_kind_model_effort && typeof doc.by_kind_model_effort === 'object'
    ? doc.by_kind_model_effort
    : {};
  const counts = new Map();
  const totals = new Map();

  for (const kinds of Object.values(byKindModelEffort)) {
    if (!kinds || typeof kinds !== 'object') continue;
    for (const [model, efforts] of Object.entries(kinds)) {
      if (!efforts || typeof efforts !== 'object') continue;
      for (const [effort, brief] of Object.entries(efforts)) {
        const count = Number.isFinite(brief && brief.count) ? brief.count : 0;
        if (count <= 0) continue;
        const key = statKey('unknown', model, effort);
        counts.set(key, (counts.get(key) || 0) + count);
      }
    }
  }

  for (const [model, stats] of Object.entries(byModel)) {
    if (!stats || typeof stats !== 'object') continue;
    totals.set(model, stats);
    if (counts.size) continue;
    const count = Number.isFinite(stats.count) ? stats.count : 0;
    if (count > 0) counts.set(statKey('unknown', model, 'unknown'), count);
  }

  const rows = [];
  for (const [key, count] of counts) {
    const [tool, model, effort] = key.split('\u0000');
    const stats = totals.get(model) || {};
    const rate = Number.isFinite(stats.first_try_pass_rate) ? stats.first_try_pass_rate : null;
    const firstTry = rate === null ? 0 : Math.round((rate / 100) * count);
    const cost = Number.isFinite(stats.avg_cost_usd) ? stats.avg_cost_usd : null;
    const duration = Number.isFinite(stats.avg_duration_ms) ? stats.avg_duration_ms : null;
    for (let i = 0; i < count; i++) {
      rows.push({
        at: null,
        tool,
        model,
        effort,
        outcome: i < firstTry ? 'pass' : 'fail',
        rework: i < firstTry ? 0 : (Number.isFinite(stats.avg_rework) ? stats.avg_rework : 0),
        cost,
        durationMs: duration,
      });
    }
  }
  return rows;
}

function readSummaryDoc() {
  const file = summaryModule.summaryPath();
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch {
    return null;
  }
}

function finishBucket(bucket, pinned, disabled) {
  return {
    tool: bucket.tool,
    model: bucket.model,
    effort: bucket.effort,
    runs: bucket.runs,
    firstTryPass: bucket.firstTryPass,
    passRate: bucket.runs ? round((bucket.firstTryPass / bucket.runs) * 100, 1) : null,
    rework: bucket.runs ? round(bucket.reworkSum, 2) : 0,
    avgDurationMs: bucket.durationN ? Math.round(bucket.durationSum / bucket.durationN) : null,
    avgCostUsd: bucket.costN ? round(bucket.costSum / bucket.costN, 4) : null,
    lastUsedAt: bucket.lastUsedAt,
    confidence: confidenceFor(bucket.runs),
    pinned: pinned.has(bucket.model),
    disabled: disabled.has(bucket.model),
  };
}

function finishTotals(bucket) {
  return {
    runs: bucket.runs,
    firstTryPass: bucket.firstTryPass,
    passRate: bucket.runs ? round((bucket.firstTryPass / bucket.runs) * 100, 1) : null,
    rework: bucket.runs ? round(bucket.reworkSum, 2) : 0,
    avgDurationMs: bucket.durationN ? Math.round(bucket.durationSum / bucket.durationN) : null,
    avgCostUsd: bucket.costN ? round(bucket.costSum / bucket.costN, 4) : null,
    lastUsedAt: bucket.lastUsedAt,
  };
}

function configModels(config) {
  const models = new Set();
  const add = (value) => {
    const name = text(value);
    if (name) models.add(name);
  };
  if (config && config.models && typeof config.models === 'object') {
    for (const tier of ['fast', 'balanced', 'reasoning']) add(config.models[tier]);
  }
  if (config && config.taskKinds && typeof config.taskKinds === 'object') {
    for (const kind of Object.values(config.taskKinds)) {
      if (!kind || typeof kind !== 'object') continue;
      add(kind.model);
      if (Array.isArray(kind.fallbacks)) for (const fallback of kind.fallbacks) add(fallback);
    }
  }
  if (config && config.roles && typeof config.roles === 'object') {
    for (const role of Object.values(config.roles)) {
      if (role && typeof role === 'object') add(role.model);
    }
  }
  return models;
}

function pinnedModels(config) {
  const models = new Set();
  if (config && config.models && typeof config.models === 'object') {
    for (const tier of ['fast', 'balanced', 'reasoning']) {
      const name = text(config.models[tier]);
      if (name) models.add(name);
    }
  }
  if (config && config.taskKinds && typeof config.taskKinds === 'object') {
    for (const kind of Object.values(config.taskKinds)) {
      const name = text(kind && kind.model);
      if (name) models.add(name);
    }
  }
  if (config && config.roles && typeof config.roles === 'object') {
    for (const role of Object.values(config.roles)) {
      const name = text(role && role.model);
      if (name) models.add(name);
    }
  }
  return models;
}

// Build the per-tuple stats. `minRuns` filters evidence tuples, but a model
// that is configured and has no runs is always returned so an empty board can
// still show and pin it.
function buildStats(options = {}) {
  const config = options.config || configModule.loadConfig().config;
  const minRuns = Number.isFinite(options.minRuns) && options.minRuns > 0 ? Math.floor(options.minRuns) : 0;
  const entries = Array.isArray(options.entries) ? options.entries : ledgerModule.readEntries();

  const ledgerRows = rowsFromEntries(entries);
  let rows = ledgerRows;
  let summaryRows = [];
  if (ledgerRows.length === 0) {
    const summaryDoc = options.summary !== undefined ? options.summary : readSummaryDoc();
    summaryRows = rowsFromSummary(summaryDoc);
    rows = summaryRows;
  }

  const pinned = pinnedModels(config);
  const disabled = new Set(Array.isArray(config.disabledModels) ? config.disabledModels : []);
  const buckets = new Map();
  const totals = emptyBucket('', '', '');
  const usedModels = new Set();

  for (const row of rows) {
    const key = statKey(row.tool, row.model, row.effort);
    if (!buckets.has(key)) buckets.set(key, emptyBucket(row.tool, row.model, row.effort));
    addRow(buckets.get(key), row);
    addRow(totals, row);
    usedModels.add(row.model);
  }

  const tuples = [];
  for (const bucket of buckets.values()) {
    if (bucket.runs < minRuns) continue;
    tuples.push(finishBucket(bucket, pinned, disabled));
  }

  for (const model of configModels(config)) {
    if (usedModels.has(model)) continue;
    const bucket = emptyBucket('unknown', model, '');
    tuples.push({
      ...finishBucket(bucket, pinned, disabled),
      configured: true,
    });
  }

  tuples.sort((a, b) => b.runs - a.runs
    || a.model.localeCompare(b.model)
    || a.tool.localeCompare(b.tool)
    || a.effort.localeCompare(b.effort));

  return {
    tuples,
    totals: finishTotals(totals),
    minRuns,
    sources: { ledgerRows: ledgerRows.length, summaryRows: summaryRows.length },
  };
}

function viewConfig(config) {
  const tiers = {};
  for (const tier of ['fast', 'balanced', 'reasoning']) {
    tiers[tier] = text(config && config.models && config.models[tier]);
  }
  const taskKinds = {};
  const sourceKinds = (config && config.taskKinds) || {};
  for (const kind of configModule.TASK_KINDS) {
    const entry = sourceKinds[kind] || {};
    taskKinds[kind] = {
      tool: text(entry.tool, 40),
      model: text(entry.model),
      effort: text(entry.effort, 12),
      fallbacks: Array.isArray(entry.fallbacks) ? entry.fallbacks.map((f) => text(f)).filter(Boolean) : [],
    };
  }
  const roles = {};
  const sourceRoles = (config && config.roles) || {};
  for (const role of configModule.ROLES) {
    const entry = sourceRoles[role] || {};
    roles[role] = {
      tool: text(entry.tool, 40),
      model: text(entry.model),
      effort: text(entry.effort, 12),
    };
  }
  return {
    tiers,
    taskKinds,
    roles,
    disabledModels: Array.isArray(config && config.disabledModels)
      ? config.disabledModels.map((m) => text(m)).filter(Boolean)
      : [],
  };
}

function directTools(config) {
  const out = [];
  const push = (tool) => {
    const name = text(tool, 40);
    if (!name) return;
    out.push({
      tool: name,
      kind: 'direct',
      note: DIRECT_TOOL_NOTE,
      authenticated: null,
    });
  };
  for (const tool of (config && config.tools) || []) push(tool);
  for (const tool of (config && config.customTools) || []) push(tool);
  return out;
}

// Provider health. The direct tools are listed unconditionally; T3 providers
// are only listed when the binary answers. A provider in the manifest is not
// necessarily authenticated, so `authenticated` stays null rather than true.
async function providerHealth(options = {}) {
  const config = options.config || configModule.loadConfig().config;
  const direct = directTools(config);
  const t3 = options.t3 !== undefined ? options.t3 : lazyRequire('./t3');
  const out = {
    direct,
    t3: {
      available: false,
      binaryAnswered: false,
      providers: [],
      note: 'T3 providers come from the model manifest; enabled and authenticated are separate steps.',
    },
  };
  if (!t3) return out;

  let available = false;
  try {
    if (typeof options.t3Available === 'boolean') available = options.t3Available;
    else if (typeof options.t3Available === 'function') available = Boolean(options.t3Available());
    else if (typeof t3.isAvailable === 'function') available = Boolean(await t3.isAvailable(options.t3Options || {}));
  } catch {
    available = false;
  }
  out.t3.available = available;
  if (!available) return out;

  try {
    if (typeof options.t3BinaryAnswered === 'boolean') out.t3.binaryAnswered = options.t3BinaryAnswered;
    else if (typeof t3.version === 'function') out.t3.binaryAnswered = Boolean(await t3.version(options.t3Options || {}));
  } catch {
    out.t3.binaryAnswered = false;
  }

  let caps = null;
  try {
    if (typeof options.t3Capabilities === 'function') caps = options.t3Capabilities();
    else if (options.t3Capabilities && typeof options.t3Capabilities === 'object') caps = options.t3Capabilities;
    else if (typeof t3.capabilities === 'function') caps = t3.capabilities(options.t3Options || {});
  } catch {
    caps = null;
  }
  const drivers = caps && Array.isArray(caps.drivers) ? caps.drivers : [];
  for (const driver of drivers) {
    if (!driver || typeof driver.driver !== 'string') continue;
    const models = [];
    for (const model of Array.isArray(driver.models) ? driver.models : []) {
      if (!model || !model.slug) continue;
      models.push({ slug: String(model.slug), name: String(model.name || model.slug) });
    }
    out.t3.providers.push({ provider: driver.driver, models, authenticated: null });
  }
  return out;
}

async function buildModelReport(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const config = options.config || configModule.loadConfig().config;
  const stats = buildStats({ ...options, config });
  const providers = await providerHealth({ ...options, config });
  return {
    stats,
    config: viewConfig(config),
    providers,
    generatedAt: new Date(now).toISOString(),
  };
}

function knownModels(config) {
  const known = new Set(configModels(config));
  if (config && Array.isArray(config.disabledModels)) {
    for (const model of config.disabledModels) {
      const name = text(model);
      if (name) known.add(name);
    }
  }
  const t3 = lazyRequire('./t3');
  if (t3 && typeof t3.capabilities === 'function') {
    let caps = null;
    try {
      caps = t3.capabilities();
    } catch {
      caps = null;
    }
    for (const driver of (caps && Array.isArray(caps.drivers) ? caps.drivers : [])) {
      for (const model of (driver && Array.isArray(driver.models) ? driver.models : [])) {
        if (model && model.slug) known.add(String(model.slug));
      }
    }
  }
  return known;
}

function configApi(options = {}) {
  return options.configModule || configModule;
}

function configView(config) {
  return viewConfig(config);
}

function validateScope(scope, key) {
  if (typeof scope !== 'string' || !SCOPES.includes(scope)) {
    return { ok: false, status: 400, error: 'scope must be tier, kind or role' };
  }
  if (scope === 'tier') {
    if (!['fast', 'balanced', 'reasoning'].includes(key)) {
      return { ok: false, status: 400, error: 'tier must be fast, balanced or reasoning' };
    }
  } else if (scope === 'kind') {
    if (!configModule.TASK_KINDS.includes(key)) {
      return { ok: false, status: 400, error: `unknown task kind: ${key || '(empty)'}` };
    }
  } else if (!configModule.ROLES.includes(key)) {
    return { ok: false, status: 400, error: `unknown role: ${key || '(empty)'}` };
  }
  return { ok: true };
}

function normalizeFallbacks(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (!Array.isArray(raw)) return { ok: false, status: 400, error: 'fallbacks must be an array' };
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, status: 400, error: 'fallbacks must be strings' };
    const name = text(item);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= FALLBACK_MAX) break;
  }
  return { ok: true, value: out };
}

// `POST /agents/api/models/pin`. An empty model clears the pin. A disabled or
// unknown model is allowed only where stated: unknown returns a warning, a
// disabled one needs `force`.
function pinModel(body, options = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'body must be an object' };
  }
  const scope = typeof body.scope === 'string' ? body.scope.trim() : '';
  const key = typeof body.key === 'string' ? body.key.trim() : '';
  const check = validateScope(scope, key);
  if (!check.ok) return check;
  if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
    return { ok: false, status: 400, error: 'model must be a string' };
  }
  const model = text(body.model);
  const fallbacks = normalizeFallbacks(body.fallbacks);
  if (!fallbacks.ok) return fallbacks;

  const api = configApi(options);
  const loaded = api.loadConfig();
  const config = loaded.config;
  const warnings = [];

  if (model && Array.isArray(config.disabledModels) && config.disabledModels.includes(model)) {
    if (body.force !== true) {
      return {
        ok: false,
        status: 409,
        error: `model is disabled: ${model}`,
        hint: 'send force: true to pin it anyway',
      };
    }
    warnings.push(`pinned disabled model ${model}`);
  }
  if (model) {
    const known = knownModels(config);
    if (!known.has(model)) warnings.push(`unknown model ${model}`);
  }

  if (scope === 'tier') {
    if (model) config.models[key] = model;
    else delete config.models[key];
  } else if (scope === 'kind') {
    config.taskKinds[key].model = model;
    if (fallbacks.value !== null) config.taskKinds[key].fallbacks = fallbacks.value;
    if (!model && fallbacks.value === null) config.taskKinds[key].fallbacks = [];
  } else {
    config.roles[key].model = model;
  }

  let saved;
  try {
    saved = api.saveConfig(config);
  } catch (err) {
    return { ok: false, status: 500, error: err && err.message ? err.message : 'config write failed' };
  }
  return {
    ok: true,
    scope,
    key,
    model,
    ...(warnings.length ? { warning: warnings.join('; ') } : {}),
    config: configView(saved.config),
  };
}

// `POST /agents/api/models/disable`. `disabled: true` adds to the set,
// `false` removes it. Anything else is a 400.
function disableModel(body, options = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'body must be an object' };
  }
  if (typeof body.model !== 'string' || !text(body.model)) {
    return { ok: false, status: 400, error: 'model is required' };
  }
  if (typeof body.disabled !== 'boolean') {
    return { ok: false, status: 400, error: 'disabled must be true or false' };
  }
  const model = text(body.model);

  const api = configApi(options);
  const loaded = api.loadConfig();
  const config = loaded.config;
  const set = new Set(Array.isArray(config.disabledModels) ? config.disabledModels : []);
  let warning;
  if (body.disabled) {
    set.add(model);
  } else {
    if (!set.has(model)) warning = `model was not disabled: ${model}`;
    set.delete(model);
  }
  config.disabledModels = [...set];

  let saved;
  try {
    saved = api.saveConfig(config);
  } catch (err) {
    return { ok: false, status: 500, error: err && err.message ? err.message : 'config write failed' };
  }
  return {
    ok: true,
    model,
    disabled: body.disabled,
    ...(warning ? { warning } : {}),
    disabledModels: configView(saved.config).disabledModels,
  };
}

module.exports = {
  SCOPES,
  confidenceFor,
  rowsFromEntries,
  rowsFromSummary,
  buildStats,
  viewConfig,
  providerHealth,
  buildModelReport,
  pinModel,
  disableModel,
  statKey,
};

'use strict';
// Canonical orchestration evidence: ledger row joining, model alias
// normalization, first-try pass definition, and mtime-cached live summary.
//
// Zero external dependencies (Node.js builtins only).

const fs = require('fs');
const stateDir = require('./state-dir');
const config = require('./config');

const TIERS = ['fast', 'balanced', 'reasoning'];
const OUTCOME_ALIASES = { accepted: 'pass', abandoned: 'fail' };
const STAGE_PRECEDENCE = { survived: 4, review: 3, verify: 2, exit: 1 };
// The label ladder: how far a run's outcome has been checked. L0 the worker
// exited, L1 verify ran, L2 a reviewer accepted or rejected it, L3 the merged
// work survived. Rows written before labels existed carry only a stage, so the
// level is read from the stage.
const LABELS = ['L0', 'L1', 'L2', 'L3'];
const LABEL_BY_STAGE = { exit: 'L0', verify: 'L1', review: 'L2', survived: 'L3' };
const STALE_SPAWN_MS = 24 * 60 * 60 * 1000;

const BUILTIN_MODEL_ALIASES = {
  'deepseek-v4.1-flash-1017': 'explabs/deepseek-v4.1-flash-1017',
};

const summaryCache = new Map();

function normalizeModel(model, aliases) {
  if (typeof model !== 'string') return 'unknown';
  const trimmed = model.trim();
  if (!trimmed) return 'unknown';
  if (aliases && typeof aliases === 'object' && Object.prototype.hasOwnProperty.call(aliases, trimmed)) {
    const mapped = aliases[trimmed];
    if (typeof mapped === 'string' && mapped.trim()) return mapped.trim();
  }
  if (Object.prototype.hasOwnProperty.call(BUILTIN_MODEL_ALIASES, trimmed)) {
    return BUILTIN_MODEL_ALIASES[trimmed];
  }
  return trimmed;
}

function isFirstTryPass(row) {
  if (!row || typeof row !== 'object') return false;
  return row.outcome === 'pass' && (Number.isFinite(row.rework) ? row.rework : 0) === 0;
}

function finiteNumber(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function outcomeOf(value) {
  if (typeof value !== 'string' || !value) return 'unknown';
  return OUTCOME_ALIASES[value] || value;
}

function reworkOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, value) : 0;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || /^none$/i.test(text)) return 0;
    const n = Number(text);
    if (Number.isFinite(n)) return Math.max(0, n);
    return 1;
  }
  return 0;
}

function labelOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (LABELS.includes(entry.label)) return entry.label;
  return LABEL_BY_STAGE[entry.stage] || null;
}

function stageRank(stage) {
  if (typeof stage !== 'string') return 0;
  return STAGE_PRECEDENCE[stage] || 0;
}

// The higher rung of the ladder decides a run's outcome.
function outcomeRank(entry) {
  const label = labelOf(entry);
  return label ? LABELS.indexOf(label) + 1 : stageRank(entry && entry.stage);
}

// An attempt is 1 unless a re-dispatch recorded a later one. Old spawn rows
// have no attempt field and read as a first attempt.
function attemptOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

function tierOf(value, effort) {
  if (TIERS.includes(value)) return value;
  return config.TIER_BY_EFFORT[effort] || 'unknown';
}

function normalizeJoinedRow(raw, options = {}) {
  const effort = config.EFFORTS.includes(raw.effort) ? raw.effort : 'unknown';
  const outcome = outcomeOf(raw.outcome);
  const rework = reworkOf(raw.rework);
  const row = {
    runId: raw.runId || null,
    at: raw.at || null,
    kind: raw.kind || 'feature',
    tool: raw.tool || 'unknown',
    model: normalizeModel(raw.model || 'unknown', options.aliases),
    effort,
    tier: tierOf(raw.tier, effort),
    skills: Array.isArray(raw.skills) ? raw.skills : [],
    outcome,
    stage: typeof raw.stage === 'string' && raw.stage ? raw.stage : null,
    label: labelOf(raw),
    attempt: attemptOf(raw.attempt),
    parentRunId: typeof raw.parentRunId === 'string' && raw.parentRunId ? raw.parentRunId : null,
    rework,
    cost: finiteNumber(raw.cost, null),
    durationMs: finiteNumber(raw.durationMs, null),
    explored: raw.explored !== undefined ? raw.explored : null,
    policyVersion: raw.policyVersion !== undefined ? raw.policyVersion : null,
    firstTryPass: false,
  };
  row.firstTryPass = isFirstTryPass(row);
  return row;
}

function rowsFromEntries(entries, options = {}) {
  if (!Array.isArray(entries)) return [];
  const cutoff = Number.isFinite(options.cutoff) ? options.cutoff : null;
  const onWarn = typeof options.onWarn === 'function' ? options.onWarn : null;

  const spawns = new Map();
  const outcomes = new Map();
  const globals = [];

  for (const e of entries) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    if (e.event === 'spawn' && e.runId) {
      spawns.set(e.runId, e);
    } else if (e.event === 'outcome' && e.runId) {
      const existing = outcomes.get(e.runId);
      if (!existing) {
        outcomes.set(e.runId, e);
      } else {
        const nextRank = outcomeRank(e);
        const prevRank = outcomeRank(existing);
        if (nextRank > prevRank || (nextRank === prevRank && nextRank > 0)) {
          outcomes.set(e.runId, e);
        } else if (nextRank === prevRank && onWarn) {
          onWarn(`ignoring duplicate outcome for run ${e.runId}`);
        }
      }
    } else if (!e.event && typeof e.outcome === 'string' && e.outcome) {
      globals.push(e);
    }
  }

  const rows = [];
  for (const [runId, spawn] of spawns) {
    const outcome = outcomes.get(runId);
    // A run nobody labelled says nothing about the model, so it never enters a
    // pass rate. coverageFromEntries() counts it instead.
    if (!outcome) continue;
    const atStr = spawn.at || outcome.at || null;
    if (cutoff !== null) {
      const at = Date.parse(atStr || '');
      if (!Number.isFinite(at) || at < cutoff) continue;
    }
    rows.push(normalizeJoinedRow({
      runId,
      at: atStr,
      kind: spawn.kind,
      tool: spawn.tool,
      model: spawn.model,
      effort: spawn.effort,
      tier: spawn.tier,
      skills: spawn.skills,
      outcome: outcome.outcome,
      stage: outcome.stage,
      label: outcome.label,
      attempt: spawn.attempt,
      parentRunId: spawn.parentRunId,
      rework: outcome.rework,
      cost: finiteNumber(outcome.cost_usd, finiteNumber(outcome.cost, null)),
      durationMs: outcome.durationMs,
      explored: spawn.explored !== undefined ? spawn.explored : outcome.explored,
      policyVersion: spawn.policyVersion !== undefined ? spawn.policyVersion : outcome.policyVersion,
    }, options));
  }

  for (const e of globals) {
    const atStr = e.date || e.at || e.ts || null;
    if (cutoff !== null) {
      const at = Date.parse(atStr || '');
      if (Number.isFinite(at) && at < cutoff) continue;
    }
    rows.push(normalizeJoinedRow({
      runId: e.runId || null,
      at: atStr,
      kind: e.kind,
      tool: e.tool,
      model: e.model,
      effort: e.effort,
      tier: e.tier,
      skills: e.skills,
      outcome: e.outcome,
      stage: e.stage,
      label: e.label,
      attempt: e.attempt,
      parentRunId: e.parentRunId,
      rework: e.rework,
      cost: finiteNumber(e.cost_usd, finiteNumber(e.cost, null)),
      durationMs: e.durationMs,
      explored: e.explored,
      policyVersion: e.policyVersion,
    }, options));
  }

  return rows;
}

function coverageFromEntries(entries, options = {}) {
  if (!Array.isArray(entries)) return { labelled: 0, total: 0, unknown: 0 };
  const cutoff = Number.isFinite(options.cutoff) ? options.cutoff : null;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const staleAfterMs = Number.isFinite(options.staleAfterMs) ? options.staleAfterMs : STALE_SPAWN_MS;

  const spawns = new Map();
  const outcomes = new Map();
  let globalCount = 0;

  for (const e of entries) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    if (e.event === 'spawn' && e.runId) {
      spawns.set(e.runId, e);
    } else if (e.event === 'outcome' && e.runId) {
      if (!outcomes.has(e.runId)) outcomes.set(e.runId, e);
    } else if (!e.event && typeof e.outcome === 'string' && e.outcome) {
      const atStr = e.date || e.at || e.ts || null;
      if (cutoff !== null) {
        const at = Date.parse(atStr || '');
        if (Number.isFinite(at) && at < cutoff) continue;
      }
      globalCount++;
    }
  }

  let labelledSpawns = 0;
  let totalSpawns = 0;
  let unknownSpawns = 0;
  for (const [runId, spawn] of spawns) {
    const outcome = outcomes.get(runId);
    const atStr = spawn.at || (outcome && outcome.at) || null;
    const at = Date.parse(atStr || '');
    if (cutoff !== null) {
      if (!Number.isFinite(at) || at < cutoff) continue;
    }
    totalSpawns++;
    if (outcome) {
      labelledSpawns++;
    } else if (Number.isFinite(at) && (now - at) > staleAfterMs) {
      unknownSpawns++;
    }
  }

  return {
    labelled: labelledSpawns + globalCount,
    total: totalSpawns + globalCount,
    unknown: unknownSpawns,
  };
}

function loadRows(options = {}) {
  const entries = Array.isArray(options.entries)
    ? options.entries
    : require('./ledger').readEntries(options.ledgerPath);
  return rowsFromEntries(entries, options);
}

function round(n, digits) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function newStats() {
  return { count: 0, pass: 0, costSum: 0, costN: 0, durSum: 0, durN: 0, reworkSum: 0 };
}

function addStat(stats, row) {
  stats.count++;
  if (isFirstTryPass(row)) stats.pass++;
  if (Number.isFinite(row.cost)) {
    stats.costSum += row.cost;
    stats.costN++;
  }
  if (Number.isFinite(row.durationMs)) {
    stats.durSum += row.durationMs;
    stats.durN++;
  }
  stats.reworkSum += Number.isFinite(row.rework) ? row.rework : 0;
}

function rate(stats) {
  return stats.count ? round((stats.pass / stats.count) * 100, 1) : null;
}

function finishStats(stats) {
  return {
    count: stats.count,
    first_try_pass_rate: rate(stats),
    avg_cost_usd: stats.costN ? round(stats.costSum / stats.costN, 4) : null,
    avg_duration_ms: stats.durN ? Math.round(stats.durSum / stats.durN) : null,
    avg_rework: stats.count ? round(stats.reworkSum / stats.count, 2) : null,
  };
}

function briefStats(stats) {
  return { count: stats.count, first_try_pass_rate: rate(stats) };
}

function bestModel(byModel) {
  let best = null;
  for (const [model, stats] of Object.entries(byModel)) {
    if (model === 'unknown' || !stats.count) continue;
    const passRate = Number.isFinite(stats.first_try_pass_rate) ? stats.first_try_pass_rate : 0;
    if (!best
      || passRate > best.passRate
      || (passRate === best.passRate && stats.count > best.count)) {
      best = { model, passRate, count: stats.count };
    }
  }
  return best ? best.model : 'unknown';
}

function summarizeRows(rows, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const days = Number.isFinite(options.days) && options.days > 0 ? options.days : 30;
  const total = newStats();
  const byKind = new Map();
  const byEffort = new Map();
  const byTier = new Map();
  const byModel = new Map();
  const byKindModel = new Map();
  const byKindModelEffort = new Map();

  for (const row of rows) {
    addStat(total, row);
    if (!byKind.has(row.kind)) byKind.set(row.kind, newStats());
    addStat(byKind.get(row.kind), row);

    if (!byEffort.has(row.effort)) byEffort.set(row.effort, newStats());
    addStat(byEffort.get(row.effort), row);

    if (!byTier.has(row.tier)) byTier.set(row.tier, newStats());
    addStat(byTier.get(row.tier), row);

    if (!byModel.has(row.model)) byModel.set(row.model, newStats());
    addStat(byModel.get(row.model), row);

    if (!byKindModel.has(row.kind)) byKindModel.set(row.kind, new Map());
    const km = byKindModel.get(row.kind);
    if (!km.has(row.model)) km.set(row.model, newStats());
    addStat(km.get(row.model), row);

    if (!byKindModelEffort.has(row.kind)) byKindModelEffort.set(row.kind, new Map());
    const kme = byKindModelEffort.get(row.kind);
    if (!kme.has(row.model)) kme.set(row.model, new Map());
    const me = kme.get(row.model);
    if (!me.has(row.effort)) me.set(row.effort, newStats());
    addStat(me.get(row.effort), row);
  }

  const outByModel = {};
  for (const [k, v] of byModel) outByModel[k] = finishStats(v);

  const outByKind = {};
  for (const [k, v] of byKind) outByKind[k] = finishStats(v);

  const outByEffort = {};
  for (const [k, v] of byEffort) outByEffort[k] = finishStats(v);

  const outByTier = {};
  for (const [k, v] of byTier) outByTier[k] = finishStats(v);

  const outByKindModel = {};
  for (const [kind, models] of byKindModel) {
    const inner = {};
    for (const [model, st] of models) inner[model] = briefStats(st);
    outByKindModel[kind] = inner;
  }

  const outByKindModelEffort = {};
  for (const [kind, models] of byKindModelEffort) {
    const mOut = {};
    for (const [model, efforts] of models) {
      const eOut = {};
      for (const [effort, st] of efforts) eOut[effort] = briefStats(st);
      mOut[model] = eOut;
    }
    outByKindModelEffort[kind] = mOut;
  }

  return {
    generated_at: new Date(now).toISOString(),
    window_days: days,
    total_runs: total.count,
    first_try_pass_rate: rate(total),
    avg_cost_usd: total.costN ? round(total.costSum / total.costN, 4) : null,
    avg_duration_ms: total.durN ? Math.round(total.durSum / total.durN) : null,
    avg_rework: total.count ? round(total.reworkSum / total.count, 2) : null,
    best_model: bestModel(outByModel),
    by_kind: outByKind,
    by_effort: outByEffort,
    by_tier: outByTier,
    by_model: outByModel,
    by_kind_model: outByKindModel,
    by_kind_model_effort: outByKindModelEffort,
  };
}

function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function loadCachedSummary(options = {}) {
  const sPath = options.summaryPath || stateDir.resolvePath('summary.json', ['ROOSTR_SUMMARY', 'CREW_BOARD_SUMMARY']);
  const lPath = options.ledgerPath || stateDir.resolvePath('orchestration.jsonl', ['ROOSTR_LEDGER', 'CREW_BOARD_LEDGER'], {
    dirEnvNames: stateDir.DIR_ENV_NAMES,
  });
  const sStat = statSafe(sPath);
  const lStat = statSafe(lPath);

  if (sStat && (!lStat || sStat.mtimeMs >= lStat.mtimeMs)) {
    const key = `summary:${sPath}`;
    const cached = summaryCache.get(key);
    if (cached && cached.mtimeMs === sStat.mtimeMs) return cached.data;
    try {
      const data = JSON.parse(fs.readFileSync(sPath, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        summaryCache.set(key, { mtimeMs: sStat.mtimeMs, data });
        return data;
      }
    } catch {
      summaryCache.delete(key);
    }
  }

  if (lStat) {
    const key = `ledger:${lPath}`;
    const cached = summaryCache.get(key);
    if (cached && cached.mtimeMs === lStat.mtimeMs) return cached.data;
    const days = Number.isFinite(options.days) && options.days > 0 ? options.days : 30;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    const rows = loadRows({ ledgerPath: lPath, cutoff, aliases: options.aliases });
    const data = summarizeRows(rows, { now, days });
    summaryCache.set(key, { mtimeMs: lStat.mtimeMs, data });
    return data;
  }

  return null;
}

function clearSummaryCache() {
  summaryCache.clear();
}

module.exports = {
  STALE_SPAWN_MS,
  LABELS,
  labelOf,
  attemptOf,
  normalizeModel,
  isFirstTryPass,
  rowsFromEntries,
  coverageFromEntries,
  loadRows,
  summarizeRows,
  loadCachedSummary,
  clearSummaryCache,
  BUILTIN_MODEL_ALIASES,
};

'use strict';

// Personal board data. Every query behind this module is scoped through
// `user_keys` in the store, so a user only ever sees the keys they claimed.
// The aggregation rules stay here, away from the database, so they are testable
// and a store that returns more rows than asked for cannot widen the page.

const RECENT_LIMIT = 50;

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function money(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function ratio(part, whole) {
  return whole ? Math.round((part / whole) * 10000) / 10000 : 0;
}

// One aggregate row becomes the fixed totals shape the page renders, so junk
// from the driver (numeric strings, nulls) never leaks into a template.
function totalsFrom(raw) {
  const row = raw || {};
  const runs = count(row.runs);
  const firstTryPass = Math.min(runs, count(row.first_try_pass));
  const verifiedRuns = Math.min(runs, count(row.verified_runs));
  return {
    runs,
    firstTryPass,
    passRate: ratio(firstTryPass, runs),
    rework: count(row.rework),
    spendUsd: money(row.spend_usd),
    verifiedShare: ratio(verifiedRuns, runs),
  };
}

function breakdownFrom(raw) {
  const row = raw || {};
  const runs = count(row.runs);
  const firstTryPass = Math.min(runs, count(row.first_try_pass));
  return {
    tool: row.tool,
    model: row.model,
    effort: row.effort,
    runs,
    passRate: ratio(firstTryPass, runs),
    spendUsd: money(row.spend_usd),
    rework: count(row.rework),
  };
}

function durationMs(row) {
  if (row.duration_ms === null || row.duration_ms === undefined) return null;
  const n = Number(row.duration_ms);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function recentFrom(row) {
  return {
    id: row.id,
    at: row.at,
    tool: row.tool,
    model: row.model,
    effort: row.effort,
    outcome: row.outcome,
    durationMs: durationMs(row),
    costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : money(row.cost_usd),
    private: Boolean(row.private),
  };
}

async function load(store, userId) {
  const [rawTotals, rawBreakdown, rawRecent, rawKeys] = await Promise.all([
    store.userTotals(userId),
    store.userBreakdown(userId),
    store.recentContributions(userId, RECENT_LIMIT),
    store.claimedKeys(userId),
  ]);
  return {
    totals: totalsFrom(rawTotals),
    breakdown: (Array.isArray(rawBreakdown) ? rawBreakdown : []).map(breakdownFrom),
    recent: (Array.isArray(rawRecent) ? rawRecent : []).slice(0, RECENT_LIMIT).map(recentFrom),
    keys: Array.isArray(rawKeys) ? rawKeys : [],
  };
}

module.exports = {
  RECENT_LIMIT,
  totalsFrom,
  breakdownFrom,
  recentFrom,
  load,
};

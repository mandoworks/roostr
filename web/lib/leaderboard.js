'use strict';

// Public leaderboard aggregation and ranking. The store returns raw counts; all
// ratios, labels, the provisional split and the order are decided here so the
// rules are testable without a database.

const DEFAULT_MIN_RUNS = 20;
const MAX_MIN_RUNS = 1000000;

// Same thresholds as the local model stats, so a confidence label means the
// same thing on the public page as it does in the TUI.
function confidenceFor(runs) {
  if (runs >= 10) return 'high';
  if (runs >= 3) return 'medium';
  return 'low';
}

function round(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function int(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// One SQL group becomes one renderable row. `minRuns` only labels; the split
// itself happens in `rank`.
function buildRow(raw, minRuns) {
  const runs = int(raw.runs);
  const firstTryPass = Math.min(runs, int(raw.first_try_pass));
  const totalCost = number(raw.total_cost_usd);
  const costRuns = int(raw.cost_runs);
  const verifiedRuns = Math.min(runs, int(raw.verified_runs));
  const anomalyRuns = Math.min(runs, int(raw.anomaly_runs));

  return {
    tool: raw.tool,
    model: raw.model,
    effort: raw.effort,
    runs,
    firstTryPass,
    passRate: runs ? round(firstTryPass / runs, 4) : 0,
    avgCostUsd: costRuns ? round(totalCost / costRuns, 6) : null,
    costPerPass: firstTryPass ? round(totalCost / firstTryPass, 6) : null,
    verifiedShare: runs ? round(verifiedRuns / runs, 3) : 0,
    anomalyRuns,
    lastAt: raw.last_at ? new Date(raw.last_at).toISOString() : null,
    confidence: confidenceFor(runs),
    provisional: runs < minRuns,
  };
}

function compareRows(a, b) {
  if (a.passRate !== b.passRate) return b.passRate - a.passRate;
  const aCost = a.costPerPass === null ? Infinity : a.costPerPass;
  const bCost = b.costPerPass === null ? Infinity : b.costPerPass;
  if (aCost !== bCost) return aCost - bCost;
  if (a.runs !== b.runs) return b.runs - a.runs;
  if (a.model !== b.model) return a.model < b.model ? -1 : 1;
  if (a.tool !== b.tool) return a.tool < b.tool ? -1 : 1;
  return 0;
}

// Provisional rows carry too few runs; they always render after the ranked
// table, never inside it, whatever their pass rate says.
function rank(rawRows, { minRuns = DEFAULT_MIN_RUNS } = {}) {
  const rows = (Array.isArray(rawRows) ? rawRows : []).map((raw) => buildRow(raw, minRuns));
  const ranked = rows.filter((row) => !row.provisional).sort(compareRows);
  const provisional = rows.filter((row) => row.provisional).sort(compareRows);
  ranked.forEach((row, index) => {
    row.rank = index + 1;
  });
  return { rows: ranked, provisional };
}

function cleanParam(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= 120 ? text : null;
}

function parseFilters(searchParams) {
  const source = searchParams || new URLSearchParams();
  const effort = cleanParam(source.get('effort'));
  const tool = cleanParam(source.get('tool'));
  const rawMin = source.get('minRuns');
  let minRuns = DEFAULT_MIN_RUNS;
  if (rawMin !== null && rawMin !== '') {
    const n = Number(rawMin);
    if (Number.isInteger(n) && n >= 0 && n <= MAX_MIN_RUNS) minRuns = n;
  }
  return { effort, tool, minRuns };
}

module.exports = {
  DEFAULT_MIN_RUNS,
  MAX_MIN_RUNS,
  confidenceFor,
  buildRow,
  compareRows,
  rank,
  parseFilters,
};

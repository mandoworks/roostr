'use strict';

// Public leaderboard aggregation and ranking. The store returns raw counts; all
// ratios, labels, the provisional split and the order are decided here so the
// rules are testable without a database.

const { wilsonInterval } = require('./patterns');

const DEFAULT_MIN_RUNS = 20;
const DEFAULT_MIN_INSTALLS = 5;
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

function githubLogins(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((login) => typeof login === 'string' && login))].sort();
}

// A live group and a fold group for the same triple are the same row split in
// two. Adding them is arithmetic-identical to having never folded, which is
// what keeps an all-time rate exact across the retention window.
function emptyGroup(raw) {
  return {
    tool: raw.tool,
    model: raw.model,
    effort: raw.effort,
    runs: 0,
    first_try_pass: 0,
    anomaly_runs: 0,
    cost_runs: 0,
    cost_passes: 0,
    total_cost_usd: 0,
    verified_runs: 0,
    last_at: null,
    github_logins: [],
  };
}

function laterIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return new Date(a).getTime() >= new Date(b).getTime() ? a : b;
}

function addInto(byKey, raw) {
  const key = JSON.stringify([raw.tool, raw.model, raw.effort]);
  const group = byKey.get(key) || emptyGroup(raw);
  group.runs += int(raw.runs);
  group.first_try_pass += int(raw.first_try_pass);
  group.anomaly_runs += int(raw.anomaly_runs);
  group.cost_runs += int(raw.cost_runs);
  group.cost_passes += int(raw.cost_passes);
  group.total_cost_usd += number(raw.total_cost_usd);
  group.verified_runs += int(raw.verified_runs);
  group.last_at = laterIso(group.last_at, raw.last_at || null);
  group.github_logins = githubLogins([...group.github_logins, ...githubLogins(raw.github_logins)]);
  byKey.set(key, group);
}

// Fold rows are folded back into the live groups before any ratio is derived.
// Both sides may carry GitHub logins; the union is deduplicated per group.
function combineWithFolds(rawRows, foldRows) {
  const byKey = new Map();
  for (const raw of Array.isArray(rawRows) ? rawRows : []) addInto(byKey, raw);
  for (const raw of Array.isArray(foldRows) ? foldRows : []) addInto(byKey, raw);
  return [...byKey.values()];
}

// One SQL group becomes one renderable row. `minRuns` only labels; the split
// itself happens in `rank`.
function buildRow(raw, minRuns) {
  const runs = int(raw.runs);
  const firstTryPass = Math.min(runs, int(raw.first_try_pass));
  const totalCost = number(raw.total_cost_usd);
  const costRuns = int(raw.cost_runs);
  let costPasses = Number.isFinite(Number(raw.cost_passes)) ? int(raw.cost_passes) : 0;
  if (!costPasses && runs && costRuns) costPasses = Math.round((firstTryPass * costRuns) / runs);
  const verifiedRuns = Math.min(runs, int(raw.verified_runs));
  const anomalyRuns = Math.min(runs, int(raw.anomaly_runs));
  const interval = wilsonInterval(firstTryPass, runs);

  return {
    tool: raw.tool,
    model: raw.model,
    effort: raw.effort,
    runs,
    firstTryPass,
    passRate: runs ? round(firstTryPass / runs, 4) : 0,
    wilsonLow: interval.low,
    wilsonHigh: interval.high,
    avgCostUsd: costRuns ? round(totalCost / costRuns, 6) : null,
    costPerPass: costPasses ? round(totalCost / costPasses, 6) : null,
    costRuns,
    verifiedShare: runs ? round(verifiedRuns / runs, 3) : 0,
    anomalyRuns,
    githubLogins: githubLogins(raw.github_logins),
    lastAt: raw.last_at ? new Date(raw.last_at).toISOString() : null,
    confidence: confidenceFor(runs),
    provisional: runs < minRuns,
    rank: null,
  };
}

// The Wilson lower bound keeps a small perfect row from jumping a large strong
// one. Cost per pass breaks a tie only when both rows carry a cost; a null cost
// always sorts after a real one, and runs break what is left.
function compareRows(a, b) {
  if (a.wilsonLow !== b.wilsonLow) return b.wilsonLow - a.wilsonLow;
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
function rank(rawRows, { minRuns = DEFAULT_MIN_RUNS, minInstalls = DEFAULT_MIN_INSTALLS, folds = [] } = {}) {
  const eligible = (rawRows || []).filter((raw) => (
    raw.install_count === undefined || raw.install_count === null || int(raw.install_count) >= minInstalls
  ));
  const combined = combineWithFolds(eligible, folds);
  const rows = combined.map((raw) => buildRow(raw, minRuns));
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
  const kind = cleanParam(source.get('kind'));
  // A key handle is the public identity a contributor link carries, so the
  // destination page can name the person that was clicked.
  const handle = cleanParam(source.get('handle'));
  const rawMin = source.get('minRuns');
  let minRuns = DEFAULT_MIN_RUNS;
  if (rawMin !== null && rawMin !== '') {
    const n = Number(rawMin);
    if (Number.isInteger(n) && n >= 0 && n <= MAX_MIN_RUNS) minRuns = n;
  }
  return { kind, effort, tool, minRuns, handle };
}

module.exports = {
  DEFAULT_MIN_RUNS,
  DEFAULT_MIN_INSTALLS,
  MAX_MIN_RUNS,
  confidenceFor,
  buildRow,
  combineWithFolds,
  compareRows,
  rank,
  parseFilters,
};

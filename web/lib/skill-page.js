'use strict';

// Data shaping for one public skill page. The server returns attached-run
// counters per kind plus the same-kind baseline without the skill; every ratio,
// interval, delta and verdict is decided here so the page is testable without
// a database.
//
// Evidence is observational: a run that attaches a skill may also be the kind
// of run that needs it. The page says so and never claims causality.

const patterns = require('./patterns');

const MIN_EVIDENCE = patterns.MIN_SAMPLE;
const MIN_HELP_SAMPLE = 3;
const MIN_BASELINE_SAMPLE = 5;
const MAX_RECENT_RUNS = 50;
const MAX_KINDS = 5;
const MAX_CONTRIBUTORS = 5;
const MAX_SEGMENT = 64;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function int(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function ratio(part, whole) {
  return whole ? Math.round((part / whole) * 10000) / 10000 : 0;
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function cleanName(segment) {
  const text = decodeSegment(segment);
  if (!text) return null;
  const trimmed = text.trim().toLowerCase();
  return NAME_RE.test(trimmed) && trimmed.length <= MAX_SEGMENT ? trimmed : null;
}

function parseSkillPath(pathname) {
  const match = /^\/(?:s|api\/skill)\/([^/]+)$/.exec(String(pathname || ''));
  return match ? cleanName(match[1]) : null;
}

function skillPath(name) {
  return `/s/${encodeURIComponent(name)}`;
}

function apiPath(name) {
  return `/api/skill/${encodeURIComponent(name)}`;
}

function countsFrom(raw) {
  const runs = int(raw && raw.runs);
  const firstTryPass = Math.min(runs, int(raw && raw.first_try_pass));
  const costRuns = Math.min(runs, int(raw && raw.cost_runs));
  return {
    runs,
    firstTryPass,
    passed: Math.min(runs, int(raw && raw.passed)),
    failed: Math.min(runs, int(raw && raw.failed)),
    blocked: Math.max(0, runs - Math.min(runs, int(raw && raw.passed)) - Math.min(runs, int(raw && raw.failed))),
    costRuns,
    totalCost: number(raw && raw.total_cost_usd),
    attachedRead: Math.min(runs, int(raw && raw.attached_read)),
  };
}

function avgCost(counts) {
  return counts.costRuns ? counts.totalCost / counts.costRuns : null;
}

// The baseline for a kind is every public run of that kind minus the attached
// runs, so the two sides never overlap and a row is never its own control.
function kindComparisons(skillRows, baselineRows) {
  const baseline = new Map();
  for (const raw of Array.isArray(baselineRows) ? baselineRows : []) {
    const kind = raw.kind === undefined || raw.kind === null ? '' : String(raw.kind);
    const counts = baseline.get(kind) || { runs: 0, firstTryPass: 0, costRuns: 0, totalCost: 0 };
    counts.runs += int(raw.runs);
    counts.firstTryPass += int(raw.first_try_pass);
    counts.costRuns += int(raw.cost_runs);
    counts.totalCost += number(raw.total_cost_usd);
    baseline.set(kind, counts);
  }

  const rows = [];
  for (const raw of Array.isArray(skillRows) ? skillRows : []) {
    const kind = raw.kind === undefined || raw.kind === null ? '' : String(raw.kind);
    const withSkill = countsFrom(raw);
    const all = baseline.get(kind) || { runs: 0, firstTryPass: 0, costRuns: 0, totalCost: 0 };
    const baseRuns = Math.max(0, all.runs - withSkill.runs);
    const basePass = Math.max(0, all.firstTryPass - withSkill.firstTryPass);
    const baseCostRuns = Math.max(0, all.costRuns - withSkill.costRuns);
    const baseCost = Math.max(0, all.totalCost - withSkill.totalCost);
    const withRate = ratio(withSkill.firstTryPass, withSkill.runs);
    const baselineRate = ratio(basePass, baseRuns);
    const interval = patterns.wilsonInterval(withSkill.firstTryPass, withSkill.runs);
    const baseInterval = patterns.wilsonInterval(basePass, baseRuns);
    const withCost = withSkill.costRuns ? withSkill.totalCost / withSkill.costRuns : null;
    const baseAvgCost = baseCostRuns ? baseCost / baseCostRuns : null;
    rows.push({
      kind: kind || null,
      runs: withSkill.runs,
      firstTryPass: withSkill.firstTryPass,
      passed: withSkill.passed,
      failed: withSkill.failed,
      blocked: withSkill.blocked,
      passRate: withRate,
      wilsonLow: interval.low,
      wilsonHigh: interval.high,
      baselineRuns: baseRuns,
      baselineFirstTryPass: basePass,
      baselineRate,
      baselineLow: baseInterval.low,
      baselineHigh: baseInterval.high,
      delta: baseRuns ? Math.round((withRate - baselineRate) * 10000) / 10000 : null,
      avgCostUsd: withCost === null ? null : Math.round(withCost * 1e6) / 1e6,
      baselineAvgCostUsd: baseAvgCost === null ? null : Math.round(baseAvgCost * 1e6) / 1e6,
      costDelta:
        withCost !== null && baseAvgCost !== null ? Math.round((withCost - baseAvgCost) * 1e6) / 1e6 : null,
      attachedRead: withSkill.attachedRead,
      provisional: withSkill.runs < patterns.MIN_SAMPLE,
    });
  }
  return rows;
}

// A single honest delta is the with-run-weighted mean of the per-kind deltas,
// not a pooled rate that would let an easy kind's volume dominate.
function weightedDelta(rows, field) {
  let weighted = 0;
  let weight = 0;
  for (const row of rows) {
    if (row[field] === null) continue;
    weighted += row[field] * row.runs;
    weight += row.runs;
  }
  return weight ? Math.round((weighted / weight) * 10000) / 10000 : null;
}

function totalsFrom(raw, rows) {
  const counts = countsFrom(raw);
  const interval = patterns.wilsonInterval(counts.firstTryPass, counts.runs);
  return {
    uses: counts.runs,
    firstTryPass: counts.firstTryPass,
    passed: counts.passed,
    failed: counts.failed,
    blocked: counts.blocked,
    passRate: ratio(counts.firstTryPass, counts.runs),
    wilsonLow: interval.low,
    wilsonHigh: interval.high,
    compliance: counts.runs ? Math.round((counts.attachedRead / counts.runs) * 10000) / 10000 : 0,
    reads: counts.attachedRead,
    passDelta: weightedDelta(rows, 'delta'),
    costDelta: weightedDelta(rows, 'costDelta'),
    costRuns: counts.costRuns,
    totalCost: counts.totalCost,
    lastAt: raw && raw.last_at ? new Date(raw.last_at).toISOString() : null,
  };
}

function kindLabel(kind) {
  return kind === null || kind === '' ? '(no kind)' : kind;
}

function rankedKinds(rows) {
  const sufficient = rows.filter((row) => row.runs >= MIN_EVIDENCE).sort((a, b) => b.runs - a.runs);
  const provisional = rows.filter((row) => row.runs < MIN_EVIDENCE).sort((a, b) => b.runs - a.runs);
  return [...sufficient, ...provisional];
}

function helpfulKinds(rows) {
  return rows
    .filter(
      (row) =>
        row.delta !== null &&
        row.delta > 0 &&
        row.runs >= MIN_HELP_SAMPLE &&
        row.baselineRuns >= MIN_BASELINE_SAMPLE
    )
    .sort((a, b) => b.delta - a.delta || b.runs - a.runs)
    .slice(0, MAX_KINDS);
}

function recentRows(rawRows) {
  return (Array.isArray(rawRows) ? rawRows.slice(0, MAX_RECENT_RUNS) : []).map((raw) => ({
    id: raw.id,
    at: raw.at ? new Date(raw.at).toISOString() : null,
    taskLabel: raw.task_label ? String(raw.task_label) : null,
    tool: raw.tool,
    model: raw.model,
    kind: raw.kind === undefined ? null : raw.kind,
    effort: raw.effort,
    outcome: raw.outcome,
    durationMs: raw.duration_ms === null || raw.duration_ms === undefined ? null : Number(raw.duration_ms),
    costUsd: raw.cost_usd === null || raw.cost_usd === undefined ? null : number(raw.cost_usd),
    anomaly: Boolean(raw.anomaly),
    read: raw.read === true,
    signed: Boolean(raw.verified),
    handle: raw.handle || null,
  }));
}

function contributorsFrom(rawRows) {
  const seen = new Set();
  const rows = [];
  for (const raw of Array.isArray(rawRows) ? rawRows : []) {
    const handle = raw.handle ? String(raw.handle) : null;
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    rows.push({ handle, runs: int(raw.runs) });
  }
  rows.sort((a, b) => (a.runs === b.runs ? (a.handle < b.handle ? -1 : 1) : b.runs - a.runs));
  return { count: rows.length, top: rows.slice(0, MAX_CONTRIBUTORS) };
}

function buildSkillPage({
  name,
  totals = {},
  kinds = [],
  baselines = [],
  recent = [],
  contributors = [],
  minRuns = MIN_EVIDENCE,
  generatedAt = new Date().toISOString(),
} = {}) {
  const comparisons = kindComparisons(kinds, baselines);
  const totalsRow = totalsFrom(totals, comparisons);
  const state = totalsRow.uses === 0 ? 'no-evidence' : totalsRow.uses < minRuns ? 'provisional' : 'evidence';
  return {
    name,
    path: skillPath(name),
    apiPath: apiPath(name),
    minRuns,
    generatedAt,
    state,
    provisional: state === 'provisional',
    totals: totalsRow,
    kinds: rankedKinds(comparisons),
    helps: helpfulKinds(comparisons),
    recent: recentRows(recent),
    contributors: contributorsFrom(contributors),
  };
}

// A known name with only private or no attached rows still renders, as the
// explicit no-evidence state. An unknown name is null and the route is a 404.
async function load(store, name, { minRuns = MIN_EVIDENCE, nowMs = Date.now() } = {}) {
  if (store.skillKnown && !(await store.skillKnown(name))) return null;
  const [totals, kindsRows, recent, contributors] = await Promise.all([
    store.skillTotals(name),
    store.skillKinds(name),
    store.skillRecent ? store.skillRecent(name, MAX_RECENT_RUNS) : [],
    store.skillContributors ? store.skillContributors(name) : [],
  ]);
  let baseline = [];
  const kindNames = (Array.isArray(kindsRows) ? kindsRows : [])
    .map((row) => (row.kind === undefined || row.kind === null ? '' : String(row.kind)));
  if (kindNames.length && store.skillBaselines) baseline = await store.skillBaselines(kindNames);
  const kinds = Array.isArray(kindsRows) ? kindsRows.map((row) => ({ ...row })) : [];
  return buildSkillPage({
    name,
    totals,
    kinds,
    baselines: Array.isArray(baseline) ? baseline : [],
    recent,
    contributors,
    minRuns,
    generatedAt: new Date(nowMs).toISOString(),
  });
}

function indexFrom(rawRows) {
  const rows = [];
  for (const raw of Array.isArray(rawRows) ? rawRows : []) {
    const name = raw && raw.name ? String(raw.name) : '';
    if (!NAME_RE.test(name)) continue;
    const uses = int(raw.uses);
    const reads = Math.min(uses, int(raw.reads));
    rows.push({
      name,
      uses,
      reads,
      compliance: uses ? Math.round((reads / uses) * 10000) / 10000 : 0,
      lastAt: raw.last_at ? new Date(raw.last_at).toISOString() : null,
    });
  }
  return rows.sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
}

module.exports = {
  MIN_EVIDENCE,
  MIN_HELP_SAMPLE,
  MIN_BASELINE_SAMPLE,
  MAX_RECENT_RUNS,
  parseSkillPath,
  skillPath,
  apiPath,
  countsFrom,
  kindComparisons,
  buildSkillPage,
  indexFrom,
  load,
};

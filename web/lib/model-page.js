'use strict';

// Data shaping for one public model page. The store supplies raw counters per
// (effort, kind) bucket plus the recent runs, weeks and contributors; every
// ratio, interval, provisional split and rank comes from patterns.js so the
// page agrees with /api/patterns on the same filter.
//
// The effort table and the kind table are ranked independently and never
// mixed: an effort row sums all kinds, a kind row sums all efforts.

const patterns = require('./patterns');

const MAX_RECENT_RUNS = 50;
const TREND_WEEKS = 12;
const MAX_CONTRIBUTORS = 5;
const MAX_SEGMENT = 120;

function int(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function cleanSegment(segment) {
  const text = decodeSegment(segment);
  if (!text) return null;
  const trimmed = text.trim();
  return trimmed && trimmed.length <= MAX_SEGMENT ? trimmed : null;
}

// `/m/<tool>/<model>` and `/api/model/<tool>/<model>` decode both segments. A
// slash inside a name travels as %2F, so each segment is one path component.
function parseModelPath(pathname) {
  const match = /^\/(?:m|api\/model)\/([^/]+)\/([^/]+)$/.exec(String(pathname || ''));
  if (!match) return null;
  const tool = cleanSegment(match[1]);
  const model = cleanSegment(match[2]);
  if (!tool || !model) return null;
  return { tool, model };
}

function modelPath(tool, model) {
  return `/m/${encodeURIComponent(tool)}/${encodeURIComponent(model)}`;
}

function apiPath(tool, model) {
  return `/api/model/${encodeURIComponent(tool)}/${encodeURIComponent(model)}`;
}

function addCount(map, key, field, value) {
  const entry = map.get(key) || { passed: 0, failed: 0, blocked: 0 };
  entry[field] += value;
  map.set(key, entry);
}

function countsFor(map, key) {
  return map.get(key) || { passed: 0, failed: 0, blocked: 0 };
}

// A bucket's own sample stays the denominator. Passed/failed/blocked are the
// raw outcome counts, so the table can show integers beside the rate and the
// three always add up to `runs`.
function withCounts(bucket, counts) {
  const runs = int(bucket.runs);
  const passed = Math.min(runs, int(counts.passed));
  const failed = Math.min(runs - passed, int(counts.failed));
  const blocked = Math.max(0, runs - passed - failed);
  return { ...bucket, runs, passed, failed, blocked };
}

function effortRows(rawRows, minRuns) {
  const counts = new Map();
  const flattened = [];
  for (const raw of rawRows) {
    const runs = int(raw.runs);
    const passed = Math.min(runs, int(raw.passed));
    const failed = Math.min(runs - passed, int(raw.failed));
    const blocked = Math.max(0, runs - passed - failed);
    addCount(counts, raw.effort, 'passed', passed);
    addCount(counts, raw.effort, 'failed', failed);
    addCount(counts, raw.effort, 'blocked', blocked);
    flattened.push({ ...raw, kind: null });
  }
  return patterns
    .rankBuckets(flattened, { minRuns })
    .buckets.map((bucket) => withCounts(bucket, countsFor(counts, bucket.effort)));
}

function kindRows(rawRows, minRuns) {
  const counts = new Map();
  const flattened = [];
  for (const raw of rawRows) {
    const key = raw.kind === undefined ? null : raw.kind;
    const runs = int(raw.runs);
    const passed = Math.min(runs, int(raw.passed));
    const failed = Math.min(runs - passed, int(raw.failed));
    const blocked = Math.max(0, runs - passed - failed);
    addCount(counts, key, 'passed', passed);
    addCount(counts, key, 'failed', failed);
    addCount(counts, key, 'blocked', blocked);
    flattened.push({ ...raw, effort: '*' });
  }
  return patterns
    .rankBuckets(flattened, { minRuns })
    .buckets.map((bucket) => withCounts(bucket, countsFor(counts, bucket.kind)));
}

function totalsFrom(rawRows) {
  let runs = 0;
  let firstTryPass = 0;
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  let anomalyRuns = 0;
  let verifiedRuns = 0;
  let unknownToolRuns = 0;
  let noCostRuns = 0;
  let lastSeen = null;
  for (const raw of rawRows) {
    const rowRuns = int(raw.runs);
    const rowPass = Math.min(rowRuns, int(raw.first_try_pass));
    const costRuns = Math.min(rowRuns, int(raw.cost_runs));
    runs += rowRuns;
    firstTryPass += rowPass;
    passed += Math.min(rowRuns, int(raw.passed));
    failed += Math.min(rowRuns, int(raw.failed));
    blocked += Math.max(0, rowRuns - Math.min(rowRuns, int(raw.passed)) - Math.min(rowRuns, int(raw.failed)));
    anomalyRuns += Math.min(rowRuns, int(raw.anomaly_runs));
    verifiedRuns += Math.min(rowRuns, int(raw.verified_runs));
    if (raw.tool === 'unknown') unknownToolRuns += rowRuns;
    noCostRuns += rowRuns - costRuns;
    if (raw.last_at) {
      const at = new Date(raw.last_at).toISOString();
      if (!lastSeen || at > lastSeen) lastSeen = at;
    }
  }
  const interval = patterns.wilsonInterval(firstTryPass, runs);
  return {
    runs,
    firstTryPass,
    passed,
    failed,
    blocked,
    passRate: runs ? Math.round((firstTryPass / runs) * 10000) / 10000 : 0,
    wilsonLow: interval.low,
    wilsonHigh: interval.high,
    verifiedRuns,
    verifiedShare: runs ? Math.round((verifiedRuns / runs) * 1000) / 1000 : 0,
    anomalyRuns,
    unknownToolRuns,
    noCostRuns,
    lastSeen,
  };
}

function isoWeekStart(date) {
  const d = new Date(date);
  if (!Number.isFinite(d.getTime())) return null;
  const day = d.getUTCDay();
  const shift = day === 0 ? 6 : day - 1;
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - shift);
  return new Date(start).toISOString().slice(0, 10);
}

function weekKey(value) {
  return isoWeekStart(value);
}

// The series is always exactly twelve weeks, oldest first, ending with the
// week that contains `nowMs`. A week with no run keeps a zero bar so a quiet
// stretch is visible instead of collapsing the axis.
function buildWeeks(weekRows, nowMs) {
  const byWeek = new Map();
  for (const raw of Array.isArray(weekRows) ? weekRows : []) {
    const key = weekKey(raw.week_start);
    if (!key) continue;
    byWeek.set(key, { runs: int(raw.runs), firstTryPass: Math.min(int(raw.runs), int(raw.first_try_pass)) });
  }
  const end = isoWeekStart(nowMs);
  const series = [];
  if (!end) return series;
  const endMs = Date.parse(`${end}T00:00:00.000Z`);
  for (let offset = TREND_WEEKS - 1; offset >= 0; offset -= 1) {
    const key = new Date(endMs - offset * 7 * 86400000).toISOString().slice(0, 10);
    const bucket = byWeek.get(key) || { runs: 0, firstTryPass: 0 };
    series.push({
      week: key,
      runs: bucket.runs,
      firstTryPass: bucket.firstTryPass,
      passRate: bucket.runs ? Math.round((bucket.firstTryPass / bucket.runs) * 10000) / 10000 : 0,
    });
  }
  return series;
}

function recentRows(rawRows) {
  const list = Array.isArray(rawRows) ? rawRows.slice(0, MAX_RECENT_RUNS) : [];
  return list.map((raw) => ({
    id: raw.id,
    at: raw.at ? new Date(raw.at).toISOString() : null,
    taskLabel: raw.task_label ? String(raw.task_label) : null,
    kind: raw.kind === undefined ? null : raw.kind,
    effort: raw.effort,
    outcome: raw.outcome,
    durationMs: raw.duration_ms === null || raw.duration_ms === undefined ? null : Number(raw.duration_ms),
    costUsd: raw.cost_usd === null || raw.cost_usd === undefined ? null : number(raw.cost_usd),
    anomaly: Boolean(raw.anomaly),
    signed: Boolean(raw.verified),
    handle: raw.handle || null,
  }));
}

function contributorsFrom(rawRows) {
  const list = Array.isArray(rawRows) ? rawRows : [];
  const seen = new Set();
  const rows = [];
  for (const raw of list) {
    const handle = raw.handle ? String(raw.handle) : null;
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    rows.push({ handle, runs: int(raw.runs) });
  }
  rows.sort((a, b) => (a.runs === b.runs ? (a.handle < b.handle ? -1 : 1) : b.runs - a.runs));
  return { count: rows.length, top: rows.slice(0, MAX_CONTRIBUTORS) };
}

// Pure shaping, so the whole page can be asserted from fixtures without a
// database. `model` is also the page identity.
function buildModelPage({
  tool,
  model,
  patternRows = [],
  recent = [],
  weeks = [],
  contributors = [],
  minRuns = patterns.MIN_SAMPLE,
  generatedAt = new Date().toISOString(),
  nowMs = Date.now(),
} = {}) {
  const rows = Array.isArray(patternRows) ? patternRows : [];
  const totals = totalsFrom(rows);
  return {
    tool,
    model,
    path: modelPath(tool, model),
    apiPath: apiPath(tool, model),
    minRuns,
    generatedAt,
    totals,
    efforts: effortRows(rows, minRuns),
    kinds: kindRows(rows, minRuns),
    recent: recentRows(recent),
    weeks: buildWeeks(weeks, nowMs),
    contributors: contributorsFrom(contributors),
  };
}

// Returns null when the pair has no public run, which the route turns into a
// 404. The four reads are independent and share one round trip.
async function load(store, tool, model, { minRuns = patterns.MIN_SAMPLE, nowMs = Date.now() } = {}) {
  const [patternRows, recent, weeks, contributors] = await Promise.all([
    store.modelPatterns(tool, model),
    store.modelRecent ? store.modelRecent(tool, model, MAX_RECENT_RUNS) : [],
    store.modelWeeks ? store.modelWeeks(tool, model, TREND_WEEKS, new Date(nowMs).toISOString()) : [],
    store.modelContributors ? store.modelContributors(tool, model) : [],
  ]);
  if (!Array.isArray(patternRows) || patternRows.length === 0) return null;
  return buildModelPage({
    tool,
    model,
    patternRows,
    recent,
    weeks,
    contributors,
    minRuns,
    nowMs,
    generatedAt: new Date(nowMs).toISOString(),
  });
}

module.exports = {
  MIN_SAMPLE: patterns.MIN_SAMPLE,
  MAX_RECENT_RUNS,
  TREND_WEEKS,
  MAX_CONTRIBUTORS,
  MAX_SEGMENT,
  parseModelPath,
  modelPath,
  apiPath,
  buildWeeks,
  totalsFrom,
  effortRows,
  kindRows,
  recentRows,
  contributorsFrom,
  buildModelPage,
  load,
};

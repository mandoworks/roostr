'use strict';

// Interval-bounded pattern analysis over the public rows. The store returns
// raw counters per (tool, model, effort, kind) bucket; every ratio, interval,
// order and sentence is decided here so the rules are testable without a
// database.
//
// A bucket is never mixed across effort or kind. `runs` is always the bucket's
// own sample, and ranking uses the Wilson lower bound rather than the raw pass
// rate, so a 2/2 bucket cannot jump ahead of a 180/200 bucket.

const MIN_SAMPLE = 20;
const MAX_MIN_RUNS = 1000000;
const Z_95 = 1.96;

// Same confidence thresholds as the local model stats and the leaderboard, so
// a label means the same thing everywhere.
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

function maybeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Two-sided 95% Wilson score interval for a binomial proportion. The sample is
// the denominator, so n = 0 widens to the whole unit range.
function wilsonInterval(passes, runs, z = Z_95) {
  const n = int(runs);
  const k = Math.min(n, int(passes));
  if (n === 0) return { low: 0, high: 1 };
  const p = k / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return {
    low: round(Math.max(0, center - half), 4),
    high: round(Math.min(1, center + half), 4),
  };
}

// The interval is a half-width on either side of the raw rate. Both sides are
// clamped and rounded the same way as the interval itself.
function wilsonLow(passes, runs) {
  return wilsonInterval(passes, runs).low;
}

function wilsonHigh(passes, runs) {
  return wilsonInterval(passes, runs).high;
}

// A bucket's trend compares its later half of rows by time with its earlier
// half. Under one row on either side the direction is unknown rather than
// flat. A five-point move is called up or down; anything smaller is flat.
function trendFor(raw) {
  const recentRuns = int(raw.recent_runs);
  const priorRuns = int(raw.prior_runs);
  if (recentRuns === 0 || priorRuns === 0) {
    return { direction: 'unknown', delta: null, recentRuns, priorRuns };
  }
  const recentRate = Math.min(recentRuns, int(raw.recent_first_try_pass)) / recentRuns;
  const priorRate = Math.min(priorRuns, int(raw.prior_first_try_pass)) / priorRuns;
  const delta = round(recentRate - priorRate, 4);
  const direction = delta >= 0.05 ? 'up' : delta <= -0.05 ? 'down' : 'flat';
  return { direction, delta, recentRuns, priorRuns };
}

// One SQL group becomes one renderable bucket. `minRuns` only labels; the
// provisional split itself happens in `rankBuckets`.
function buildBucket(raw, minRuns) {
  const runs = int(raw.runs);
  const firstTryPass = Math.min(runs, int(raw.first_try_pass));
  const passed = Math.min(runs, int(raw.passed));
  const failed = Math.min(runs - passed, int(raw.failed));
  const blocked = Math.max(0, runs - passed - failed);
  const totalCost = number(raw.total_cost_usd);
  const costRuns = int(raw.cost_runs);
  const anomalyRuns = Math.min(runs, int(raw.anomaly_runs));
  const interval = wilsonInterval(firstTryPass, runs);
  const medianDuration = maybeNumber(raw.median_duration_ms);

  return {
    tool: raw.tool,
    model: raw.model,
    effort: raw.effort,
    kind: raw.kind === undefined ? null : raw.kind,
    runs,
    firstTryPass,
    passed,
    failed,
    blocked,
    passRate: runs ? round(firstTryPass / runs, 4) : 0,
    wilsonLow: interval.low,
    wilsonHigh: interval.high,
    avgCostUsd: costRuns ? round(totalCost / costRuns, 6) : null,
    costPerPass: firstTryPass && costRuns ? round(totalCost / firstTryPass, 6) : null,
    medianDurationMs: medianDuration === null ? null : Math.round(medianDuration),
    anomalyRuns,
    trend: trendFor(raw),
    confidence: confidenceFor(runs),
    provisional: runs < minRuns,
    rank: null,
  };
}

function compareBuckets(a, b) {
  if (a.wilsonLow !== b.wilsonLow) return b.wilsonLow - a.wilsonLow;
  const aCost = a.costPerPass === null ? Infinity : a.costPerPass;
  const bCost = b.costPerPass === null ? Infinity : b.costPerPass;
  if (aCost !== bCost) return aCost - bCost;
  if (a.runs !== b.runs) return b.runs - a.runs;
  if (a.kind !== b.kind) {
    if (a.kind === null) return 1;
    if (b.kind === null) return -1;
    return a.kind < b.kind ? -1 : 1;
  }
  if (a.model !== b.model) return a.model < b.model ? -1 : 1;
  if (a.tool !== b.tool) return a.tool < b.tool ? -1 : 1;
  if (a.effort !== b.effort) return a.effort < b.effort ? -1 : 1;
  return 0;
}

// The SQL already groups, but a caller may hand in more than one raw row for
// the same bucket. Adding the counters here keeps the bucket key exact and
// makes the pure helper usable on ungrouped fixtures. Medians have no additive
// form, so a duplicate bucket contributes a run-weighted mean of its medians.
function combineRows(rawRows) {
  const byKey = new Map();
  for (const raw of Array.isArray(rawRows) ? rawRows : []) {
    const key = JSON.stringify([raw.tool, raw.model, raw.effort, raw.kind === undefined ? null : raw.kind]);
    const group = byKey.get(key);
    if (!group) {
      byKey.set(key, {
        tool: raw.tool,
        model: raw.model,
        effort: raw.effort,
        kind: raw.kind === undefined ? null : raw.kind,
        runs: int(raw.runs),
        first_try_pass: int(raw.first_try_pass),
        passed: int(raw.passed),
        failed: int(raw.failed),
        blocked: int(raw.blocked),
        anomaly_runs: int(raw.anomaly_runs),
        cost_runs: int(raw.cost_runs),
        total_cost_usd: number(raw.total_cost_usd),
        durationWeighted: number(raw.median_duration_ms) * int(raw.runs),
        durationRuns: maybeNumber(raw.median_duration_ms) === null ? 0 : int(raw.runs),
        prior_runs: int(raw.prior_runs),
        prior_first_try_pass: int(raw.prior_first_try_pass),
        recent_runs: int(raw.recent_runs),
        recent_first_try_pass: int(raw.recent_first_try_pass),
      });
      continue;
    }
    group.runs += int(raw.runs);
    group.first_try_pass += int(raw.first_try_pass);
    group.passed += int(raw.passed);
    group.failed += int(raw.failed);
    group.blocked += int(raw.blocked);
    group.anomaly_runs += int(raw.anomaly_runs);
    group.cost_runs += int(raw.cost_runs);
    group.total_cost_usd += number(raw.total_cost_usd);
    const median = maybeNumber(raw.median_duration_ms);
    if (median !== null) {
      group.durationWeighted += median * int(raw.runs);
      group.durationRuns += int(raw.runs);
    }
    group.prior_runs += int(raw.prior_runs);
    group.prior_first_try_pass += int(raw.prior_first_try_pass);
    group.recent_runs += int(raw.recent_runs);
    group.recent_first_try_pass += int(raw.recent_first_try_pass);
  }
  return [...byKey.values()].map((group) => ({
    ...group,
    median_duration_ms: group.durationRuns ? group.durationWeighted / group.durationRuns : null,
  }));
}

// Sufficient buckets are ranked first and receive a zero-based positional
// index. Provisional buckets always follow them and keep `rank: null`.
function rankBuckets(rawRows, { minRuns = MIN_SAMPLE } = {}) {
  const buckets = combineRows(rawRows).map((raw) => buildBucket(raw, minRuns));
  const sufficient = buckets.filter((bucket) => !bucket.provisional).sort(compareBuckets);
  const provisional = buckets.filter((bucket) => bucket.provisional).sort(compareBuckets);
  sufficient.forEach((bucket, index) => {
    bucket.rank = index;
  });
  return {
    buckets: [...sufficient, ...provisional],
    sufficient,
    provisional,
  };
}

// How many distinct kinds reach the sample per model. Null kinds are listed
// but do not count as a kind, so a model with only an unlabelled bucket reads
// as zero and a one-kind wonder is visible.
function kindCoverage(rawRows, minRuns = MIN_SAMPLE) {
  const rows = Array.isArray(rawRows) ? rawRows : [];
  const byModel = new Map();
  for (const raw of rows) {
    const key = JSON.stringify([raw.tool, raw.model]);
    const entry = byModel.get(key) || { tool: raw.tool, model: raw.model, kinds: [] };
    const kind = raw.kind === undefined ? null : raw.kind;
    if (!entry.kinds.some((item) => item.kind === kind)) {
      entry.kinds.push({ kind, runs: 0, sufficient: false });
    }
    const item = entry.kinds.find((candidate) => candidate.kind === kind);
    item.runs += int(raw.runs);
    item.sufficient = item.sufficient || item.runs >= minRuns;
    byModel.set(key, entry);
  }
  return [...byModel.values()]
    .map((entry) => ({
      tool: entry.tool,
      model: entry.model,
      sufficientKinds: entry.kinds.filter((item) => item.kind !== null && item.sufficient).length,
      totalKinds: entry.kinds.length,
      kinds: entry.kinds.sort((a, b) => {
        if (a.kind === b.kind) return 0;
        if (a.kind === null) return 1;
        if (b.kind === null) return -1;
        return a.kind < b.kind ? -1 : 1;
      }),
    }))
    .sort((a, b) => (a.model === b.model ? (a.tool < b.tool ? -1 : 1) : a.model < b.model ? -1 : 1));
}

function label(bucket) {
  const kind = bucket.kind === null || bucket.kind === '' ? '(no kind)' : bucket.kind;
  return `${bucket.tool} / ${bucket.model} / ${bucket.effort} / ${kind}`;
}

function intervalText(bucket) {
  return `${bucket.wilsonLow.toFixed(4)}-${bucket.wilsonHigh.toFixed(4)}`;
}

function sampleText(bucket) {
  return `${bucket.firstTryPass} of ${bucket.runs} first-try passes (n=${bucket.runs}, 95% interval ${intervalText(bucket)})`;
}

// At most five factual sentences: the best lower bound, the cheapest
// sufficient cost per pass, the worst lower bound, an overlap warning when the
// top two intervals overlap, and the explicit insufficient set. Everything
// names its sample and interval. No advice.
function buildInsights(buckets, minRuns = MIN_SAMPLE) {
  const list = Array.isArray(buckets) ? buckets : [];
  const sufficient = list.filter((bucket) => !bucket.provisional).sort(compareBuckets);
  const provisional = list.filter((bucket) => bucket.provisional);
  const sentences = [];

  if (sufficient.length === 0) {
    sentences.push(`No bucket reaches the ${minRuns}-run sample, so there is no ranked best, cheapest or worst bucket.`);
  } else {
    const best = sufficient[0];
    const worst = sufficient[sufficient.length - 1];
    const cheapest = sufficient
      .filter((bucket) => bucket.costPerPass !== null)
      .sort((a, b) => a.costPerPass - b.costPerPass || compareBuckets(a, b))[0];

    const roleParts = [];
    if (cheapest === best) roleParts.push('cheapest');
    if (worst === best) roleParts.push('worst');
    const roleText = roleParts.length
      ? `; it is also the ${roleParts.join(' and ')} sufficient bucket`
      : '';
    sentences.push(
      `${label(best)} has the highest Wilson lower bound: ${sampleText(best)}${roleText}.`
    );

    if (best !== cheapest) {
      if (cheapest) {
        sentences.push(
          `The cheapest sufficient bucket is ${label(cheapest)} at $${cheapest.costPerPass} per first-try pass: ${sampleText(
            cheapest
          )}.`
        );
      } else {
        sentences.push('No sufficient bucket has a cost per pass, so there is no cheapest bucket to name.');
      }
    }

    if (worst !== best) {
      sentences.push(`${label(worst)} has the lowest Wilson lower bound: ${sampleText(worst)}.`);
    }

    const runnerUp = sufficient[1];
    if (runnerUp && best.wilsonLow <= runnerUp.wilsonHigh && runnerUp.wilsonLow <= best.wilsonHigh) {
      sentences.push(
        `The first two intervals overlap (${intervalText(best)} for n=${best.runs} and ${intervalText(runnerUp)} for n=${
          runnerUp.runs
        }), so their order is not decisive.`
      );
    }
  }

  if (provisional.length === 0) {
    sentences.push(`Insufficient data (under ${minRuns} runs): none.`);
  } else {
    const items = provisional
      .map((bucket) => `${label(bucket)} (n=${bucket.runs}, 95% interval ${intervalText(bucket)})`)
      .join('; ');
    sentences.push(`Insufficient data (under ${minRuns} runs): ${items}.`);
  }

  return sentences.slice(0, 5);
}

function cleanParam(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= 120 ? text : null;
}

// A caller may raise the sample but not lower it below MIN_SAMPLE, so one
// endpoint cannot show a bucket the other calls provisional.
function parseFilters(searchParams) {
  const source = searchParams || new URLSearchParams();
  const kind = cleanParam(source.get('kind'));
  const effort = cleanParam(source.get('effort'));
  const tool = cleanParam(source.get('tool'));
  const rawMin = source.get('minRuns');
  let minRuns = MIN_SAMPLE;
  if (rawMin !== null && rawMin !== '') {
    const n = Number(rawMin);
    if (Number.isInteger(n) && n >= 0 && n <= MAX_MIN_RUNS) minRuns = Math.max(MIN_SAMPLE, n);
  }
  return { kind, effort, tool, minRuns };
}

module.exports = {
  MIN_SAMPLE,
  MAX_MIN_RUNS,
  confidenceFor,
  wilsonInterval,
  wilson: wilsonInterval,
  wilsonLow,
  wilsonHigh,
  trendFor,
  buildBucket,
  combineRows,
  compareBuckets,
  rankBuckets,
  rank: rankBuckets,
  kindCoverage,
  buildInsights,
  insights: buildInsights,
  parseFilters,
};

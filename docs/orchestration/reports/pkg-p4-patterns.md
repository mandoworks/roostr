# Report: pkg-p4-patterns

Owner: dispatched worker (branch `crew/pkg-p4-patterns`).
Task: `docs/orchestration/tasks/pkg-p4-patterns.md`.
Status: Complete.

## Summary

Added a read-only pattern surface over the public rows. Buckets are exactly
`(tool, model, effort, kind)`; every bucket carries its sample, Wilson interval,
cost per pass, median duration, anomaly count, trend, provisional flag and
confidence. Ranking uses the Wilson lower bound, never the raw rate, and the
insights endpoint emits at most five factual sentences with the sample and
interval attached to every claim.

No new dependency, no client script and no write path. Every ratio and ordering
decision lives in a pure module so the rules are testable without Postgres.

## Owned files

- `web/lib/patterns.js` (new): Wilson interval, bucket building, provisional
  split, ranking, kind coverage, insight sentences and filter parsing.
- `web/schema-v5.sql` (new): exposes `kind` and `duration_ms` on
  `public_contributions`, adds the bucket index and the narrow
  `public_pattern_rows` read view. Idempotent, and checked by applying it twice.
- `web/server.js`: `/api/patterns`, `/api/patterns/insights`, the store query and
  the 405 entries.
- `web/test/patterns.test.js` (new, 18 tests).
- `docs/orchestration/reports/pkg-p4-patterns.md` (this file).

Incidental, outside the owned list: `web/README.md` names schema v5 in the apply
order. The `web/node_modules` and `dashboard/node_modules` symlinks used for the
run are untracked and ignored.

## Contract

`GET /api/patterns?kind=&effort=&tool=&minRuns=`

- Each bucket is a single `(tool, model, effort, kind)` key. A label is never
  mixed when another label is absent, and a null kind is its own bucket rather
  than folded into a labelled one.
- `minRuns` defaults to and never drops below `MIN_SAMPLE = 20`; a caller may
  raise it. The upper bound matches the leaderboard at 1000000.
- Buckets are ordered by `wilsonLow` descending, then `costPerPass` ascending,
  then `runs` descending, with the remaining bucket key as a deterministic
  tie-break. Provisional buckets follow the ranked list and keep `rank: null`;
  ranked buckets carry a zero-based positional `rank`.
- `kindCoverage` is returned alongside: one entry per model with
  `sufficientKinds`, `totalKinds` and the per-kind runs. A null kind is listed
  but does not count as a kind.
- Empty filters, an empty database and an unknown kind all return `200` with
  arrays rather than an error.

`GET /api/patterns/insights?kind=` uses the same filters and returns
`sentences`, at most five:

1. the bucket with the highest Wilson lower bound,
2. the cheapest sufficient bucket by cost per first-try pass,
3. the bucket with the lowest Wilson lower bound,
4. an overlap note when the top two intervals overlap, so the order is not
   presented as decisive, and
5. the explicit `Insufficient data (under 20 runs)` set.

Every bucket sentence names `n` and the 95% interval. A bucket that occupies
several roles is named once with each role. No sentence makes a causal or
advice claim.

## Wilson math

Two-sided 95% Wilson score interval, `z = 1.96`:

```
denominator = 1 + z^2 / n
center      = (p + z^2 / (2n)) / denominator
half        = z * sqrt(p(1-p)/n + z^2/(4n^2)) / denominator
low         = max(0, center - half)
high        = min(1, center + half)
```

Both edges are rounded to four places. `n = 0` returns `0..1`. Known values are
pinned in the tests: 5/10 gives `0.2366..0.7634`, 50/100 gives
`0.4038..0.5962`, 0/10 gives `0..0.2775` and 10/10 gives `0.7225..1`.

Because ranking compares `wilsonLow`, a 2/2 bucket (`0.3424`) sits below a
180/200 bucket (`0.8506`) in the same filter even though its raw rate is
higher. This is covered directly.

## Duration, cost and trend

- `medianDurationMs` is `percentile_cont(0.5)` over the bucket's non-null
  durations, rounded to the nearest millisecond. No duration is `null`.
- `avgCostUsd` divides the bucket's cost sum by its rows that carried a cost.
  `costPerPass` divides the same sum by its first-try passes. A zero-pass bucket
  has `costPerPass: null` and sorts after a priced bucket on the same interval.
- The trend compares the later half of the bucket's rows by `(at, id)` with the
  earlier half. Fewer than one row on either side is `unknown`; a move of at
  least five points is `up` or `down`, otherwise `flat`. The bucket keeps
  `recentRuns`, `priorRuns` and the delta.

## SQL and schema

`patternQuery` binds `kind`, `effort` and `tool` as positional parameters and
always groups on all four key columns. One windowed CTE supplies the bucket
count and row positions, so the trend halves and median come from a single pass
over the public view.

`public_contributions` gains `kind` and `duration_ms` at the end, which keeps
`create or replace view` valid. A partial index on
`(tool, model, effort, coalesce(kind, ''), at)` serves the filter and grouping.
`public_pattern_rows` is the one narrow read surface the server needs.

Patterns read live `public_contributions` rows only. Rows already folded by
retention are not re-read, because `model_folds` has no kind or duration
breakdown; the live retention window is 24 months. This keeps every bucket on
one consistent key. Extending folds is a separate change.

## Tests

`node --test web/test/patterns.test.js` covers:

- Wilson values at both clamped edges and two interior points.
- Every contract field, a zero-pass bucket and the confidence thresholds.
- Wilson ordering beating the raw rate.
- Effort and kind separation, including duplicate rows for one key.
- Provisional buckets after the ranked list, all with `rank: null`, and the
  positional ranks on the sufficient list.
- Minimum-sample clamping and filter sanitising.
- `kindCoverage` counts and the null-kind rule.
- Insight sentence count, the best/cheapest/worst wording, the overlap note and
  the explicit insufficient set.
- The empty database for the pure functions and both endpoints.
- Parameter binding in `patternQuery` and a non-GET 405.

A real Postgres check created a scratch database, applied schema v1, v2, v3 and
v5, re-applied v5, inserted labelled and private rows, and ran the query
directly. It produced the expected single bucket, correct median, trend halves
and anomaly count, hid the private model, and the stored server answered both
endpoints with the expected ranked bucket, coverage and sentences. The scratch
database was dropped afterwards.

## Verification

```
node --test web/test/patterns.test.js   # 18 pass
(cd web && npm test)                    # 95 pass
env -u HERDR_ENV ./verify.sh            # ALL CHECKS PASSED
```

`verify.sh` also ran the root and dashboard suites. The run used local
`node_modules` symlinks from the main checkout so the dashboard dependency was
present; nothing under `node_modules` is tracked.

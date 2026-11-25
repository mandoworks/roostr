# Package Brief: `pkg-p4-patterns`

## Objective
Find defensible patterns in the contributed rows: per tool/model/effort/kind pass rate with sample size and Wilson interval, cost per pass, duration, trend, and a small insight list per kind. No causal claims.

## Owned Files (`owns`)
- `web/lib/patterns.js`
- `web/schema-v5.sql`
- `web/server.js`
- `web/test/patterns.test.js`
- `docs/orchestration/reports/pkg-p4-patterns.md`

## Rules
- `MIN_SAMPLE = 20` unless a caller passes more. Every bucket carries `runs`, `firstTryPass`, `passRate`, `wilsonLow`, `wilsonHigh`, `avgCostUsd`, `costPerPass`, `medianDurationMs`, `anomalyRuns`, `provisional`, `confidence`.
- Buckets are always `(tool, model, effort, kind)`; an effort or kind is never mixed when a caller filters.
- `GET /api/patterns?kind=&effort=&tool=&minRuns=` returns buckets ranked by `wilsonLow` desc then `costPerPass` asc then runs desc, with `provisional` after. `rank` is the positional index within that filtered order; provisional buckets carry `rank: null`.
- `GET /api/patterns/insights?kind=` returns at most 5 sentences, each naming the sample and the interval: best bucket, cheapest sufficient bucket, worst sufficient bucket, and an explicit "insufficient data" set. No advice beyond the data.
- Rank uses the Wilson lower bound, never the raw pass rate, so a 2/2 row cannot outrank a 180/200 row in the same filter.
- A `kindCoverage` array reports how many kinds have at least `MIN_SAMPLE` rows per model, so a one-kind wonder is visible.
- Optional `schema-v5` view or materialized helper if it simplifies the SQL; must be idempotent.

## Tests
Wilson math against known values, buckets never mix effort, provisional ordering, insight sentences include n and interval, insufficient-data path, kindCoverage, filters, and empty DB.

## Verification
- `node --test web/test/patterns.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Read-only endpoints; no new dependency.
- Never call a difference significant without overlapping intervals being shown.

# Report: `pkg-p4-model-pages`

## Result

Complete. Every known `(tool, model)` pair now has a public, server-rendered page at
`GET /m/<tool>/<model>`, plus a JSON twin at `GET /api/model/<tool>/<model>`. Both path
segments are URL-encoded and decoded independently, so a slash inside a model name
travels as `%2F`. An unknown pair is a 404 on both surfaces.

## Files

Owned:
- `web/lib/model-page.js` - path parsing, data shaping, 12-week series, recent cap,
  contributor aggregation, async load.
- `web/lib/render-model.js` - page, 404 page, inline SVG trend, banner and legend.
- `web/server.js` - routes, asset serving, store methods and SQL.
- `web/public/model.css` - model page styling.
- `web/test/model-page.test.js` - 22 tests.
- `docs/orchestration/reports/pkg-p4-model-pages.md` - this report.

Outside `owns`, both required by the objective:
- `web/lib/render.js` - wraps the leaderboard model handle in a link when `row.href`
  is set.
- `web/public/style.css` - `.model-link` rule so that link does not change the
  existing model cell styling.

`web/server.js` sets `row.href` on every ranked and provisional leaderboard row. A
leaderboard test asserts the encoded `/m/opencode/explabs%2F...` target.

## Page

1. Header: tool, model, runs, PASS / FAIL / BLOCKED integer row, overall first-try
   rate with its 95% Wilson interval, verified share, anomalies, last seen.
2. Effort table: rank, effort, runs, passed, failed, blocked, first-try rate,
   interval, cost/pass, median duration, anomalies, provisional badge.
3. Kind table with the same columns, ranked independently. Provisional rows always
   follow sufficient rows. Every count is an integer and
   `passed + failed + blocked === runs`.
4. Recent runs, newest first, capped at 50: date, task label or muted placeholder,
   kind, effort, outcome, duration, cost, anomaly badge, signed badge and the
   contributor handle when set. No prompt text.
5. Weekly trend: exactly 12 inline SVG bars, oldest first, run count under each
   bar, zero-run weeks drawn as baseline ticks. No script.
6. Contributors: distinct handle count and the top five by runs.
7. Links back to the tool-filtered leaderboard, the model-filtered patterns JSON
   and the page's JSON twin. Every table and contributor row deep-links to the
   leaderboard.

The beta banner and legend are the leaderboard's wording. All dynamic text is
escaped; all segments in generated links are `encodeURIComponent`-encoded.

## API

`GET /api/model/<tool>/<model>` returns:

- `tool`, `model`, `path`, `apiPath`, `minRuns`, `generatedAt`
- `totals` (runs, firstTryPass, passed, failed, blocked, passRate, Wilson bounds,
  verified share, anomalies, last seen)
- `efforts`, `kinds` (ranked buckets with integer counts)
- `weeks` (12 rows)
- `recent` (at most 50 rows)
- `contributors` (`count`, `top`)

`/api/patterns` and `/api/patterns/insights` now also accept an optional `model=`
filter. The existing filter contract is unchanged when it is absent.

## Aggregation

Intervals, cost per pass, median duration, provisional split, confidence and rank
all come from `web/lib/patterns.js`. Effort rows are built by folding every kind
into its effort; kind rows fold every effort into its kind. The tables are ranked
in separate `rankBuckets` calls, so the two dimensions never mix.

`minRuns` is parsed through `patterns.parseFilters` and therefore cannot be lowered
below `MIN_SAMPLE` (20).

## Tests

`node --test web/test/model-page.test.js` - 22 pass, 0 fail. Covers path decoding
(including `%2F`, `%20`, `%26` and a malformed escape), page and API 404s, non-GET
405, effort/kind separation in data and HTML, provisional placement in both
tables, integer pass/fail/blocked sums, the fixed 12-week SVG shape and zero weeks,
contributor de-duplication and top-five cap, model and label escaping, recent cap
and order, an empty model page, the 404 page, the leaderboard link, and the
`model` filter binding.

`(cd web && npm test)` - 142 pass, 0 fail.

`env -u HERDR_ENV ./verify.sh` - ALL CHECKS PASSED, run twice after the final edit.
The worktree had no `web/node_modules` or `dashboard/node_modules`, so both were
symlinked to the parent checkout for the test runs; neither is tracked.

## Notes

- The page is deliberately consistent with `/api/patterns`: both read live public
  rows only. Folded history is keyed by `(tool, model, effort)` with no kind, so it
  cannot supply a kind split; folding only the header would make the page
  disagree with the pattern API.
- The leaderboard has no handle filter, so contributor and recent-run handle links
  target the tool-filtered leaderboard.
- Blocked is kept separate from failed in every count and rate denominator; the
  pass rate is first-try passes over all runs, as on the leaderboard.

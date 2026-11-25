# Package Brief: `pkg-p4-model-pages`

## Objective
Give every model a public page: effort split, kind split, interval-bounded pass rate, cost and duration, weekly trend, contributor and anomaly spread. Link model names from the leaderboard.

## Owned Files (`owns`)
- `web/lib/model-page.js`
- `web/lib/render-model.js`
- `web/server.js`
- `web/public/model.css`
- `web/test/model-page.test.js`
- `docs/orchestration/reports/pkg-p4-model-pages.md`

## Route
`GET /m/:tool/:model` where both segments are URL-encoded. 404 for an unknown pair. The page is public and server-rendered like the leaderboard, with the same beta banner and legend.

## Page
1. Header: tool, model, total runs, and an explicit `PASS / FAIL / BLOCKED` count row, overall first-try rate with interval, verified share, anomaly count, last seen.
2. **Effort table**: effort, runs, passed, failed, blocked, pass rate, interval, cost/pass, median duration, provisional badge, and `rank` from `/api/patterns` for the same tool/model/kind filter.
3. **Kind table**: kind, runs, passed, failed, blocked, pass rate, interval, cost/pass. Below `MIN_SAMPLE` shown as provisional after the sufficient rows. Every count is a real integer, never only a rate.
4. **Recent runs**: last 50 public rows for this model: date, task label (or muted placeholder), kind, effort, outcome, duration, cost, anomaly badge, signed badge. No prompt text. Link to the contributor's handle where set.
4. **Weekly trend**: last 12 ISO weeks, inline SVG bars of pass rate with run counts under each, no script.
5. **Contributors**: count of distinct handles, top five by runs for this model, each linking to a filtered leaderboard.
6. Link back to the leaderboard filtered by this tool, and to `/api/patterns?tool=…`.
7. Each row deep-links to the filtered leaderboard.

## API
`GET /api/model/:tool/:model` returns the header counts, effort rows, kind rows, weekly trend and recent rows as JSON so another tool can read the same page.

## Tests
Route encoding and 404, effort and kind split never mixed, provisional placement, SVG shape from fixtures, contributor count, escaping of model names, recent-run cap and order, integer pass/fail counts, and an empty-model page.

## Verification
- `node --test web/test/model-page.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero new dependencies, no client script.
- Reuse `web/lib/patterns.js`; do not re-implement aggregation.

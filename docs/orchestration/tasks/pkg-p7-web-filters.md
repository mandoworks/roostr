# Package Brief: `pkg-p7-web-filters`

## Objective
Close the remaining public-filter gap: a kind link must actually filter, and the
page must define cost/pass and its coverage. No layout rewrite.

## Owned Files (`owns`)
- `web/lib/leaderboard.js`
- `web/lib/render.js`
- `web/server.js`
- `web/test/leaderboard.test.js`
- `web/test/number-integrity.test.js`
- `docs/orchestration/reports/pkg-p7-web-filters.md`

## Work
1. `parseFilters` accepts `kind` and `aggregateQuery` adds `kind = $n` when set.
   The leaderboard query may join the public view or use its existing kind
   column; keep the fold path correct (folds have no kind, so a kind filter
   excludes folded buckets).
2. `filterOptions` returns kinds; `renderPage` gets a Kind select and keeps it
   in the form and reset state. A kind link from a model page must return only
   that kind.
3. Legend/footer: define cost/pass as `total cost / costed first-try passes`,
   show `costRuns/runs` coverage beside the cost column or in the legend, and
   say `n/a` means no costed run. Keep the provisional label from `minRuns`.
4. Tests: a two-kind fixture, URL with `kind=feature` returns one row; a
   mixed-cost row renders coverage and the cost definition; `minRuns=50` says
   under 50.

## Verification
- `node --test web/test/leaderboard.test.js web/test/number-integrity.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`

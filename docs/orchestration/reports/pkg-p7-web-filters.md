# Report: `pkg-p7-web-filters`

## Result

Complete. A `kind` link from a model page now returns only that kind, the
leaderboard has a Kind select that stays selected in the form, and every
cost/pass cell carries its `costRuns/runs` coverage with a legend that defines
cost per pass and the `n/a` state. No layout rewrite.

## Files

Owned:
- `web/lib/leaderboard.js` - `parseFilters` accepts and trims `kind` (bounded to
  120 characters like effort and tool). `buildRow` carries `costRuns` through to
  the renderer so coverage never has to be guessed from a rounded ratio.
- `web/server.js` - `aggregateQuery` binds `pc.kind = $n` on the live view and
  returns no fold rows when a kind is set, because folds have no kind. A fold
  could only add an unfiltered mix back into a filtered row. `filterOptions`
  returns non-empty distinct kinds alongside efforts and tools.
- `web/lib/render.js` - Kind select first in the filter form, with the active
  kind selected and `All kinds` as the empty value. Row tool and effort links
  keep an active kind, so a click narrows instead of resetting. The cost cell
  renders the value followed by `costRuns/runs` (with an accessible label and
  tooltip). The legend defines cost/pass as total cost divided by costed
  first-try passes and says `n/a` means no costed run.
- `web/test/leaderboard.test.js` - kind parsing, the live and fold queries, the
  Kind select, a two-kind fixture through both the page and the JSON twin, and
  `minRuns=50` labelled as under 50.
- `web/test/number-integrity.test.js` - mixed-cost coverage plus the cost
  definition, and a no-cost row that pairs `n/a` with zero coverage.
- `docs/orchestration/reports/pkg-p7-web-filters.md` - this report.

No file outside `owns` changed.

## Behaviour

1. `parseFilters` returns `{ kind, effort, tool, minRuns }`. A missing kind is
   `null`; an overlong one is discarded.
2. `aggregateQuery(filters)` adds `pc.kind = $n` to the live aggregate and
   groups exactly as before, so a kind filter selects the runs of that kind
   inside each tool/model/effort row. `aggregateQuery(filters, { folds: true })`
   emits `where false` whenever a kind is active: folds carry no kind, so there
   is no correct fold bucket to add. With no kind, the fold query is unchanged.
3. `filterOptions` adds a third distinct query for `kind`, excluding null and
   empty values. Empty kinds are not offered; the model page already links
   `(no kind)` without a kind parameter.
4. The Kind select sits first in the form and keeps its value on reload. The
   row tool and effort links carry `kind` when one is active, so the filtered
   table stays filtered after a click. Reset still returns to the unfiltered
   page.
5. The cost column reads like `$0.5000 12/40`: the value, then costed runs over
   all runs. The legend states cost/pass is total cost divided by costed
   first-try passes and that `n/a` means no costed run. A row with no cost shows
   `n/a 0/40` instead of a fake zero.
6. The provisional label still comes from `minRuns`: the block heading reads
   `Provisional (under N runs)` and the footer repeats the same N.

## Tests

`node --test web/test/leaderboard.test.js web/test/number-integrity.test.js`

```
# tests 37
# pass 37
# fail 0
```

Covers: kind defaults, trimming and length bound; the live query binding kind
before effort and tool; fold exclusion under a kind; fold effort/tool still
bound without a kind; the Kind select, its sorted options and selected value;
a two-kind store where `kind=feature` renders one row and the JSON twin returns
that row; `kind=bug` returning the other; a mixed-cost row rendering `12/40` and
the legend definition; a no-cost row rendering `n/a 0/40`; and a `minRuns=50`
page labelled under 50 in both the heading and footer.

`(cd web && npm test)`

```
# tests 237
# pass 237
# fail 0
```

## Verification

`env -u HERDR_ENV ./verify.sh`

```
ALL CHECKS PASSED
```

The run passed the root, dashboard and web suites, the manifest checks, the
dependency audit, hygiene and the standalone smoke.

## Notes

- `model_folds` has no kind, by design. Rather than widen the fold table, a
  kind filter simply uses live rows only; the alternative would be a
  semantically wrong fold that mixes kinds into a kind-filtered row.
- `costRuns` and the coverage text are additive. The existing `avgCostUsd` and
  `costPerPass` null rules are unchanged.
- Verification used untracked `node_modules` symlinks from the main checkout for
  `web` and `dashboard` so the dependency suites could run. Both paths are
  gitignored; nothing under `node_modules` is tracked.
- The em dash rule was checked by `verify.sh`; this report uses plain hyphens.

# Report: `pkg-p5-public-number-integrity`

## Result

Complete. A missing cost is null end to end and renders `n/a`, a null cost never
wins a ranking tie, provisional rows carry `rank: null` and always follow the
ranked table, and every model page has a data quality line that turns amber when
any problem share is above 10 percent.

## Files

Owned:
- `web/lib/leaderboard.js` - rows carry Wilson bounds and `rank: null` until
  ranked; ordering is Wilson lower bound, then cost per pass with null last, then
  runs. Provisional rows are filtered out before ranking.
- `web/lib/render.js` - `formatCost` returns `n/a` for null, undefined and
  non-finite values and `$0.0000` only for a real finite zero. A provisional row
  renders `n/a` in the rank column. Footer states the new order.
- `web/lib/render-model.js` - header quality line with anomaly, unknown tool and
  no cost counts as percentages of runs; `quality-amber` above 10 percent. Footer
  states the null cost and no rank rules.
- `web/lib/model-page.js` - totals add `unknownToolRuns` and `noCostRuns`, both
  clamped to the row's runs.
- `web/test/number-integrity.test.js` - 10 new tests.
- `docs/orchestration/reports/pkg-p5-public-number-integrity.md` - this report.

Outside `owns`, both required for consistency:
- `web/lib/patterns.js` - a bucket now needs `cost_runs` before it derives
  `costPerPass`, so an all-null cost bucket no longer reports a fake `0`.
- `web/public/model.css` - `.quality` and `.quality-amber` rules. The CSP allows
  only `style-src 'self'`, so the amber state cannot be an inline style.
- `web/test/leaderboard.test.js` - the existing order and provisional rank
  assertions updated to the new contract.

## Behaviour

1. `avgCostUsd` and `costPerPass` are `null` when no run in the row has a cost.
   They stay null through `buildRow`, `buildBucket`, `effortRows`, `kindRows` and
   all JSON surfaces. `formatCost` renders `n/a`; a real zero renders `$0.0000`.
2. `rank` orders sufficient rows by Wilson lower bound descending first, then
   cost per pass ascending with null last, then runs descending, then the key.
   Provisional rows are never sorted into the table and keep `rank: null`.
3. The model page header prints `Data quality, as a share of runs:` followed by
   the anomaly, unknown tool and no cost counts with their percentage of runs.
   The line gains `quality-amber` when any share is strictly above 10 percent.
   "Unknown tool" is the literal `unknown` placeholder written by `src/share.js`
   when no tool is known.
4. The leaderboard footer and the model footer state the ranking and null rules.

## Tests

`node --test web/test/number-integrity.test.js`

```
# tests 10
# pass 10
# fail 0
```

Covers: an all-null cost row and page, a real zero cost, a null field pair on a
bucket and on effort and kind rows, null cost last under an equal Wilson bound, a
provisional perfect row after a sufficient weak row with `rank: null` and `n/a`,
quality counts and the exact 10 percent boundary, an amber share above 10
percent, and null cost types on both JSON endpoints.

`(cd web && npm test)`

```
# tests 155
# pass 155
# fail 0
```

## Verification

`env -u HERDR_ENV ./verify.sh`

```
ALL CHECKS PASSED
```

The run also passed the root and dashboard suites. It used untracked
`node_modules` symlinks from the main checkout for `web` and `dashboard` so their
dependencies were present; nothing under `node_modules` is tracked.

## Notes

- The quality line is present even at zero runs and reads all zeros, so the
  layout does not jump on a thin page.
- Anomalies keep the existing tooltip and still count in every denominator.
- The leaderboard API rows gain `wilsonLow` and `wilsonHigh`. Both are additive.

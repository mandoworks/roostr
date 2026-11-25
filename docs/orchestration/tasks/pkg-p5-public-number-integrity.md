# Package Brief: `pkg-p5-public-number-integrity`

## Objective
Never publish a fake or ranked-unproven number. Null cost stays null, provisional rows never outrank sufficient ones, and every model page states its data quality.

## Owned Files (`owns`)
- `web/lib/leaderboard.js`
- `web/lib/render.js`
- `web/lib/render-model.js`
- `web/lib/model-page.js`
- `web/test/number-integrity.test.js`
- `docs/orchestration/reports/pkg-p5-public-number-integrity.md`

## Behaviour
1. `avgCostUsd` and `costPerPass` are `null` when no row has a cost, never `0`; display `n/a`.
2. Ranking: sufficient rows only, Wilson lower bound, then cost per pass with null last, then runs. Provisional rows always after and `rank: null`.
3. Model page header adds a quality line: `anomalies`, `unknown tool`, `no cost` counts and the percentage each is of runs. Amber when any is above 10%.
4. `formatCost` renders `n/a` for null and `$0.0000` only for a real zero.
5. Kind and effort rows follow the same null rules.

## Tests
All-null costs render `n/a` and null fields; a zero cost renders `$0.0000`; mixed null ranking puts null cost last; provisional cannot outrank; quality line counts and threshold; JSON types stay null.

## Verification
- `node --test web/test/number-integrity.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`

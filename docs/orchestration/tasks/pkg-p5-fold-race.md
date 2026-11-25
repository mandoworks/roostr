# Package Brief: `pkg-p5-fold-race`

## Objective
Make retention folding atomic. A row committed during the fold must never be deleted without being counted.

## Owned Files (`owns`)
- `web/lib/retention.js`
- `web/test/fold-race.test.js`
- `docs/orchestration/reports/pkg-p5-fold-race.md`

## Change
Replace the separate count/insert/delete with one statement: `with moved as (delete from contributions where at < $1 and not private returning *) insert into model_folds (...) select ... from moved` plus the aggregate `on conflict`. The fold count and the fold rows both come from `moved`, so they cannot diverge. Return the moved count from `returning` in the outer query.

- Keep the existing fold columns and `folded_through`.
- Keep one transaction, but the single statement is the guard.
- A concurrent insert newer than the cutoff must survive; a concurrent insert older than the cutoff either appears in `moved` or is left for the next run, never half-counted.
- Tests must simulate the window with two connections and assert `runs folded == rows deleted` and no lost row.

## Verification
- `node --test web/test/fold-race.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`

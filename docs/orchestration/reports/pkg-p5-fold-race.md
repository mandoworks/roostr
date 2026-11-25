# pkg-p5-fold-race

## Summary

Retention folding is now one statement. A single data-modifying CTE deletes the
old public rows, aggregates those same `moved` rows into `model_folds`, and
returns the moved count. The count and the fold rows come from one set, so they
cannot diverge and no row can be deleted without being counted.

## Change

### `web/lib/retention.js`

- Removed `COUNT_SQL` and `DELETE_SQL`. `FOLD_SQL` is now the whole fold:

  ```sql
  with moved as (
    delete from contributions where at < $1 and not private returning *
  )
  insert into model_folds (...) select ... from moved ...
  on conflict (tool, model, effort) do update set ...
  returning (select count(*) from moved)::int as moved
  ```

- `foldOnce` sends only `FOLD_SQL` before the state write. It reads `folded`
  from `returning`, records the attempt, and commits in the same transaction.
  The empty case still records `retention_state` and returns `skipped: true`.
- Fold columns, the `on conflict` aggregate, `folded_through` and the single
  transaction are unchanged. `github_logins` now aggregates from `moved` rather
  than re-querying `contributions`, so the login snapshot also comes from the
  exact deleted set.
- The `keys` join is a `left join`. A missing key no longer drops a moved row
  from the group counters while the delete still counts it.
- Rollback still wraps the statement and the state write.

### Concurrency semantics

- An insert committed before the statement takes its snapshot is part of
  `moved`, so it is deleted and counted in the same run.
- An insert committed after the statement snapshot stays live and is folded by
  the next run.
- Two overlapping folds split the rows. The second delete waits on the first
  and re-checks; the `on conflict` upsert adds the remainder. Neither run can
  count a row the other deleted.

## Tests

- New `web/test/fold-race.test.js` drives two clients over one shared store and
  injects a writer at both sides of the statement:
  1. committed between `begin` and the statement: it is folded and counted.
  2. committed after the statement, before commit: it survives and the next
     run folds it.
  3. two folds overlapping on the same rows: runs split the rows.
  Each test asserts `sum(folded) == rows deleted`, `fold total == rows deleted`,
  every id is live xor deleted, and private rows are never deleted.
- `web/test/retention.test.js` fake client now answers the single statement and
  reports `moved`. Its rollback test fails on the state write, so the rollback
  has to undo the delete and the fold rows.

`web/test/retention.test.js` was edited even though only `web/lib/retention.js`,
`web/test/fold-race.test.js` and this report are in `owns`, because its fake SQL
handlers key on the constants that this change replaced.

The statement was also run against a throwaway Postgres 17 container: the
count, the deleted set and the fold counters matched, private and fresh rows
stayed live, a concurrent old insert was counted, and re-running returned zero
rows.

## Verification

```
node --test web/test/fold-race.test.js
# 3 tests, 3 pass

(cd web && npm test)
# 149 tests, 149 pass

env -u HERDR_ENV ./verify.sh
# ALL CHECKS PASSED
```

`npm install` was needed in `web/` and `dashboard/` in this worktree because
neither had `node_modules`; `verify.sh` passed after that.

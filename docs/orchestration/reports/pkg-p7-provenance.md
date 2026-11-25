# Report: pkg-p7-provenance

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p7-provenance.md`.
Status: Complete.

## Summary

Cost and token provenance now travels from the share client to the personal
board instead of being stored and dropped. `roostr share` marks a reported cost
`measured` and a locally priced cost `estimated`. Ingest validates the value,
stores it in the new `contributions.cost_source` column, and drops an unknown or
malformed value without rejecting the run. The personal row and run detail show
a small text tag beside the cost figure and beside the token count, so a reader
can tell a measured number from an estimate. A missing source renders `unknown`,
never a blank tag.

## Owned files

- `web/schema-v9.sql` (new): idempotent `contributions.cost_source` text column,
  nullable with no default, plus a named check that allows `measured`,
  `estimated`, `n/a` or null.
- `web/migrate.js`: `KNOWN_VERSION` is 9 and `detectVersion` probes
  `contributions.cost_source` first, so a database migrated by hand is recorded
  correctly.
- `web/lib/ingest.js`: `costSource` is accepted only from a closed set, trimmed,
  stored as `cost_source`, and dropped silently otherwise.
- `web/lib/user-board.js`: `recentFrom` carries `costSource` and
  `tokenProvenance`; `tokenProvenanceFrom` and `costSourceFrom` normalize a
  hand-fed or older row and return null for a value outside the set.
- `web/lib/render-user.js`: `provenanceTag` renders the cost and token tags in
  the recent table and on the run detail; a null source becomes `unknown`.
- `src/share.js`: `costFrom` adds `costSource: measured` when the outcome
  reported a cost and `costSource: estimated` when the pricing catalog produced
  one. No cost means no `costSource` key.
- `web/test/row-detail.test.js`: provenance mapping, malformed drop, the two
  board tags and the detail tags.
- `web/test/ingest.test.js`: valid sources stored, padded value trimmed, unknown
  and malformed values dropped while the row is accepted.
- `test/share.test.js`: the envelope key order, `measured` from a reported cost,
  `estimated` from local pricing, and no key when there is no cost.
- `docs/orchestration/reports/pkg-p7-provenance.md` (this file).

Touching edits outside the list:

- `web/server.js`: `insertContribution` writes `cost_source`; the user row
  queries already select `c.*`, so no read query changed.
- `web/lib/user.js`: the export's `exportable` shape carries `costSource`, so
  the downloadable JSON does not drop the provenance.
- `web/test/user.test.js`: the export fixture and assertion include the source.
- `docs/orchestration/public-routing-contract.md`: documents `costSource` in the
  envelope example and its drop rule.

## Schema and migration

`web/schema-v9.sql` is additive:

```sql
alter table contributions add column if not exists cost_source text;
alter table contributions drop constraint if exists contributions_cost_source_check;
alter table contributions add constraint contributions_cost_source_check
  check (cost_source is null or cost_source in ('measured', 'estimated', 'n/a'));
```

The column is nullable with no default. A default would claim a provenance the
row never had, and a null is exactly what the board renders as `unknown`. The
file re-runs cleanly: the column add is guarded and the constraint is dropped
before it is re-added.

This tree has no `web/schema-v8.sql`. The brief fixes v9, and the runner applies
migration files by version rather than requiring consecutive numbers, so a v7
database applies v9 directly and records 9. If a v8 file lands later it sorts
before v9 and is applied first. `detectVersion` checks `cost_source` at 9, ahead
of the existing v7 probe.

## Envelope and storage

`costSource` is optional. The accepted values are exactly `measured`,
`estimated` and `n/a`. A string is trimmed and must match one of those; any
other type or value is ignored, `row.costSource` stays null, and the envelope
still ingests with `201`. There is no new `400` path for provenance.

`roostr share` writes `measured` when `outcome.cost` is a finite number,
including zero. When there is no reported cost but the run recorded usage, the
local pricing catalog produces `estimated`. Tokens keep their existing
`provenance: reported`, which is what the token tag reads.

The store insert now includes `cost_source`. The personal recent query and the
run detail query select `c.*`, so they return the column without a query edit.
The export shape carries it too.

## Board

The recent table renders the cost cell as the formatted figure followed by a
tag such as `measured`, and the token cell as the count followed by `reported`.
The run detail uses the same tags on its Cost and Tokens rows. Tags reuse the
existing `.tag` class and carry `data-provenance="cost"` or
`data-provenance="tokens"`, so no CSS file had to change.

The tag text is one of:

- cost: `measured`, `estimated`, `n/a`, or `unknown` when the column is null.
- tokens: `reported`, `estimated`, or `unknown` when the count or provenance is
  missing.

`n/a` is a stored value the client explicitly sent, so it is shown as `n/a`.
A null source is `unknown`. Neither state leaves the tag empty, and the tag is
text, not color alone.

## Tests

Added or extended coverage:

1. share: the envelope key order includes `costSource` after `costUsd`.
2. share: a reported cost, including zero, is `measured`.
3. share: usage priced by the catalog is `estimated` and its tokens stay
   `reported`.
4. share: no usage and no reported cost omits both `costUsd` and `costSource`.
5. ingest: `measured`, `estimated` and `n/a` are stored on insert.
6. ingest: a padded source is trimmed.
7. ingest: an unknown, wrong-case, non-string or structured value is dropped and
   the row still returns `201`.
8. board mapping: valid sources map through and an unknown value becomes null.
9. board: a measured cost and reported token render their tags in the table.
10. board: an estimated figure says `estimated`; two missing sources render two
    `unknown` tags.
11. detail: the tags render on the run detail and both missing sources say
    `unknown`.
12. export: the downloaded row carries `costSource`.

## Verification

- `node --test test/share.test.js web/test/ingest.test.js web/test/row-detail.test.js`:
  66 tests, 66 pass (share 19, ingest 25, row detail 22).
- `(cd web && npm test)`: 236 tests, 236 pass, 0 fail.
- `node --test test/*.test.js`: 1013 tests, 1013 pass, 0 fail.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`.

`web/node_modules` and `dashboard/node_modules` were installed in the worktree so
the nested suites resolve `@simplewebauthn/server`; both stay ignored.

## Decisions and notes

- `web/server.js` had to change because it owns the SQL insert. The owns list
  omitted it, but without that line the column is never written in production.
- The export is a reader surface too, so `costSource` is carried there rather
  than left as another place the value is dropped.
- Provenance is normalized in two places: ingest has the closed set for what is
  stored, and `user-board.js` repeats it for an older or hand-fed row. Both
  passes are cheap and neither throws.
- A row with no token count shows `n/a` plus an `unknown` token tag. The brief
  requires a missing value to render `unknown`, never blank, and keeping the
  `n/a` for the count preserves the existing table behavior.
- The public leaderboard view is untouched. The brief scopes the visibility to
  the personal board, and the public aggregate does not yet expose per-row
  provenance.
- The `cost_source` check constraint is named so a re-run can replace it
  deterministically instead of accumulating anonymous constraints.

# pkg-p3-thread-retention

## Summary

Terminal t3 rows now age out of the default board instead of piling up forever,
without touching the thread or its stored resume handle. A Roostr-side
`archived` flag records the decision, `roostrd` sweeps only old terminal t3
workers, and the board hides archived rows unless they are asked for.

## Changes

### Registry (`src/registry.js`)

- Added `archived` (strict boolean) and `archivedAt` (ISO string) to the record
  schema and to the patchable fields. Both survive `normalizeRecord`,
  `registerWorker`, `listWorkers` and the runner's `upsertWorker` spread.
- A bad `archived` value is rejected with `invalid archived` just like an
  invalid state or mode.
- Added `archiveWorker(id)` and `unarchiveWorker(id)`. Both refuse a `working`
  or `waiting-approval` worker. Both are idempotent and return `null` for an
  unknown id.
- Added `roostr registry archive <id>` and `roostr registry unarchive <id>`,
  plus `--archived` / `--archived-at` on `register`. Listing marks archived
  rows so the flag is visible outside the board.

### Daemon sweep (`src/roostrd.js`)

- Added `archiveStaleT3()`, called inside each tick after thread
  reconciliation. It selects `kind: t3` workers in `done` or `failed` whose
  `updatedAt` is older than the threshold, skips already archived rows, skips
  any worker with a pending approval (by `pendingApprovalId` or by an approvals
  store lookup), and writes `archived: true` plus `archivedAt`.
- `ROOSTR_THREAD_RETENTION_DAYS` defaults to `7`; `0` disables the sweep. An
  unparseable value falls back to the default.
- Each archive emits one `worker.done` event with `note: "archived"` and
  `agent: "t3"`. The tick event reports the archived ids in `archived`.
- The stored `session` and the T3 thread are untouched, so resuming still
  works.

### Board (`src/board/collect.js`, `src/board/model.js`, `src/board/index.js`,
`src/board/render.js`, `src/board/views.js`)

- `buildModel` marks registry-backed rows archived and filters them out after
  workspace/RAM sorting, so the visible order and row identity are unchanged.
  A live pane whose ledger row is archived is hidden the same way.
- `--all` now also reveals archived rows; `--archived` is an explicit alias.
  The TUI `h` key toggles them, with a matching help entry.
- Archived rows carry a dim `[archived]` badge in list views and the cards
  header. `archived` / `archivedAt` are part of the JSON row shape.

## Verification

```
node --test test/retention.test.js
# 13 tests, 13 pass

node --test test/board.test.js test/roostrd.test.js test/retention.test.js
# 175 tests, 175 pass

env -u HERDR_ENV ./verify.sh
# ALL CHECKS PASSED
```

## T3 note

T3 0.1.12 exposes no thread archive command. This package therefore archives in
Roostr only: the registry row is hidden and flagged, while the T3 thread and its
sqlite history are left alone. When a later T3 CLI exposes an archive field or
command, the daemon's `archiveStaleT3()` is the single place to call it, next to
the existing `archivedAt` write. T3-side thread storage will keep growing until
then.

## Files

Owned files implemented: `src/registry.js`, `src/board/collect.js`,
`src/roostrd.js`, `test/retention.test.js`, this report.

The board toggle/badge also needed `src/board/model.js`,
`src/board/index.js`, `src/board/render.js` and `src/board/views.js`, which were
not in the brief's `owns` list.

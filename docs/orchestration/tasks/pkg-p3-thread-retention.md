# Package Brief: `pkg-p3-thread-retention`

## Objective
Stop terminal t3 worker rows and threads from piling up forever without breaking a resume handle. Archive a terminal t3 worker on an age threshold, never a live or pending one, and hide archived rows from the default board.

## Owned Files (`owns`)
- `src/registry.js`
- `src/board/collect.js`
- `src/roostrd.js`
- `test/retention.test.js` (new)
- `docs/orchestration/reports/pkg-p3-thread-retention.md`

## Behavior

1. **Registry flag**: `archived: true`, `archivedAt`, validated like the other worker fields, and preserved by `listWorkers`/`upsertWorker`. Add `roostr registry archive <id>` and `roostr registry unarchive <id>` that refuse a `working` or `waiting-approval` worker.
2. **Age sweep (`src/roostrd.js`)**: during the tick, archive `t3` workers in `done` or `failed` whose `updatedAt` is older than `ROOSTR_THREAD_RETENTION_DAYS` (default 7, `0` disables). Skip any worker with a pending approval. Record `archivedAt` and emit `worker.done` with `note: "archived"` once.
3. **Board**: archived rows are hidden by default. Add an `--all`/`showArchived` collection option and a TUI toggle that shows them with an `[archived]` badge. Keep RAM sorting and row identity unchanged.
4. **T3 note**: 0.1.12 exposes no archive command, so this is a Roostr-side flag. Leave the T3 thread untouched and document that in the report for the later T3 archive field.

## Verification
- `node --test test/retention.test.js`
- `node --test test/board.test.js test/roostrd.test.js test/retention.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies.
- Never archive `working` or `waiting-approval`, and never archive a worker whose approval is still pending.
- Default behavior for a fresh install must hide nothing until the threshold passes.

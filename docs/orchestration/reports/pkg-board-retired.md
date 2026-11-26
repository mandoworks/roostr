# Work Package Report: pkg-board-retired

## Summary
Implemented default hiding of terminal headless workers (`mode === 'headless'` with `status === 'done' || status === 'failed'`) in the board model, added a `N retired (h)` footer indicator when hidden, and added the `roostr registry archive-terminal` CLI subcommand.

## Changes
- `src/board/model.js`:
  - Added `isRetiredHeadless(r)` (`r.mode === 'headless' && (r.status === 'done' || r.status === 'failed')`).
  - Excluded non-archived terminal headless rows from `visibleRows` when `showArchived` is false, and revealed them when `showArchived` is true.
  - Added `retiredCount` to the returned model object.
- `src/board/render.js`:
  - Added `model.retiredCount ? C.dim(\`${model.retiredCount} retired (h)\`) : ''` to both the full and compact footer lines.
- `src/registry.js`:
  - Added `archiveTerminalWorkers(options)` using `mutateRegistry` to mark all non-archived `done` and `failed` entries as `archived: true, archivedAt: now, updatedAt: now`.
  - Added `roostr registry archive-terminal` CLI subcommand (supports `--json`) and updated `USAGE` and exports.
- `test/worker-first-tui.test.js`:
  - Added unit test verifying terminal headless workers are hidden by default, `retiredCount` is reported in the footer, and `showArchived: true` reveals them.
- `test/registry.test.js`:
  - Added unit test for `roostr registry archive-terminal` verifying it archives non-archived `done`/`failed` workers, skips `working` and already-archived workers, and prints the archived count.

## Verification
- `node --test test/worker-first-tui.test.js test/board.test.js test/registry.test.js`: 152/152 passed (0 failures).
- `env -u HERDR_ENV ./verify.sh --public`:
  - Zero dependency audit, manifest, public repo hygiene (no em dashes, no shell execution), and smoke checks passed.
  - Full test suite reported failures in off-limits test files (`test/retention.test.js` and `test/tui-overhaul.test.js`) where existing fixtures use `done`/`failed` headless rows without `showArchived: true`, plus a pre-existing `dashboard/src/auth.js` missing module in `test/approval-suggestions.test.js`.

RETIRED_DONE

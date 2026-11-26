# Work Package: pkg-board-retired · Hide terminal headless workers by default + archive-terminal CLI

## Scope & Owned Files
- Worktree: `.worktrees/pkg-board-retired` (branch `crew/pkg-board-retired`)
- Owned files (touch ONLY these):
  - `src/board/model.js`
  - `src/board/render.js`
  - `src/registry.js`
  - `test/worker-first-tui.test.js`
  - `test/registry.test.js`
  - `docs/orchestration/reports/pkg-board-retired.md`
- Off-limits: all other files.

## Objective
1. In `src/board/model.js`, treat terminal headless workers (`row.mode === 'headless' && (row.status === 'done' || row.status === 'failed')`) as retired: keep them out of the default `visibleRows` when `showArchived` is false, and show them when `showArchived` is true (toggled by `h` / `--archived`). Track `retiredCount` on the returned model so `src/board/render.js` can show e.g. `N retired (h)` in the header/footer when hidden. Update any existing tests in `test/worker-first-tui.test.js` (or `test/board.test.js` only if needed, though prefer `test/worker-first-tui.test.js`) that expect `done`/`failed` rows to pass `showArchived: true`, and add a new test verifying terminal headless rows are hidden by default and revealed with `showArchived: true`.
2. In `src/registry.js`, add a CLI subcommand `roostr registry archive-terminal` that marks all non-archived `done` and `failed` entries in the registry as `archived: true, archivedAt: now` (using the existing locked write path) and prints the archived count. Add a unit test in `test/registry.test.js`.
3. Follow repo hygiene: no em-dash characters anywhere, no shell execution.

## Acceptance & Verification
1. Run `node --test test/worker-first-tui.test.js test/board.test.js test/registry.test.js` and `env -u HERDR_ENV ./verify.sh --public` and confirm 0 failures.
2. Commit your changes on branch `crew/pkg-board-retired`.
3. Write your completion report to `docs/orchestration/reports/pkg-board-retired.md` ending with `RETIRED_DONE`.

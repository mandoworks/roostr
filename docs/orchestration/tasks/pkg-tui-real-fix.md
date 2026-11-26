# Work Package: pkg-tui-real-fix · Exact tokscale, closable orchestrators, live orchestrator metrics

## Scope & Owned Files
- Worktree: `.worktrees/pkg-tui-real-fix` (branch `crew/pkg-tui-real-fix`)
- Owned files (touch ONLY these):
  - `src/registry.js`
  - `src/board/model.js`
  - `src/board/collect.js`
  - `src/board/render.js`
  - `src/board/index.js`
  - `src/tokscale.js`
  - `test/board.test.js`
  - `test/tui-overhaul.test.js`
  - `test/registry.test.js`
  - `docs/orchestration/reports/pkg-tui-real-fix.md`
- Off-limits: all other files.

## Objective
1. **Exact-session tokscale only (`src/tokscale.js`, `src/board/model.js`)**: Never stamp workspace-wide tokscale totals onto individual worker rows that don't have a matching session ID. Only join tokscale by exact `session` ID (leave `?` when absent).
2. **Allow closing/archiving orchestrators (`src/registry.js`, `src/board/index.js`, `src/board/render.js`)**:
   - In `src/registry.js`, allow `archiveWorker(id)` to archive orchestrator rows (`role === 'orchestrator' || mode === 'orchestrator'`) even if their state is `'working'` or `'idle'`.
   - In `src/board/index.js` and `src/board/render.js`, when the user confirms `Delete` (`y`) on an orchestrator row (or clicks `Close / Archive` in the orchestrator right-click menu), stop its active workers AND archive the orchestrator row via `registry.archiveWorker(node.id)` so it disappears from the active board.
3. **Live RAM / ctx / tokens / cost on orchestrator rows (`src/board/model.js`, `src/board/render.js`)**:
   - When building a registered orchestrator row (`role === 'orchestrator'`), match it against live panes/agents in `snap` (by `paneId`, case-insensitive `name`/`label`, or unique `cwd` match) and copy live `ram`, `ctx`, `tokens`, `cost`, `model`, and `status` onto the orchestrator row so `render.js` displays real live metrics on the orchestrator line.
4. **Header workspace leak & `[view: line]` single-line invariant (`src/board/render.js`)**:
   - Never show an unrelated Herdr workspace name (like `the-memorial-garden`) in `crewTitle` when `--all` is active.
   - In `[view: line]`, never wrap the task line onto a second line below the row (clip to `taskW` on the same line).
5. **Tests & hygiene**: Add regression tests for all 4 fixes, no em-dash characters, no shell execution.

## Acceptance & Verification
1. Run `env -u HERDR_ENV ./verify.sh --public` and confirm `ALL CHECKS PASSED`.
2. Commit your changes on branch `crew/pkg-tui-real-fix`.
3. Write your completion report to `docs/orchestration/reports/pkg-tui-real-fix.md` ending with `REAL_FIX_DONE`.

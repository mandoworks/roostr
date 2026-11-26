# Work Package: pkg-tui-minimal · Clean, minimal standalone-first TUI redesign

## Scope & Owned Files
- Worktree: `.worktrees/pkg-tui-minimal` (branch `crew/pkg-tui-minimal`)
- Owned files (touch ONLY these):
  - `src/board/render.js`
  - `src/board/model.js`
  - `src/board/views.js`
  - `src/board/index.js`
  - `src/board/collect.js`
  - `src/runner.js`
  - `test/board.test.js`
  - `test/tui-overhaul.test.js`
  - `test/tui-edges.test.js`
  - `test/worker-first-tui.test.js`
  - `docs/orchestration/reports/pkg-tui-minimal.md`
- Off-limits: all other files.

## Objective
Implement all 3 packages from `docs/orchestration/reports/pkg-tui-audit.md`:
1. **Strip dead Herdr UI (`src/board/render.js`, `src/board/index.js`, `src/board/views.js`)**: Remove `[tags: ...]`, `[B backups]`, `[X respawn]`, `[L log]` from `menuBar` (keep `[A approvals]`, `[S spawn]`, `[K skills]`, `[o options]`, `[d today]`, `[? keys]`, `[r refresh]`). Fix `crewTitle` to use crew name / `scopeLabel` / `path.basename(process.cwd())` instead of unrelated Herdr workspace names. Remove duplicate footer counts and noisy legend. Make `e` task edit update headless registry (`registry.updateStatus`) and disallow editing synthetic orchestrator rows.
2. **Fix table layout & alignment (`src/board/render.js`, `src/board/model.js`)**: Align `head` with row `mark` width, only show `task line` header when tasks render inline (`view === 'line'`), remove `[headless]` suffix, stop `owner` duplicating `worker` (`paneId`), render synthetic orchestrator rows cleanly without fake `working 0s · hb 0s` or colliding `? ? ?`, and auto-omit empty optional columns (`owner`, `eff`, `ctx`, `tokens`, `cost`) when all visible rows are null.
3. **Real headless metrics & minimal detail (`src/board/collect.js`, `src/board/model.js`, `src/runner.js`, `src/board/views.js`)**: Collect real child-tree RSS (`ram.treeRss`) for live headless workers in `collect.js` and `runner.js` (`samplePidRssKb`), prefer live `headlessRss` in `model.js`, and make `detailBox` minimal (omit empty/`?` lines, omit `?` sub-segments, omit `[f focus]` for headless/synthetic rows).
4. Update affected TUI tests and add regression tests. Keep zero em-dash characters and zero shell execution.

## Acceptance & Verification
1. Run `env -u HERDR_ENV ./verify.sh --public` and confirm `ALL CHECKS PASSED`.
2. Commit your changes on branch `crew/pkg-tui-minimal`.
3. Write your completion report to `docs/orchestration/reports/pkg-tui-minimal.md` ending with `TUI_MINIMAL_DONE`.

# Work Package Report: pkg-tui-real-fix

## Summary of Changes

1. **Exact-session tokscale only (`src/tokscale.js`, `src/board/collect.js`, `src/board/model.js`)**
   - Removed workspace-wide tokscale fallback from `headlessRow` and `buildModel` in `src/board/model.js` so worker rows only join tokscale by exact `session` ID (leaving `?` when absent).
   - Stopped polling `tokscale.workspaces()` in `src/board/collect.js` and `src/tokscale.js`.

2. **Allow closing/archiving orchestrators (`src/registry.js`, `src/board/index.js`, `src/board/render.js`)**
   - Updated `archiveWorker` and `unarchiveWorker` in `src/registry.js` to allow orchestrator records (`role === 'orchestrator' || role === 'head-honcho' || mode === 'orchestrator'`) to be archived regardless of `'working'` or `'idle'` state.
   - Added `[x] Close / Archive` (`ctx:archive-orchestrator`) to `contextMenuLines` in `src/board/render.js` for orchestrator rows.
   - Wired `executeStopPlan` in `src/board/index.js` for both `Delete` (`y`) confirmation and `Close / Archive` (`x` / context menu click) to stop active workers and archive the orchestrator via `registry.archiveWorker`.

3. **Live RAM / ctx / tokens / cost on orchestrator rows (`src/board/model.js`, `src/board/render.js`)**
   - Matched registered orchestrator rows in `buildModel` against live panes/agents in `snap` (by `paneId`, case-insensitive `name`/`label`, or unique `cwd` match) and copied live `ram`, `ctx`, `tokens`, `cost`, `model`, and `status`.
   - Updated orchestrator row rendering in `src/board/render.js` to display live `model`, `ram`, `ctx`, `tokens`, and `cost` metrics on the orchestrator line.

4. **Header workspace leak & `[view: line]` single-line invariant (`src/board/render.js`)**
   - Scoped `crewTitle` when `scopeLabel === 'all'` to only consider crews matching `process.cwd()`, preventing unrelated Herdr workspace names from appearing in the header.
   - Updated `below = view !== 'line'` in `src/board/render.js` so `[view: line]` never wraps task lines onto a second line below the row.

5. **Regression tests (`test/board.test.js`, `test/tui-overhaul.test.js`, `test/registry.test.js`)**
   - Added regression tests covering all four fixes.

## Verification

- Ran `env -u HERDR_ENV ./verify.sh --public` -> `ALL CHECKS PASSED`.

REAL_FIX_DONE

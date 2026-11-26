# Completion Report: pkg-tui-minimal

## Summary
Implemented the clean, minimal, standalone-first TUI redesign across all three packages from `docs/orchestration/reports/pkg-tui-audit.md` inside `.worktrees/pkg-tui-minimal` on branch `crew/pkg-tui-minimal`.

## Changes

### 1. Strip dead Herdr UI (`src/board/render.js`, `src/board/index.js`, `src/board/views.js`)
- Removed `[tags: ...]`, `[edit task]`, `[L log]`, `[B backups]`, and `[X respawn]` from `menuBar`, keeping `[view: ...]`, `[scope: ...]`, `[A approvals]`, `[S spawn]`, `[K skills]`, `[o options]`, `[O orchestrate]` (when enabled), `[usage: ...]` (when provider present), `[d today]`, `[? keys]`, and `[r refresh]`.
- Fixed `crewTitle(model)` to prefer crew names, then `model.scopeLabel` (when not `'all'`), then `path.basename(process.cwd())`, never surfacing unrelated Herdr workspace labels.
- Stripped duplicate status counts, `today` spend, `via tokscale`, `hiddenPanes`, and noisy symbol legend from the footer, leaving a minimal shortcut bar (`↑↓ select · ↵ logs · D detail · S spawn · ? keys · q quit`, plus `N retired (h)` when non-zero).
- Updated `e` / `edit` in `src/board/index.js` to persist headless task edits via `registry.updateStatus(row.paneId, { task })` and disallow editing synthetic orchestrator rows.
- Marked Herdr-only shortcuts (`R / B`, `X`, `L`) as `(Herdr, optional)` in `helpLines`.

### 2. Table layout & alignment (`src/board/render.js`, `src/board/model.js`)
- Indented the table header by 5 spaces (`indent + 2`) to align with child row `'   └ '` prefixes and included the 5-cell gutter in `fitColumns` width calculations.
- Restricted the `task line` header to `view === 'line'` so `auto` and `wrap` views do not show a header over empty space.
- Removed `[headless]` and `[reported]` suffixes from `rowCells` and stopped `owner` from duplicating `paneId` on headless rows without an owner.
- Rendered synthetic orchestrator rows cleanly (`▾ 🐓 <name>  <summary>`) without fake `working 0s · hb 0s` or `? ? ?` metric cells, and omitted `?` cells on real orchestrator rows.
- Added `isOptionalColumnEmpty()` in `fitColumns()` to auto-omit `owner`, `eff`, `ctx`, `tokens`, `cost`, and `tag` when all visible non-synthetic rows have null/empty values.

### 3. Real headless metrics & minimal detail (`src/board/collect.js`, `src/board/model.js`, `src/runner.js`, `src/board/views.js`)
- Updated `samplePidRssKb` in `src/runner.js` to measure the full child process tree via `ram.treeRss(table, target)` primarily, falling back to `/proc/<pid>/status` on Linux when not in the process table.
- Added `headlessTreeRss` in `src/board/collect.js` (mutating `ramCache` in place) to measure live child-tree RSS for active headless workers, read headless reports, and pass `tokscale` session data into `buildModel`.
- Updated `headlessRow` and `buildModel` in `src/board/model.js` to prefer live `headlessRss[entry.id]` and populate `tokens`/`cost`/`ctx` from reports or matching `tokscale` sessions.
- Updated `detailBox` in `src/board/views.js` to omit empty/`?` rows (`owner`, `task`, `tool`, `ram`, `log tail`, `resume` for headless, `role`, `about`, `usage`), omit `?` sub-segments (`host ?`, `model ?`, `effort ?`, `started ?`, `heartbeat ?`, `? (<kind>)`), and omit `[f focus]` for headless, synthetic, or offline-Herdr rows.

## Verification
- `node --test test/board.test.js test/tui-overhaul.test.js test/tui-edges.test.js test/worker-first-tui.test.js test/runner.test.js`: 183 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh --public` (with `NODE_PATH` pointing to main workspace `dashboard/node_modules` because `node_modules` is gitignored in the worktree): `ALL CHECKS PASSED`.

## Owned Files Modified
- `src/board/render.js`
- `src/board/model.js`
- `src/board/views.js`
- `src/board/index.js`
- `src/board/collect.js`
- `src/runner.js`
- `test/board.test.js`
- `test/tui-overhaul.test.js`
- `test/worker-first-tui.test.js`
- `docs/orchestration/reports/pkg-tui-minimal.md`

TUI_MINIMAL_DONE

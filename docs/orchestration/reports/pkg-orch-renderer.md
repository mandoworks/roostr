# Completion Report: pkg-orch-renderer

## Summary
Implemented permanent orchestrators, live worker metrics, tokscale workspace fallback, group stop confirmation, P pane mode, and orchestrator detail drawer in `crew/pkg-orch-renderer`:

- **Permanent orchestrators** (`src/board/render.js`, `src/board/views.js`):
  - Orchestrator sections render with `▾ 🐓 <Name> 🐓   N workers · M blocked/failed` (plus `· <task>` when present and `· live` / `· idle`), with no status timer, no `hb`, no `?` metric cells, and no model/ram/cost from the orchestrator record.
  - Top bar and `banner()` count `model.workerRows` only and label orchestrators as `jefas`.
- **Worker table and live metrics** (`src/board/model.js`, `src/board/render.js`, `src/board/views.js`):
  - Columns: `state | worker | model | eff | skills | ram | cost | ctx | tokens | tag` (removed `owner` column and duplicate `hb` from worker state).
  - Mapped `skills`, `skillsRead`, and `modelStats` into `headlessRow`; detail drawer shows `recorded: <model> <n> runs, <pct>% first try` when `modelStats` exists.
  - `ctx`, `tokens`, and `cost` render `?` dim when unknown and auto-drop only for narrow widths.
- **Tokscale workspace fallback** (`src/tokscale.js`, `src/board/collect.js`, `src/board/model.js`):
  - Added cached `workspaces(now)` query using `--group-by workspace,model` with 5-minute TTL.
  - `collect.js` passes workspace totals into `buildModel`; `model.js` matches `entry.cwd` to `workspaceKey` when session-level tokscale data is absent.
- **Stop orchestrator group** (`src/board/index.js`, `src/board/views.js`):
  - Double-click opens the detail drawer; `Delete` arms footer confirmation for orchestrators (`stop jefa 🐓 <Name> 🐓 and N workers? y confirm · n cancel`) and workers (`stop <worker>? y confirm · n cancel`).
  - `y` verifies pids via `_views.verifyProcess(row)` before `SIGTERM`, stops workers first, keeps the orchestrator identity as `idle`, and reports `stopped X · refused Y · no pid Z`.
- **Pane mode (`P`)** (`src/board/index.js`, `src/board/render.js`, `src/board/views.js`):
  - `P` toggles between worker mode and flat pane mode (`pane | workspace | agent | state | model | ram`).
  - Provider subview cycling moved from `P` to `[`.
- **Orchestrator detail drawer** (`src/board/views.js`):
  - Shows only non-empty fields and actions `[n rename]`, `[S spawn]`, `[space fold]`, `[Del stop group]`, `[esc close]`.

## Verification
- `node --test test/board.test.js test/tui-edges.test.js test/worker-first-tui.test.js test/orchestrator-model.test.js`: 159/159 passed (0 failures).
- `env -u HERDR_ENV ./verify.sh --public`: syntax check, manifest, zero-dependency audit, public repo hygiene, and standalone smoke all passed. In unit tests, `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` failed due to missing `dashboard/node_modules` in the worktree, and `test/tui-overhaul.test.js` (outside this package's owned files) had 2 assertions expecting the legacy `orch · 4 workers` header.

ORCH_RENDERER_DONE

# Work Package: pkg-orch-renderer · Permanent orchestrators, live worker metrics, stop group, P pane mode

## Scope & Owned Files
- Worktree: `.worktrees/pkg-orch-renderer` (branch `crew/pkg-orch-renderer`)
- Owned files (touch ONLY these):
  - `src/board/render.js`
  - `src/board/views.js`
  - `src/board/index.js`
  - `src/board/model.js`
  - `src/board/collect.js`
  - `src/tokscale.js`
  - `test/board.test.js`
  - `test/tui-edges.test.js`
  - `test/worker-first-tui.test.js`
  - `test/orchestrator-model.test.js`
  - `docs/orchestration/reports/pkg-orch-renderer.md`
- Off-limits: all other files.
- Depends on `pkg-orchestrator-model`, which adds `isOrchestrator`, `orchestratorKind`, `model.workerRows`, `model.paneRows`, `model.orchestratorCount`, `model.workerCount`, `model.paneCount`, and optional worker `name`.

## Vocabulary and lifecycle
- Orchestrator, jefa, jefe, boss: the named agent in charge of spawning workers. The UI may use `jefa` where space is short, for example `2 jefas · 5 workers`, and `orchestrator` in full sentences.
- Orchestrators are permanent. They always have a proper name, and they are never removed from the board because they are idle, stale, childless, done or failed. Only an explicit archive action hides one.
- Workers are ephemeral. Their rows retire when they are done or failed.
- A worker `name` is an optional fun alias. When missing, display the worker id. Never block anything on a missing name.

## Objective
1. Orchestrator sections (permanent)
   - Header: `▾ 🐓 <Name> 🐓   N workers · M blocked/failed`, plus `· <task>` when a task exists.
   - Optionally append `· live` when the heartbeat is fresh, or `· idle` otherwise. Never use `ended` and never hide an orchestrator for being stale.
   - No status timer, no `hb`, no `?` metric cells, and no model, ram or cost values taken from the orchestrator record.
   - An orchestrator with zero workers still renders as `🐓 Name 🐓  0 workers`.
   - Orchestrators start open. Only a heavy group may fold.
2. Worker table and live metrics
   - Columns: `state | worker | model | eff | skills | ram | cost | ctx | tokens | tag`.
   - Remove the `owner` column. The section header is the owner.
   - Remove the duplicate ` · hb <age>` from worker state. The status age already carries it.
   - `worker` shows the optional `name` when present, else the id. When both exist and width allows, show `Name` with the id dim in parentheses. The detail drawer always shows the id and the copy-id action.
   - Show `ctx`, `tokens` and `cost` columns even when some rows are unknown. Render `?` dim for unknown values. Auto-drop columns only for narrow widths, in this order: `tag`, `tokens`, `ctx`, `skills`, `cost`, `eff`, `ram`.
   - `src/board/model.js`: map `skills`, `skillsRead`, and `modelStats` from the registry entry into `headlessRow`. `skills` displays as `read/total` and is also shown in the detail drawer.
   - The worker detail drawer shows `model`, `effort`, `skills`, `ctx`, `tokens`, `cost`, and `recorded: <model> <n> runs, <pct>% first try` when `modelStats` exists. Never invent success values.
   - Top bar and `banner()` count `model.workerRows` only. Orchestrators never inflate `working`. Count orchestrators as `jefas` in the top bar.
3. Tokscale for workers
   - `src/tokscale.js`: add a cached `workspaces(now)` query using `--group-by workspace,model`. Parse `workspaceKey`, `workspaceLabel`, `client`, `model`, `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`, and `cost`. Cache for the same 5 minute window as the existing session query.
   - `src/board/collect.js`: pass the workspace totals into `buildModel` for live boards. Do not block a frame on the first slow call; use the last cached result.
   - `src/board/model.js`: when a worker has no session-level tokscale match, match `entry.cwd` to `workspaceKey` (exact resolved path, then parent repository fallback for legacy rows) and use those tokens and cost. Mark the source as `tokscale`.
   - `ctx` remains report or screen data only. Show `?` when absent. Do not claim a context percentage from tokens alone.
4. Stop an orchestrator group (double click + Delete)
   - Double-click any row opens the detail drawer. Remove the old double-click focus behaviour; `f` remains the explicit focus key in pane mode.
   - Press `Delete` on a selected orchestrator to arm a confirmation: `stop jefa 🐓 <Name> 🐓 and N workers? y confirm · n cancel`.
   - Press `Delete` on a selected worker to arm: `stop <worker>? y confirm · n cancel`.
   - On `y`: for every target row with a pid, call `_views.verifyProcess(row)` and only send `SIGTERM` when it passes. For a live pane orchestrator, close its Herdr pane. Stop its workers first.
   - After stopping, keep the orchestrator identity: set it to `idle`, never archive it. Its ephemeral workers may be marked done.
   - Report the result in one line: `stopped X · refused Y · no pid Z`.
   - `n`, `Esc` or any other key cancels without stopping anything.
   - Right-click menu adds `[Del] Stop group` for orchestrators and `[Del] Stop` for workers.
   - The confirmation must be visible in the footer and must never fire from a single keypress.
5. Pane mode (`P`)
   - `P` toggles between worker mode (default) and pane mode.
   - Pane mode renders a flat table from `model.paneRows`: `pane | workspace | agent | state | model | ram`, with the full pane id first and readable.
   - `y` copies the selected pane id. `f` focuses the pane. `Enter` opens the log tail. `D` opens the detail drawer. Right-click offers tail, detail, copy id, copy resume, focus, stop, and close pane.
   - Pressing `P` again returns to worker mode.
   - `p` (lowercase) cycles the provider subview, as requested. Provider cycling moves to `[` on the keyboard and stays on the clickable `usage:` item and in the options drawer. `P` must not be bound to subview any more.
   - `--panes show` starts in pane mode, `--panes hide` starts in worker mode. Pane rows never mix into the worker tree.
   - Footer in pane mode: `↑↓ select · ↵ logs · y copy id · f focus · D detail · P workers · ? keys · q quit`.
   - Empty pane mode: dim `no live Herdr panes · P workers`.
   - Add a minimal `P panes` or `P workers` menu item when pane rows exist or pane mode is active.
6. Orchestrator detail drawer (`detailBox` in `src/board/views.js`)
   - Orchestrator variant shows only non-empty fields: `cwd`, `workers`, `blocked`, `task`, `about`, `model`, `effort`, `session`, `live/idle`.
   - Actions: `[n rename]`, `[S spawn]`, `[space fold]`, `[Del stop group]`, `[esc close]`.
   - Never show `[f focus]`, `ram ?`, `resume fresh`, or `usage ?` for an orchestrator.
   - Worker variant follows the same omit-empty rule and adds `[Del stop]`.
7. Tests
   - Orchestrator permanence: an orchestrator with 0 workers and state `done` still renders. No `hb`, no `working >=`. Top bar shows `jefas`, not workers.
   - Worker lifecycle: a done worker stays hidden; an active worker with a `name` renders the name, and a worker without one renders its id.
   - Metrics: `ctx`, `tokens`, `cost` columns appear with `?` for unknown rows; `skills` shows `read/total`; a mocked tokscale workspace match fills tokens and cost from `cwd`.
   - Stop group: Delete arms a confirmation; `n` cancels; `y` calls SIGTERM only for verified pids; the orchestrator identity remains after the stop.
   - Pane mode: `P` toggles, pane ids render, `P workers` hint appears.
   - Orchestrator detail: no `?`, no `resume fresh`, no `[f focus]`, and Stop group is present.
   - Update existing board and tui tests that assumed the old mixed table.

## Acceptance & Verification
1. Run `node --test test/board.test.js test/tui-edges.test.js test/worker-first-tui.test.js test/orchestrator-model.test.js` and confirm 0 failures.
2. Run `env -u HERDR_ENV ./verify.sh --public` and confirm no new failures. A missing `dashboard/node_modules` or `web/node_modules` in the worktree is acceptable only when it is the same pre-existing environment gap.
3. Commit your changes on branch `crew/pkg-orch-renderer`.
4. Write your completion report to `docs/orchestration/reports/pkg-orch-renderer.md` ending with `ORCH_RENDERER_DONE`.

## Hygiene
- Zero em-dash characters.
- No absolute machine paths in tracked docs.
- Use `ui.strWidth` and `ui.clip` for every line so narrow terminals never wrap.
- Plain Node.js, zero npm dependencies.

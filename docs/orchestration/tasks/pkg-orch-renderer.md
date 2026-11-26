# Work Package: pkg-orch-renderer · Orchestrator-first board, live metrics, stop group, P pane mode

## Scope & Owned Files
- Worktree: `.worktrees/pkg-orch-renderer` (branch `crew/pkg-orch-renderer`)
- Owned files (touch ONLY these):
  - `src/board/render.js`
  - `src/board/views.js`
  - `src/board/index.js`
  - `src/board/model.js`
  - `test/board.test.js`
  - `test/tui-edges.test.js`
  - `test/worker-first-tui.test.js`
  - `test/lead-model.test.js`
  - `docs/orchestration/reports/pkg-orch-renderer.md`
- Off-limits: all other files.
- Depends on `pkg-lead-model`, which adds `isLead`, `leadKind`, `model.workerRows`, `model.paneRows`, `model.leadCount`, `model.workerCount`, and `model.paneCount`.

## Vocabulary
- `lead` is only the internal model flag from P1. The UI never prints the word. The UI says `orchestrator` or shows the rooster header.
- An orchestrator is an ephemeral interactive session, not a headless worker process. It can end at any time. A finished or stale orchestrator must not keep a permanent `working` row.
- A headless worker is an ephemeral process. A heartbeat is a liveness hint, not a permanent identity.

## Objective
1. Orchestrator sections are ephemeral
   - Header: `▾ 🐓 <Name> 🐓   N workers · M blocked/failed`, plus `· live` or `· ended`, plus `· <task>` when a task exists.
   - `live` means a heartbeat within 5 minutes, a verified live pid, or a live Herdr pane. `ended` means state done or failed, or no liveness evidence.
   - No status timer, no `hb`, no `?` metric cells, and no model, ram or cost values taken from the orchestrator record.
   - An `ended` orchestrator with no workers is hidden from the default view. An `ended` orchestrator with workers stays visible with `· ended`, because its workers may still need attention.
   - Orchestrators start open. Only a heavy group may fold.
2. Worker table and live metrics
   - Columns: `state | worker | model | eff | skills | ram | cost | ctx | tokens | tag`.
   - Remove the `owner` column. The section header is the owner.
   - Remove the duplicate ` · hb <age>` from worker state. The status age already carries it.
   - Show `ctx`, `tokens` and `cost` columns even when some rows are unknown. Render `?` dim for unknown values. Auto-drop columns only for narrow widths, in this order: `tag`, `tokens`, `ctx`, `skills`, `cost`, `eff`, `ram`.
   - `src/board/model.js`: map `skills`, `skillsRead`, and `modelStats` from the registry entry into `headlessRow`. Today they are dropped. `skills` displays as `read/total` and is also shown in the detail drawer.
   - `src/board/model.js`: fill `modelStats` for headless rows from the same advisor stats path the pane rows use, keyed by task, effort and model. If no stats are available, leave it null.
   - The worker detail drawer shows `model`, `effort`, `skills`, `ctx`, `tokens`, `cost`, and `recorded: <model> <n> runs, <pct>% first try` when `modelStats` exists. Never invent success values.
   - Top bar and `banner()` count `model.workerRows` only. Leads never inflate `working`.
3. Stop an orchestrator group (double click + Delete)
   - Double-click any row opens the detail drawer. Remove the old double-click focus behaviour; `f` remains the explicit focus key in pane mode.
   - Press `Delete` on a selected orchestrator to arm a confirmation: `stop 🐓 <Name> 🐓 and N workers? y confirm · n cancel`.
   - Press `Delete` on a selected worker to arm: `stop <worker>? y confirm · n cancel`.
   - On `y`: for every target row with a pid, call `_views.verifyProcess(row)` and only send `SIGTERM` when it passes. For a live pane orchestrator, close its Herdr pane. For an orchestrator with no pid, mark it ended and archive it after its workers are stopped.
   - Report the result in one line: `stopped X · refused Y · no pid Z`.
   - `n`, `Esc` or any other key cancels without stopping anything.
   - Right-click menu adds `[Del] Stop group` for orchestrators and `[Del] Stop` for workers.
   - The confirmation must be visible in the footer and must never fire from a single keypress.
4. Pane mode (`P`)
   - `P` toggles between worker mode (default) and pane mode.
   - Pane mode renders a flat table from `model.paneRows`: `pane | workspace | agent | state | model | ram`, with the full pane id first and readable.
   - `y` copies the selected pane id. `f` focuses the pane. `Enter` opens the log tail. `D` opens the detail drawer. Right-click offers tail, detail, copy id, copy resume, focus, stop, and close pane.
   - Pressing `P` again returns to worker mode.
   - `p` (lowercase) cycles the provider subview, as requested. Provider cycling moves to `[` on the keyboard and stays on the clickable `usage:` item and in the options drawer. `P` must not be bound to subview any more.
   - `--panes show` starts in pane mode, `--panes hide` starts in worker mode. Pane rows never mix into the worker tree.
   - Footer in pane mode: `↑↓ select · ↵ logs · y copy id · f focus · D detail · P workers · ? keys · q quit`.
   - Empty pane mode: dim `no live Herdr panes · P workers`.
   - Add a minimal `P panes` or `P workers` menu item when pane rows exist or pane mode is active.
5. Orchestrator detail drawer (`detailBox` in `src/board/views.js`)
   - Orchestrator variant shows only non-empty fields: `cwd`, `workers`, `blocked`, `task`, `about`, `model`, `effort`, `session`, `live/ended`.
   - Actions: `[n rename]`, `[S spawn]`, `[space fold]`, `[Del stop group]`, `[esc close]`.
   - Never show `[f focus]`, `ram ?`, `resume fresh`, or `usage ?` for an orchestrator.
   - Worker variant follows the same omit-empty rule and adds `[Del stop]`.
6. Tests
   - Orchestrator header: no `hb`, no `working >=`, shows `live` or `ended`, and an ended childless orchestrator is hidden by default.
   - Metrics: `ctx`, `tokens`, `cost` columns appear with `?` for unknown rows; `skills` shows `read/total`; `effort` and `model` render.
   - Stop group: Delete arms a confirmation; `n` cancels; `y` calls SIGTERM only for verified pids; an orchestrator stop includes its children.
   - Pane mode: `P` toggles, pane ids render, `P workers` hint appears.
   - Lead detail: no `?`, no `resume fresh`, no `[f focus]`, and Stop group is present.
   - Update existing board and tui tests that assumed the old mixed table.

## Acceptance & Verification
1. Run `node --test test/board.test.js test/tui-edges.test.js test/worker-first-tui.test.js test/lead-model.test.js` and confirm 0 failures.
2. Run `env -u HERDR_ENV ./verify.sh --public` and confirm no new failures. A missing `dashboard/node_modules` or `web/node_modules` in the worktree is acceptable only when it is the same pre-existing environment gap.
3. Commit your changes on branch `crew/pkg-orch-renderer`.
4. Write your completion report to `docs/orchestration/reports/pkg-orch-renderer.md` ending with `ORCH_RENDERER_DONE`.

## Hygiene
- Zero em-dash characters.
- Use `ui.strWidth` and `ui.clip` for every line so narrow terminals never wrap.
- Plain Node.js, zero npm dependencies.

# Work Package: pkg-orch-renderer · Orchestrator-first board and P pane mode

## Scope & Owned Files
- Worktree: `.worktrees/pkg-orch-renderer` (branch `crew/pkg-orch-renderer`)
- Owned files (touch ONLY these):
  - `src/board/render.js`
  - `src/board/views.js`
  - `src/board/index.js`
  - `test/board.test.js`
  - `test/tui-edges.test.js`
  - `test/worker-first-tui.test.js`
  - `docs/orchestration/reports/pkg-orch-renderer.md`
- Off-limits: all other files.
- Depends on `pkg-lead-model`, which adds `isLead`, `leadKind`, `model.workerRows`, `model.paneRows`, `model.leadCount`, `model.workerCount`, and `model.paneCount`.

## Objective
1. Orchestrator-first default view
   - Render each lead as a dedicated section header: `▾ 🐓 <Name> 🐓   N workers · M blocked/failed`, plus `· <task>` only when the lead has a task.
   - Lead headers carry no status timer, no `hb`, no `?` metric cells, and no model, ram, or cost values from the lead record.
   - Render one worker-table header per frame, indented to the child gutter, and only when at least one worker row is visible.
   - Worker columns are `state | worker | model | eff | ram | cost | ctx | tokens | tag`. Remove the `owner` column because the section header is the owner. Auto-omit optional columns when every visible worker has a null value.
   - Compute column widths across all visible workers so rows stay aligned when several leads are open.
   - Top bar and `banner()` read `model.workerRows`. Show `N orchestrators` plus `M workers`, and count working, idle, blocked, and done from workers only.
   - Empty state with no leads and no workers: `no workers running · S spawn`.
2. Pane mode (`P`)
   - `P` toggles between worker mode (default) and pane mode.
   - Pane mode renders a flat table from `model.paneRows`: `pane | workspace | agent | state | model | ram`, with the full pane id first and readable.
   - `y` copies the selected pane id. `f` focuses the pane. `↵` opens the log tail. `D` opens the detail drawer. Right-click offers tail, detail, copy id, copy resume, focus, kill, and close pane.
   - Pressing `P` again returns to worker mode.
   - `p` (lowercase) cycles the provider subview, as requested. Provider cycling moves to `[` on the keyboard and stays on the clickable `usage:` item and in the options drawer. `P` must not be bound to subview any more.
   - `--panes show` starts in pane mode, `--panes hide` starts in worker mode. Update the CLI help and options drawer copy. Pane rows never mix into the worker tree.
   - Footer in pane mode: `↑↓ select · ↵ logs · y copy id · f focus · D detail · P workers · ? keys · q quit`.
   - Empty pane mode: dim `no live Herdr panes · P workers`.
   - Add a minimal `P panes` or `P workers` menu item when pane rows exist or pane mode is active.
3. Lead detail drawer (`detailBox` in `src/board/views.js`)
   - Lead variant shows only non-empty fields: `cwd`, `workers`, `blocked`, `task`, `about`, and `session`.
   - Actions: `[n rename]`, `[S spawn]`, `[space fold]`, `[esc close]`.
   - Never show `[f focus]`, `ram ?`, `resume fresh`, or `usage ?` for a lead.
4. Interactions (`src/board/index.js`)
   - Enter on a lead toggles fold. Enter on a worker or pane opens logs.
   - `e` on a lead updates the task through `registry.updateStatus`. Do not call `herdr.renamePane` for a lead.
   - Right-click on a lead: Rename, Spawn worker, Fold/unfold, Detail, Copy id. No dead Herdr actions.
   - Keep the existing inline rename flow from `crew/pkg-orch-rename`.
5. Tests
   - Snapshot with 2 legacy headless leads and 3 workers: no `hb` or `working ≥` on lead lines, top bar shows `2 working · 1 blocked` rather than 4 working, no worker header when every lead is folded, and an aligned header when rows are visible.
   - Pane mode: render with `paneRows` shows pane ids and a `P workers` hint. If feasible, test the `P` toggle in the index state machine.
   - Lead detail: no `?`, no `resume fresh`, no `[f focus]`.
   - Update existing board and tui tests that assumed the old mixed table.

## Acceptance & Verification
1. Run `node --test test/board.test.js test/tui-edges.test.js test/worker-first-tui.test.js` and confirm 0 failures.
2. Run `env -u HERDR_ENV ./verify.sh --public` and confirm no new failures. A missing `dashboard/node_modules` or `web/node_modules` in the worktree is acceptable only when it is the same pre-existing environment gap.
3. Commit your changes on branch `crew/pkg-orch-renderer`.
4. Write your completion report to `docs/orchestration/reports/pkg-orch-renderer.md` ending with `ORCH_RENDERER_DONE`.

## Hygiene
- Zero em-dash characters.
- Use `ui.strWidth` and `ui.clip` for every line so narrow terminals never wrap.
- Plain Node.js, zero npm dependencies.

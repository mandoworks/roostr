# Work Package: pkg-lead-model · Orchestrators are leads, never headless workers

## Scope & Owned Files
- Worktree: `.worktrees/pkg-lead-model` (branch `crew/pkg-lead-model`)
- Owned files (touch ONLY these):
  - `src/registry.js`
  - `src/tasks.js`
  - `src/board/model.js`
  - `test/registry.test.js`
  - `test/standalone-orchestrator.test.js`
  - `test/tasks.test.js`
  - `test/tui-overhaul.test.js`
  - `test/lead-model.test.js` (new)
  - `docs/orchestration/reports/pkg-lead-model.md`
- Off-limits: all other files.

## Context
The live registry contains orchestrator rows with `role: "orchestrator"` and `mode: "headless"` (for example `Maceo` and `testra`), so the board renders fake `working >=18m · hb 18m` header lines and counts leads as workers. Two code paths keep writing that shape:
- `src/tasks.js` `registerOrchestratorOwner()` writes `mode: 'headless'`.
- `src/board/model.js` line 595 skips every registry entry whose `mode !== 'headless'`, and `buildTree` treats leads and workers as one list.

The invariant is: an orchestrator is a live interactive lead and is never a headless worker. Headless describes only an ephemeral worker process.

## Objective
1. Registry invariant (`src/registry.js`)
   - Add `'lead'` to `VALID_MODES` and update the CLI help line to `--mode <headless|pane|lead>`.
   - In `normalizeRecord`, when `role` is `orchestrator` or `head-honcho`:
     - a missing `mode` becomes `lead`;
     - `mode: 'headless'` is coerced to `lead` with a short comment stating orchestrators are never headless;
     - `mode: 'pane'` is preserved for a live Herdr pane lead.
   - Workers keep `headless` / `pane` unchanged.
2. Registration (`src/tasks.js`)
   - `registerOrchestratorOwner()` passes `mode: 'lead'`.
   - `tasks dispatch --owner <name>` stamps the spawned worker with that resolved owner: `owner: owner` and `orchestrator: owner`. A worker dispatched by `dis` must be selectable with `roostr wait --owner dis`. Add a regression test in `test/tasks.test.js` using a mocked `spawnHeadless`.
3. Board model (`src/board/model.js`)
   - `headlessRow()` sets `isLead` when the role is in `ORCH_ROLES` and adds `leadKind` (`orchestrator` or `head-honcho`).
   - Include registry entries with `mode === 'lead'`. Also include legacy role-based leads whose stored `mode === 'headless'`.
   - `buildTree` groups only non-lead, non-pane workers. Never put `mode === 'pane'` rows in the tree. Create a synthetic node named `unassigned` (or the configured `headName`) only when orphan workers exist.
   - Add `model.workerRows` (visible non-lead, non-pane), `model.paneRows` (all live `mode === 'pane'` rows, independent of `hidePanes`), `model.leadCount`, `model.workerCount`, and `model.paneCount`.
   - Hide leads with `state: done|failed`, no children, and `archived !== true` from the default tree. Show them only with `showArchived`. Do not count them in `retiredCount`.
   - `hereCwd` keeps a lead whose cwd matches or that owns a matching worker. A lead is never filtered out as a pane.
   - `toJson` summary adds `leads`, `workers`, and `panes` while keeping `total` for compatibility.
4. Default openness
   - Leads start open. Remove the rule that folds all leads when there are 2 or more.
   - Optional deterministic heuristic: fold a lead only when it owns more than 8 workers and the total visible worker count is above 16.
5. Tests
   - `test/registry.test.js`: orchestrator plus `headless` coerces to `lead`; `mode: 'lead'` is accepted; worker records stay `headless`.
   - `test/standalone-orchestrator.test.js`: auto-registration uses `mode: 'lead'`.
   - `test/lead-model.test.js` (new): a model with 2 legacy headless leads and 3 workers exposes `leadCount: 2`, `workerCount: 3`, nests each worker under the right lead, leaves the tree free of pane rows, populates `paneRows`, hides retired childless leads, and excludes them from `retiredCount`.
   - Update existing assertions that assumed headless orchestrators.

## Acceptance & Verification
1. Run `node --test test/registry.test.js test/standalone-orchestrator.test.js test/lead-model.test.js test/board.test.js test/tui-overhaul.test.js` and confirm 0 failures.
2. Run `env -u HERDR_ENV ./verify.sh --public` and confirm no new failures. A missing `dashboard/node_modules` or `web/node_modules` in the worktree is acceptable only when it is the same pre-existing environment gap.
3. Commit your changes on branch `crew/pkg-lead-model`.
4. Write your completion report to `docs/orchestration/reports/pkg-lead-model.md` ending with `LEAD_MODEL_DONE`.

## Hygiene
- Zero em-dash characters.
- No shell execution from the TUI.
- Plain Node.js, zero npm dependencies.

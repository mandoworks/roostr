# Work Package: pkg-orchestrator-model · Permanent orchestrators, ephemeral workers, worker names

## Scope & Owned Files
- Worktree: `.worktrees/pkg-orchestrator-model` (branch `crew/pkg-orchestrator-model`)
- Owned files (touch ONLY these):
  - `src/registry.js`
  - `src/tasks.js`
  - `src/runner.js`
  - `src/board/model.js`
  - `test/registry.test.js`
  - `test/standalone-orchestrator.test.js`
  - `test/tasks.test.js`
  - `test/tui-overhaul.test.js`
  - `test/orchestrator-model.test.js` (new)
  - `docs/orchestration/reports/pkg-orchestrator-model.md`
- Off-limits: all other files.

## Domain rules
- Orchestrators are permanent identities. They do not end and they are never removed from the board because they are idle, stale, childless, done or failed. They may be archived only by an explicit human action.
- Workers are ephemeral processes. Their rows retire when they are done or failed.
- A stored `mode: "headless"` on an orchestrator is the bug that made orchestrators appear in the worker table. Orchestrators get their own mode.
- The UI label for an orchestrator is `jefa` when space is short (for example `2 jefas · 5 workers`) and `orchestrator` in full sentences. The word `lead` is not used in user-facing copy.

## Objective
1. Registry mode (`src/registry.js`)
   - Add `'orchestrator'` to `VALID_MODES`. Final set: `headless`, `pane`, `orchestrator`.
   - Update the CLI help line to `--mode <headless|pane|orchestrator>`.
   - In `normalizeRecord`, when `role` is `orchestrator` or `head-honcho`:
     - a missing `mode` becomes `orchestrator`;
     - `mode: 'headless'` is coerced to `orchestrator` with a comment explaining why;
     - `mode: 'pane'` is preserved for a live Herdr pane orchestrator.
   - Workers keep `headless` and `pane`.
2. Worker names (optional, best effort)
   - Orchestrators always carry a proper name; their id is that name.
   - Worker names are optional fun aliases because workers are ephemeral. A worker without a name is valid and displays its id.
   - Add a `name` field to `RECORD_FIELDS` and `normalizeRecord`; add `name` to `PATCH_FIELDS` so a worker can be renamed later.
   - Add `--name <display>` to `roostr registry register` and pass it through.
   - `tasks dispatch` may draw one worker name with `require('./names').drawFor` using `config.loadConfig().config.headLanguage`, excluding the current worker and orchestrator names. Never block a dispatch when naming fails or returns nothing.
   - `runner.spawnHeadless` accepts an optional `opts.name` and writes it into the registry entry.
   - The board falls back to `id` when `name` is missing.
3. Model (`src/board/model.js`)
   - `headlessRow()` sets `name: entry.name || entry.id`, `displayName` to the same, and `isOrchestrator` when the role is in `ORCH_ROLES`. Rename the internal `isLead` idea to `isOrchestrator`; do not add a `lead` flag.
   - Include registry entries with `mode === 'orchestrator'`. Also include legacy role-based orchestrators whose stored `mode` is still `headless`.
   - `buildTree` makes every orchestrator a permanent top-level node, regardless of state, heartbeat or child count. Workers group under their orchestrator. Pane rows never enter the tree.
   - An orchestrator with zero workers still renders. Never filter an orchestrator by `state`, stale heartbeat or child count. Only `archived === true` hides it.
   - Workers remain ephemeral: done and failed headless workers stay out of the default view, as today.
   - Add `model.workerRows` (visible non-orchestrator, non-pane), `model.paneRows` (all live `mode === 'pane'` rows, independent of `hidePanes`), `model.orchestratorCount`, `model.workerCount`, and `model.paneCount`.
   - `hereCwd` keeps orchestrators whose cwd matches or that own a matching worker, and always keeps an orchestrator with a matching child.
   - `toJson` summary adds `orchestrators`, `workers`, and `panes` while keeping `total`.
4. Default openness
   - Orchestrators start open. Remove the rule that folds all orchestrators when there are 2 or more.
   - Optionally fold a single heavy group only when it owns more than 8 workers and the total visible worker count is above 16.
5. Tests
   - `test/registry.test.js`: orchestrator plus `headless` coerces to `orchestrator`; `mode: 'orchestrator'` is accepted; worker records stay `headless`; `name` persists and can be patched.
   - `test/tasks.test.js`: `dispatch --owner <name>` stamps the worker's owner and orchestrator; a provided `name` is stored, and a worker without one falls back to `id`.
   - `test/standalone-orchestrator.test.js`: auto-registration uses `mode: 'orchestrator'`.
   - `test/orchestrator-model.test.js` (new): a model with 2 legacy headless orchestrators and 3 workers exposes `orchestratorCount: 2`, `workerCount: 3`, nests each worker under the right orchestrator, keeps an orchestrator with 0 workers visible even when its state is `done`, hides a done worker, and leaves the tree free of pane rows.
   - Update existing assertions that assumed headless orchestrators or `lead` naming.

## Acceptance & Verification
1. Run `node --test test/registry.test.js test/standalone-orchestrator.test.js test/tasks.test.js test/orchestrator-model.test.js test/board.test.js test/tui-overhaul.test.js` and confirm 0 failures.
2. Run `env -u HERDR_ENV ./verify.sh --public` and confirm no new failures. A missing `dashboard/node_modules` or `web/node_modules` in the worktree is acceptable only when it is the same pre-existing environment gap.
3. Commit your changes on branch `crew/pkg-orchestrator-model`.
4. Write your completion report to `docs/orchestration/reports/pkg-orchestrator-model.md` ending with `ORCHESTRATOR_MODEL_DONE`.

## Hygiene
- Zero em-dash characters.
- No absolute machine paths in tracked docs.
- No shell execution from the TUI.

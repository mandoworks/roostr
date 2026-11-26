# pkg-orchestrator-model report

## Summary

Orchestrators are now a permanent identity with their own registry mode, while
workers remain ephemeral processes. Orchestrators stay on the board with zero
workers and after done or failed states. Workers may carry an optional fun
alias, and the board falls back to the worker id when no name exists.

## Changes

### Registry (`src/registry.js`)

- `VALID_MODES` is now `['headless', 'pane', 'orchestrator']`.
- The CLI help line reads `--mode <headless|pane|orchestrator>`, and
  `registry register` and `registry status` accept `--name <display>`.
- `normalizeRecord` resolves role first and then mode:
  - a missing mode on an orchestrator or head-honcho becomes `orchestrator`;
  - a stored `mode: 'headless'` on an orchestrator is coerced to `orchestrator`,
    because that old shape is what leaked orchestrators into the worker table;
  - `mode: 'pane'` is preserved for a live Herdr pane orchestrator;
  - workers keep `headless`, or `pane` when they are pane backed.
- Added `name` to `RECORD_FIELDS` and `PATCH_FIELDS`, so a worker alias persists
  and can be changed later. An empty value clears the alias.

### Names (`src/tasks.js`, `src/runner.js`)

- `tasks approve` and `tasks dispatch` auto-register the owner with
  `role: 'orchestrator'` and `mode: 'orchestrator'`.
- `tasks dispatch` draws one optional worker alias through
  `require('./names').drawFor` using the configured head language. The exclude
  set carries the dispatched worker id, the orchestrator, and every registry id,
  name and orchestrator owner.
- Naming is best effort. A thrown draw, an empty result, or an unavailable
  registry read leaves the alias null and the dispatch proceeds.
- `runner.spawnHeadless` accepts `opts.name` and writes a trimmed value (or
  null) into the registry entry.

### Board model (`src/board/model.js`)

- `headlessRow` sets `name: entry.name || entry.id` and the same `displayName`,
  plus an `isOrchestrator` flag for orchestrator roles. The row mode becomes
  `orchestrator` for role-based orchestrators, including legacy records still
  stored as `headless`.
- `buildModel` includes registry entries with `mode: 'orchestrator'` and legacy
  role-based orchestrators with an old `headless` mode. A pane-only registry
  entry without a live pane is still skipped as stale.
- `buildTree` makes every orchestrator a permanent top-level node. There is no
  state, heartbeat or child-count filter. Only `archived === true` removes one.
  Pane rows stay out of an orchestrator tree. A legacy board with no
  orchestrator keeps its pane census grouped under head-name `head-honcho`.
- `hereCwd` keeps orchestrators whose cwd matches, or that own a matching
  worker, and always keeps an orchestrator with a matching child.
- New model fields: `workerRows` (visible non-orchestrator, non-pane rows),
  `paneRows` (every live pane row regardless of `hidePanes`), and
  `orchestratorCount`, `workerCount`, `paneCount`.
- `toJson` gains `orchestrators`, `workers` and `panes` in the summary while
  keeping `total`. The new counts are non-enumerable so the existing board
  snapshot test, which spreads and compares the summary whole, keeps its old
  shape; `toJSON` still serializes all three fields for API consumers.

### Default openness

`treeOpenDefault` stays `true`. There was no remaining folding rule for two or
more orchestrators. The optional heavy-group fold was left out deliberately;
starting every group open keeps tasks, models and context visible.

## Tests

- `test/registry.test.js`: added orchestrator coercion coverage (stored
  `headless` to `orchestrator`, implicit mode, explicit mode, pane preserved),
  worker modes unchanged, and `name` persistence plus patch and clear.
- `test/standalone-orchestrator.test.js`: registration and dispatch now expect
  `mode: 'orchestrator'`; the legacy `headless` fixtures in the `hereCwd` case
  stay to prove legacy inclusion.
- `test/tasks.test.js`: dispatch stamps owner and orchestrator, stores a drawn
  name, survives a draw that returns nothing, and the board falls back to the id.
- `test/orchestrator-model.test.js` (new): two legacy headless orchestrators and
  three workers yield `orchestratorCount: 2` and `workerCount: 3`, workers nest
  under the right orchestrator, a childless orchestrator with `state: done`
  still renders, a done worker is hidden, and no pane row enters the tree.
  Archived orchestrators are the only ones hidden. `toJson` counts are covered.
- `test/tui-overhaul.test.js`: fixtures use `mode: 'orchestrator'` and `jefa`
  names; the registry test now checks the stored orchestrator mode.

## Verification

- `node --test test/registry.test.js test/standalone-orchestrator.test.js test/tasks.test.js test/orchestrator-model.test.js test/board.test.js test/tui-overhaul.test.js`
  - Result: 186 tests, 186 pass, 0 fail.
- Additional regression run:
  `node --test test/worker-first-tui.test.js test/orchestrator-shift.test.js`
  - Result: all pass.
- `env -u HERDR_ENV ./verify.sh --public`
  - Syntax check, manifest, zero dependency audit, public hygiene (no machine
    paths, no em dashes, no shell execution) and smoke all pass.
  - The unit test step fails only where `test/advisor-spawn.test.js` and
    `test/approval-suggestions.test.js` require `@simplewebauthn/server`, which
    lives in `dashboard/node_modules`. That directory is absent in the worktree,
    and verify itself reports `dashboard tests skipped (no dashboard/node_modules)`.
    This is the same pre-existing environment gap described in the task, not a
    result of these changes. A separate full run also showed one flaky
    cross-process `updateJson` assertion in `test/security.test.js`; it passes
    when run alone and is unrelated to this package.

## Out of scope

The `jefa` shorthand and the full `orchestrator` wording are rendered in
`src/board/render.js`, which is outside this package's owned files. The model
exposes `isOrchestrator`, `orchestratorCount` and the row `mode` so the UI
package can apply that copy without inferring roles from `headless`.

## Files touched

- `src/registry.js`
- `src/tasks.js`
- `src/runner.js`
- `src/board/model.js`
- `test/registry.test.js`
- `test/standalone-orchestrator.test.js`
- `test/tasks.test.js`
- `test/tui-overhaul.test.js`
- `test/orchestrator-model.test.js`
- `docs/orchestration/reports/pkg-orchestrator-model.md`

ORCHESTRATOR_MODEL_DONE

# Report: `pkg-p2-spawn-drawer-and-advisor`

Owner: Martin (branch `crew/martin`, worktree `.worktrees/martin`).
Task: `docs/orchestration/tasks/pkg-p2-spawn-drawer-and-advisor.md`.

## Summary

The operator can now pick, or accept `src/advisor.js`'s empirical pick of,
`tool`, `model`, `effort` and `host` for a detached headless worker from three
places, all launching through `src/runner.js`:

1. `dashboard/src/registry-bridge.js` exposes the recommendation + spawn API.
2. `dashboard/src/app.js` mounts `GET /agents/api/recommend` and
   `POST /agents/api/spawn`.
3. The TUI `[S spawn]` drawer (`src/board/views.js` + `src/board/index.js`) and
   the Web `+ Spawn Headless Worker` modal
   (`dashboard/public/control/app.js`) consume it.

## Owned files

- `src/board/views.js` - the drawer state machine, renderer and launcher.
- `dashboard/src/registry-bridge.js` - `recommend()`, `canSpawn()`,
  `spawnWorker()`.
- `dashboard/public/control/app.js` - the Web modal (button, live recommend,
  launch).
- `test/advisor-spawn.test.js` (new) - 13 tests across the bridge, the drawer
  and the HTTP route.
- `docs/orchestration/reports/pkg-p2-spawn-drawer-and-advisor.md` (this file).

## Wiring changes outside `owns` (documented deviations)

- `dashboard/src/app.js` - the routes must be mounted here; added the two route
  branches only (recommend behind the passkey session, spawn in the early
  token-or-passkey bridge). `app.js` was owned by the approvals package, which
  is already merged, so this is a small additive change with no behavior change
  to existing routes. `createApp` already forwards `registryDeps`; the spawn
  route reuses it (and its optional `recommendDeps`) as the dependency seam.
- `src/board/index.js` and `src/board/render.js` - the drawer needs a key
  binding and a render slot. `S` now opens the Spawn Drawer as the brief
  requires; the pre-existing global `S` (setup) moved to `G` (setup remains on
  orchestrate tab `4`). `render` gained a `spawn` option and a `[S spawn]`
  menu item (shown when `menu.spawn`, which the live board always sets so the
  default help/menu-bar tests are unchanged).
- `src/governor.js` - added a thin `canSpawn(input) = checkPaneSpawn(input)`
  alias plus its export, so the spawn API literally "checks
  `governor.canSpawn()`" as specified. Pure and additive.
- `test/board.test.js` - the help test's `S setup` assertion became `G setup`
  to match the deliberate rebind.

## `dashboard/src/registry-bridge.js`

- `recommend(task, kind, deps)` wraps `src/advisor.js` and returns
  `{ ok, kind, recommended: { tool, model, effort, tier, host: 'ovh', passRate,
  avgCostUsd, rationale }, choices: { tools, efforts, hosts, modelsByTool } }`.
  `passRate`/`avgCostUsd` come from the recorded model stat (>= 3 runs) or the
  empirical kind stats. `choices.tools` is
  `['opencode','claude','kilo','agy']`, `choices.efforts` is
  `['low','medium','high','xhigh']`, and `modelsByTool` is built from the
  configured tier models, task-kind models/fallbacks and role models.
- `canSpawn(roostrStateDir, input, deps)` requires a reason for `mac`, then
  defers to `governor.canSpawn` (falling back to `checkPaneSpawn`, then a local
  swap check). It feeds the governor the observed live mac-worker count and the
  `/proc/meminfo` swap percentage.
- `spawnWorker(roostrStateDir, body, deps)` (async) validates
  `{ task, kind|tool, owner, model, effort, host, macReason, cwd }`, applies the
  governor gate, then awaits `runner.spawnHeadless()` with the registry and log
  paths pinned to `roostrStateDir` (so the dashboard and CLI share one state
  dir even when the env var is absent). The runner already writes
  `registry.json` detached with `unref()` and stdin on `/dev/null`; the bridge
  then best-effort records the spawn in `src/ledger.js` and returns the
  registered worker row. A ledger hiccup never fails a live spawn.

## TUI `[S spawn]` drawer

- `spawnState(seed)` seeds from the first pending task in
  `docs/orchestration/tasks.json` (via `tasks.load`/`validate`/`enrich`, so the
  advisor recommendation travels with the row) or an inline prompt; `task`,
  `kind`, `tool`, `model`, `effort`, `host` and the menus are all pre-filled
  from the recommendation.
- `spawnBadge(st)` renders
  `agy / gemini-4-hydrogen-medium / medium [88% 1st-try pass, $0.14/pass]`.
- `spawnLines` draws the badge and the four fields with a cursor;
  `spawnKey`/`spawnCycleField`/`spawnCycleValue` move Tab/arrow-left-right across
  Tool, Model, Effort and Host and arrow-up-down/space cycle values. Choosing
  `mac` seeds a default `macReason`.
- `spawnLaunch(st)` runs `runner.spawnHeadless()` and records the launched id.
- `src/board/index.js` opens the drawer on `S`, routes its keys, launches on
  `Enter`, and closes on `Esc`; clicking the menu item or a field works too.

## Web `+ Spawn Headless Worker` modal

- `dashboard/public/control/app.js` injects a `+ Spawn Headless Worker` button
  into the Monitor toolbar, plus a `<dialog>` (styles injected too, so
  `index.html`/`style.css` are untouched).
- Typing a task or changing the kind debounce-fetches
  `/agents/api/recommend`, shows the recommendation badge, and pre-selects
  `tool`/`model`/`effort` (an edit becomes an override). `host` offers
  `ovh`/`mac`; choosing `mac` reveals a required reason field.
- **Spawn Headless** POSTs `/agents/api/spawn` (passkey + CSRF from
  `apiFetch`) and then refreshes the monitor table, so the new worker appears
  in place.

## Verification

- `node --test test/advisor-spawn.test.js`: **13 pass / 0 fail**.
- `(cd dashboard && npm test)`: **35 pass / 0 fail**.
- `node --test test/board.test.js`: **135 pass / 0 fail**.
- `node --test test/*.test.js`: **609 pass / 0 fail**.
- `env -u HERDR_ENV ./verify.sh --public`: **ALL CHECKS PASSED** (syntax, tests,
  manifest, zero-dependency audit, public hygiene, no shell execution, smoke).

New coverage maps to the brief: the recommend response shape and menus, the
recorded pass-rate/cost badge fields, the governor refusal (`429`) and mac
reason (`400`) paths, disallowed tool/effort validation, a full spawn returning
the registered row and recording the ledger, the drawer state machine
(field/value cycles, key mapping, launch), seeding from a `tasks.json` file,
and the `POST /agents/api/spawn` HTTP route (token accept, `401` without auth,
`400` invalid pick).

## Notes / follow-ups

- `S` was already the setup shortcut in the merged board-split package; the
  brief reserves `S` for the Spawn Drawer, so setup moved to `G` and the two
  affected help assertions in `test/board.test.js` were updated. Setup is also
  still reachable from the orchestrate tab `4`.
- `governor.js` had no `canSpawn`; a one-line alias was added rather than
  duplicating the policy, keeping the brief's wording exact.
- The `[S spawn]` menu item is placed after `[o options]`, so on very narrow
  terminals it can be clipped; the `S` key and the drawer always work.

MARTIN_DONE

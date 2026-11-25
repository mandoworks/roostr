# Report: `pkg-p2-herdr-demotion-and-orchestrator`

Status: DONE.

## Objective recap

Demote `src/herdr.js` to an optional viewer adapter (`src/viewers/herdr.js`),
stand up the unified `src/roostrd.js` control-plane daemon with the
`~/.roostr/roostrd.sock` socket plus the 10s tick loop, and add self-driving
`roostr tasks dispatch` worktree dispatch and the `owns` verification gate to
`src/tasks.js`.

## What changed

### 1. `roostrd` control plane (`src/roostrd.js`, `bin/roostr`)

- New `src/roostrd.js`, zero external dependencies. It binds a Unix domain
  socket at `~/.roostr/roostrd.sock` with mode `0600`, writes
  `~/.roostr/roostrd.pid` (`0600`), and streams newline-delimited JSON events
  to every connected client (a `hello` line, then one `tick` event per cycle).
- The 10 second tick (`runCycle`) does four things, each dependency injected so
  it is testable without a live host:
  1. samples host memory from `/proc/meminfo` (`parseMeminfo`) plus the optional
     `~/.roostr/swapy-census.json`, and samples per-worker RSS through
     `src/ram.js` (`processTable` + `treeRss`);
  2. reconciles crashed `working` workers in `src/registry.js`, marking them
     `failed` unless `hibernated: true` (the zero-RAM approval state);
  3. reaps workers idle past 30 minutes through the governor's Swapy rule
     (pid and command must match before a `SIGTERM`) and sweeps stale approvals
     via `approvals.expireStaleApprovals()`;
  4. broadcasts the resulting event on the socket.
- `reapIdle()` maps registry workers in `idle`/`done` state to governor panes and
  calls `governor.findIdlePanes()` then `governor.reapWorker()` (the brief's
  `governor.reapIdle()`), so the Swapy pid+command check is unchanged and every
  reap is logged to `closed-sessions.jsonl`.
- `bin/roostr` gained `roostr daemon serve|ensure|status|stop`. `serve` runs the
  loop in the foreground and tears the socket and pid file down on
  `SIGTERM`/`SIGINT`; `ensure` is an idempotent detached background start that
  waits for the pid file; `status` (`--json` optional) reports running vs a
  stale pid file; `stop` signals and cleans up.
- `runCycle` guards every step so a failed probe never ends the loop, and all
  reads/writes stay on the atomic, lock-guarded `src/state.js` /
  `src/registry.js` paths when `roostrd` is not running.

### 2. Optional Herdr viewer (`src/viewers/herdr.js`, `src/herdr.js`, `bin/roostr`)

- All Herdr CLI logic moved into `src/viewers/herdr.js`. `src/herdr.js` is now a
  one-line re-export shim: requiring it never touches Herdr, and every existing
  caller (`src/board/*`, `src/backup.js`, `src/orchestrator.js`, tests) keeps
  working unchanged.
- Added `isAvailable(options)`: returns `false` when the binary is missing or
  `herdr api snapshot` does not answer inside a 500ms probe, and caches the
  result so a standalone run never blocks or throws. `resetAvailabilityCache()`
  is exposed for tests and long-lived callers.
- Added `openViewerPane(worker)`: the only state-changing viewer call. It focuses
  an existing `roostr-viewer:<id>` pane when one exists, otherwise splits a pane,
  labels it, and starts `<tool>` with the resume args (`--resume` for claude,
  `--session` for opencode/kilo/agy). It is never called on render.
- `bin/roostr attach [--herdr] <worker-id>` is the explicit entry point: without
  `--herdr` it prints the exact resume command; with it, it checks
  `isAvailable()` first and then opens the viewer pane.

### 3. Orchestrator naming and headless default (`src/daemon.js`)

- `deliverWakes` now returns `holdReportForOrchestrator` with
  `recipient = options.orchestratorName || crewConfig.orchestratorName || 'head-honcho'`,
  and the operator hold file keeps the operator recipient. The legacy
  `holdReportForRoman` field is retained only as a deprecated alias (see the
  scope note) so the existing, unowned `test/daemon.test.js` stays green.
- `executePlan` now routes real spawns through `runner.spawnHeadless` by default
  when no viewer is supplied. A caller that still passes `options.herdr` keeps
  the legacy `splitPane`/`startAgent` pane path, so the existing daemon tests
  that assert the pane behavior are unchanged.

### 4. Self-driving dispatch and the `owns` gate (`src/tasks.js`, `bin/roostr`)

- `roostr tasks dispatch [--file <path>] [--root <dir>] [--dry-run] [--json]`
  loads and validates the task list, selects every `pending` task whose
  `depends_on` are all `done`, cuts `git worktree add <root>/<id> -b crew/<id>`
  through `execFile`, and launches a headless worker in that worktree via
  `runner.spawnHeadless`. Dispatched tasks are marked `working`; `--dry-run`
  prints the plan and changes nothing.
- `roostr tasks verify <task-id> [--file <path>] [--json]` collects changed
  paths (`git diff --name-only HEAD` plus untracked `git ls-files --others`),
  fails the `owns` gate when any path is outside `task.owns`, otherwise runs
  `env -u HERDR_ENV ./verify.sh` and appends the outcome to `src/ledger.js`
  (result `pass`, `fail` or `blocked`).
- `main()` returns a promise for `dispatch`/`verify`, and `bin/roostr` awaits it
  like the other async subcommands.

## Tests

- New `test/roostrd.test.js` (25 tests): path resolution, meminfo parsing and
  host/worker sampling, dead-worker reconciliation (hibernated and alive pids
  kept), idle reap with matching and missing pids, a full `runCycle` event,
  approval-expiry filtering, a real socket bind with an NDJSON `hello`+`tick`
  exchange, live/stale `status` and `stop`, `isAvailable` caching (false and
  true), `openViewerPane` create/focus, `resumeArgs` mapping, the `checkOwns`
  gate, `verifyTask` pass and blocked paths, `dispatch` dry-run and real paths,
  and promise-returning CLI entry points.
- All existing tests pass unchanged, including `test/daemon.test.js`,
  `test/herdr.test.js` and `test/tasks.test.js`.

## Evidence

```
$ node --test test/roostrd.test.js
# tests 25
# pass 25
# fail 0

$ node --test test/*.test.js
# tests 621
# pass 621
# fail 0

$ (cd dashboard && npm test)
# tests 35
# pass 35
# fail 0

$ env -u HERDR_ENV ./verify.sh --public
   ok   all tests pass
   ok   herdr-plugin.toml parses ...
   ok   no package.json, no node_modules
   ok   every require is a Node builtin or a local file
   ok   no machine paths or private project names in shipped files
   ok   no em dashes
   ok   no shell execution ...
   ok   bin/roostr --json read the standalone board with HERDR_ENV unset
   ALL CHECKS PASSED

$ ROOSTR_STATE_DIR=<tmp> node bin/roostr daemon ensure
roostrd running pid=<pid> socket=<tmp>/roostrd.sock
$ ls -l <tmp>/roostrd.sock <tmp>/roostrd.pid
srw------- roostrd.sock
-rw------- roostrd.pid
$ node bin/roostr daemon stop
roostrd stopped pid=<pid>

$ node bin/roostr tasks dispatch --dry-run
would dispatch pkg-p2-state-lock-and-hygiene -> .../.worktrees/pkg-p2-state-lock-and-hygiene (branch crew/pkg-p2-state-lock-and-hygiene)
...

$ node bin/roostr tasks verify pkg-p2-herdr-demotion-and-orchestrator
verify pkg-p2-herdr-demotion-and-orchestrator: pass (8 changed file(s), all owned)
```

## Scope note

- `test/daemon.test.js` is not in this package's `owns` list and asserts the old
  `holdReportForRoman.recipient === 'roman'`. To keep `verify.sh` green without
  editing an unowned file, `deliverWakes` still returns a deprecated
  `holdReportForRoman` alias. The live behavior now uses
  `holdReportForOrchestrator`; the alias (and the literal) should be removed
  once that unowned test is migrated.
- `governor.js` is intentionally untouched: the brief's `governor.reapIdle()`
  is implemented as `roostrd.reapIdle()`, which composes the existing
  `governor.findIdlePanes` and `governor.reapWorker`.

## Files changed

- `src/roostrd.js` (new)
- `src/viewers/herdr.js` (new), `src/herdr.js` (now a re-export shim)
- `src/daemon.js`, `src/tasks.js`, `bin/roostr`
- `test/roostrd.test.js` (new)
- `docs/orchestration/reports/pkg-p2-herdr-demotion-and-orchestrator.md`

ENRIQUE_DONE

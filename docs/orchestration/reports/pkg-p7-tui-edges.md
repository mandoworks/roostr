# Report: pkg-p7-tui-edges

Owner: dispatched worker (branch `crew/pkg-p7-tui-edges`).
Task: `docs/orchestration/tasks/pkg-p7-tui-edges.md`.
Status: Complete.

## Summary

The last pane-era edges left on the worker board are gone: hibernation is
visible, a redraw loop never runs a T3 child, and a T3 launch is preflighted
before it can create a row.

A hibernated row now carries a visible `hibernated` badge in the state cell and
the detail box, and a zero RAM reading renders as `sleeping` instead of a
number. The T3 provider/model menu for the spawn drawer is cached for 30
seconds and is only recomputed when the drawer closes, never inside a frame.
Before a T3 launch the board runs the same environment checks as `roostr run`
(local binary and version, or the remote link's host, reachability, preflight
and version); a failure shows the CLI text in the drawer and no registry row is
created.

## Owned files changed

- `src/board/render.js`:
  - new `ramCell(r)`: a hibernated row, or a row whose RAM reads `0`, renders
    `sleeping` (amber); a null reading stays `?`; a live reading is the normal
    `M`/`G` value.
  - `rowCells`: appends ` hibernated` to the state cell and paints it bold
    amber, so the word is visible in the flat list, the cards view and the
    detail box (all three read the same cell).
- `src/board/views.js`:
  - `t3Module(seed)` accepts an injected `seed.t3`, so tests can drive the T3
    path without a live binary.
  - new `t3Capabilities` cache plus `normalizeT3Providers`,
    `computeT3Providers`, `refreshT3Capabilities`, `resetT3CapabilitiesCache`
    and `resetT3AvailabilityCache`. `t3ProviderChoices` serves the cache for
    30 s, fills a cold cache once, and serves a stale cache as-is (the refresh
    is left to `refreshT3Capabilities`), so no redraw spawns a child.
  - new `t3LaunchPreflight(opts, deps)` mirroring `src/runner.js`: local
    `isAvailable` + `supported`, or remote `settings`/`probeDetail`/`preflight`
    + `supported` for `placement: mac`. `preflightFor` lets a test inject
    `deps.preflight`.
  - `spawnLaunch` is now async: a T3 pick is preflighted first; on failure it
    sets `st.status` to the CLI text and returns `{ ok: false }` without calling
    the runner. Spawn exceptions are also caught and reported.
  - exports the new symbols.
- `src/board/index.js`:
  - `closeSpawn()` clears the drawer and runs `refreshT3Capabilities` once, used
    by the `S` toggle and the `esc` cancel path. The refresh happens after the
    drawer closes, not on a frame.
- `test/tui-edges.test.js`: the package suite (8 tests).
- `docs/orchestration/reports/pkg-p7-tui-edges.md`: this report.

## Verification

- `node --test test/tui-edges.test.js test/board.test.js test/tui-overhaul.test.js`:
  162 pass, 0 fail. The new suite is 8 pass.
- `node --test test/t3-picker.test.js test/advisor-spawn.test.js`: the TUI
  drawer and spawn suites still pass (the three `spawn HTTP API` subtests fail
  only because the worktree has no `dashboard/node_modules`; they resolve
  `@simplewebauthn/server`, and they are green once the shared
  `dashboard/node_modules` / `web/node_modules` are symlinked in, as under
  `verify.sh`).
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED` (unit, dashboard and web
  suites, manifest, zero-dependency audit, hygiene, no em dash, shell guard,
  standalone smoke). The two node_modules trees are untracked symlinks to the
  shared installs and are ignored by the dependency audit.

## Notes

- WF-27 asked for an `asleep` badge and `0 (asleep)`; this brief names the badge
  `hibernated` and the reading `sleeping`, which is what the row now shows. The
  badge word is `hibernated` because that is the registry field the row carries.
- WF-30/31 are covered by the shared preflight and the capabilities cache. The
  remote preflight is not exercised against a live Mac here; the local and
  injected paths are, and the code follows `src/runner.js` step for step.
- No commit or push was made.

# Package Brief: `pkg-p5-worker-context-menu`

## Objective
Right-click on a worker or orchestrator opens an on-demand action menu, including opening it as a viewer pane. Closing the pane detaches, never kills.

## Owned Files (`owns`)
- `src/board/index.js`
- `src/board/render.js`
- `src/board/views.js`
- `src/viewers/herdr.js`
- `test/context-menu.test.js`
- `docs/orchestration/reports/pkg-p5-worker-context-menu.md`

## Mouse
Button 2 (`SGR` btn `2`) at a row opens a menu anchored to the cell; button 0 selects an item; a click outside or `esc` closes. Arrow keys and `enter` also work. Wheel still scrolls rows. The menu never appears over the header or a drawer.

## Items
- **Open viewer** — interactive resume in a Herdr pane via `openViewerPane({ id, tool, session, cwd })`; a t3 row uses the thread link (open the T3 UI) instead. Pane label `worker · <id>`.
- **Tail log** — Herdr pane running a read-only tail of `logFile` (`tail -n 120 -f`), label `log · <id>`.
- **Copy resume** / **Copy id** — existing copy behaviour.
- **Approvals** — open `[A approvals]` filtered to this worker.
- **Kill** — confirm line, then `governor.reapWorker` with pid+command verification; a detached t3 row says `thread`, not pid.

## Fallbacks
If `viewers.isAvailable()` is false: Open viewer and Tail log both degrade to copying the resume command or the log path and show `Herdr not running; command copied`. Never execute a shell from the menu.

## Rules
- The worker keeps running in every case; closing a pane only detaches.
- Only verified pid+command can be killed, and the menu says why when it cannot.
- A t3 dormant row offers resume, not kill.

## Tests
Right-click hit detection, menu items per row kind, outside close, esc close, viewer call args, log tail command, fallback copy when Herdr is absent, kill refusal on pid mismatch, t3 menu without kill.

## Verification
- `node --test test/context-menu.test.js`
- `node --test test/board.test.js`
- `env -u HERDR_ENV ./verify.sh`

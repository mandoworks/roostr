# Package Brief: `pkg-p5-worker-first-tui`

## Objective
Make the TUI speak the worker workflow, not Herdr panes. A row is a worker; panes are an optional viewer. Remove dead pane-era language and make the orchestrator a registry role.

## Owned Files (`owns`)
- `src/board/render.js`
- `src/board/views.js`
- `src/board/model.js`
- `src/board/index.js`
- `test/worker-first-tui.test.js`
- `docs/orchestration/reports/pkg-p5-worker-first-tui.md`

## Rules
1. Grep every `pane`, `herdr`, `shell`, `jump` in these files and classify:
   - worker concepts → rename to `worker`, `id`, `owner`, `task`, `session`, `resume`.
   - genuine Herdr viewer or backup layout → keep `pane`, prefix `Herdr`.
2. Header counts say `N workers`, empty state `no workers`.
3. The id column is `worker`; the name column is `owner`. Keep the short id copy action.
4. Detail view shows: owner, task label, tool, host, model, effort, state, started, heartbeat, RAM, log tail, session handle, resume command, and the t3 thread link when present. No pane jargon.
5. Orchestrate tab 1: the orchestrator picker lists registry rows with `role` head-honcho/orchestrator or the configured head, not shell panes. `o` cycles those rows. `N` opens the spawn drawer. Rename help text accordingly.
6. Menu/help: `jump` becomes `focus` and says `Herdr viewer (optional)`; `copy id` stays.
7. The dashboard link line stays unchanged.
8. Do not change keys beyond label text.

## Tests
Snapshot the header, empty state, column labels, detail fields, help strings, and the orchestrator picker with two registry heads. Assert no bare `no agent panes` or `panes share the space` remains. Keep every existing key test green.

## Verification
- `node --test test/worker-first-tui.test.js`
- `node --test test/board.test.js`
- `env -u HERDR_ENV ./verify.sh`

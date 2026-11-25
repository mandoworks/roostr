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
5. **Tree, not a flat list.** Top-level rows are orchestrators only: registry rows with `role: "orchestrator"`, plus the configured head name. Workers (`orchestrator` set to a parent id/name, or no role) are children and never render at top level. `enter`/click expands or folds one orchestrator; collapsed shows `N workers · X blocked`. Expanded children show task, tool, state and the short id; selecting a child opens the detail view (resume, log, link). A `role` and `parentId` field are added to the registry record and patch allowlists for this.
   Orchestrate tab 1 picks the orchestrator from those rows; `o` cycles them; `N` opens the spawn drawer.
6. **Backups**: label the `[B backups]` tab `viewer layouts (Herdr, optional)` when Herdr is absent, and point at Sessions as the real recovery. Keep the restore flow for people who do use the viewer.
7. Only two real terminal panes exist in practice: the board and the orchestrator. The help line must not imply one pane per worker.
8. Menu/help: `jump` becomes `focus` and says `Herdr viewer (optional)`; `copy id` stays.
9. The dashboard link line stays unchanged.
10. Do not change keys beyond label text.

## Tests
Snapshot the header, empty state, column labels, detail fields, help strings, a two-orchestrator tree with three children, fold/expand counts, and the backups label. Assert no bare `no agent panes` or `panes share the space` remains and no worker renders at top level. Keep every existing key test green.

## Verification
- `node --test test/worker-first-tui.test.js`
- `node --test test/board.test.js`
- `env -u HERDR_ENV ./verify.sh`

# Package Brief: `pkg-p6-tui-overhaul`

## Objective
Finish the worker-first board properly: an orchestrator tree, a right-click menu that can open an on-demand viewer, approval actions that hit the real engine, short task labels and no pane-era clutter. The board must fit 80x24 and be legible at 200x60.

## Owned Files (`owns`)
- `src/board/model.js`
- `src/board/render.js`
- `src/board/views.js`
- `src/board/index.js`
- `src/registry.js`
- `src/viewers/herdr.js`
- `test/tui-overhaul.test.js`
- `docs/orchestration/reports/pkg-p6-tui-overhaul.md`

## Tree
- Top level: `role: orchestrator` rows plus the configured head name. Nothing else.
- Children: rows whose `parentId` is the orchestrator id or whose `orchestrator` matches its name. Old rows without role group under `head-honcho`.
- Collapsed shows `N workers · X blocked/failed`; `enter`/click toggles. Single orchestrator expands by default.
- Task label: tasks.json title, else basename, max 48 cells. Dim full path only on an expanded child.

## Approval path
`approvalState` and `approvalAction` must resolve the same directory the engine uses (`stateDir`/`ROOSTR_APPROVALS`, not `ROOSTR_APPROVALS_FILE` unless set), and decide through `approvals.decideApproval`. `[A approvals]` shows the queue on a stock install. `a`/`x` work.

## Right-click
Button 2 opens a menu: Open viewer, Tail log, Copy resume, Copy id, Approvals, Kill. Viewer uses `openViewerPane`; closing detaches. Without Herdr, copy the command and say so. Kill only with pid+command match; t3 dormant has no kill.

## Visual
- Header: host memory, `N orchestrators · M workers`, state counts, clock. No `panes`.
- Columns fit: state glyph+age, owner, short id, model/effort, RAM, cost; task line under. Drop order documented.
- Empty state `no workers running` with `S` spawn hint.
- `[B backups]` -> `viewer layouts (Herdr, optional)`, points at Sessions.

## Tests
Tree expand/fold/count, orphan grouping, label cut, approval path and decide, right-click menu and fallback, kill refusal, t3 menu, 80x24 snapshot, 200x60 snapshot, no `no agent panes`.

## Verification
- `node --test test/tui-overhaul.test.js`
- `node --test test/board.test.js test/registry.test.js`
- `env -u HERDR_ENV ./verify.sh`

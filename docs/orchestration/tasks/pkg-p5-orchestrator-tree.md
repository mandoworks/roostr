# Package Brief: `pkg-p5-orchestrator-tree`

## Objective
Turn the worker list into an orchestrator tree. Only orchestrators are top-level; workers are background children that expand with task and status. No worker pane and no worker top row.

## Owned Files (`owns`)
- `src/board/model.js`
- `src/board/render.js`
- `src/board/views.js`
- `src/board/index.js`
- `src/registry.js`
- `test/orchestrator-tree.test.js`
- `docs/orchestration/reports/pkg-p5-orchestrator-tree.md`

## Data
Registry records gain `role` (`orchestrator` | `worker`) and `parentId` (nullable), added to `RECORD_FIELDS` and `PATCH_FIELDS`. `roostr spawn` accepts `--role` and `--parent`. Dispatch sets `role: worker` and `parentId` to the dispatching orchestrator when one is known.

## Board
- Top level: rows with `role: orchestrator`, plus the configured head name even if absent. No other row at top level.
- Each top row shows owner/name, host, model/effort, state, `N workers`, `X blocked/failed`.
- `enter` or click toggles expansion. Expanded children: short id, **short task label**, tool, state, age.
- Task label rule: match the task id to `docs/orchestration/tasks.json` and use its `title`; otherwise basename without directories or `.md`. Cut at 48 display cells with `…`. Never render a full path in the task column.
- The full brief path is a dim continuation line under the task for an expanded child only; it never appears in the column and never in the collapsed orchestrator row.
- A single-orchestrator install renders it expanded by default; two or more render collapsed.
- Flat fallback: a `role` absent (old records) groups under `head-honcho` by its `orchestrator` string, so nothing disappears.

## Panes
Two terminal panes at most in practice: board and orchestrator. Help text says so. `[B backups]` label becomes `viewer layouts (Herdr, optional)` and points to Sessions for recovery.

## Tests
Two-orchestrator fixture with children, orphan grouping, no worker at top level, expand/fold counts, click regions, default expansion rules, role/parent persistence, backups label.

## Verification
- `node --test test/orchestrator-tree.test.js`
- `node --test test/board.test.js test/registry.test.js`
- `env -u HERDR_ENV ./verify.sh`

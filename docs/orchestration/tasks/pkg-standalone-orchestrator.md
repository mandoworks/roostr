# Work Package: pkg-standalone-orchestrator · Herdr-free orchestrator registration & cwd-scoped --here

## Scope & Owned Files
- Worktree: `.worktrees/pkg-standalone-orchestrator` (branch `crew/pkg-standalone-orchestrator`)
- Owned files (touch ONLY these):
  - `src/registry.js`
  - `src/tasks.js`
  - `src/board/index.js`
  - `src/board/model.js`
  - `test/standalone-orchestrator.test.js`
  - `docs/orchestration/reports/pkg-standalone-orchestrator.md`
- Off-limits: all other files.

## Objective
Make `roostr` discover orchestrators and scope `--here` without depending on Herdr:
1. **CLI registration (`src/registry.js`)**: Ensure `roostr registry register --id <name> --role orchestrator --cwd <dir> [--task <text>] [--json]` registers/upserts an orchestrator entry (`id`, `name`, `role: 'orchestrator'`, `mode: 'headless'`, `state: 'working'`, `cwd: path.resolve(dir)`, `task`, `lastHeartbeat: now`) in `~/.roostr/registry.json` via the locked registry write path (without requiring Herdr or a PID).
2. **Auto-register on `tasks approve` & `tasks dispatch` (`src/tasks.js`)**: When `roostr tasks approve --owner <name>` or `roostr tasks dispatch --owner <name>` runs (with a non-empty owner), automatically upsert an orchestrator row (`id: owner`, `role: 'orchestrator'`, `mode: 'headless'`, `state: 'working'`, `cwd: repoRoot`) in the registry so workers dispatched with `--owner <name>` nest cleanly under `🐓 <name>` instead of falling back to `head-honcho`.
3. **`cwd`-scoped `--here` filtering (`src/board/index.js` & `src/board/model.js`)**: When `--here` (`scope === 'here'`) is active, pass `hereCwd: process.cwd()` (normalized) into `buildModel`. Keep headless rows (`row.mode === 'headless'`) whose `row.cwd` equals `hereCwd` or is inside `hereCwd` (e.g. a `.worktrees/<id>` subdir under `hereCwd`), AND keep any orchestrator row that owns a matching worker or whose `cwd` matches `hereCwd`. When `scope !== 'here'`, behavior is unchanged.
4. **Tests (`test/standalone-orchestrator.test.js`)**: Add unit tests covering (a) `registry register --role orchestrator`, (b) auto-registration of the orchestrator on `tasks dispatch`/`approve` with `--owner`, and (c) `buildModel` with `hereCwd` keeping matching repo orchestrators + worktree workers and excluding unrelated repos — all with `HERDR_ENV` unset and zero Herdr dependency.
5. **Repo hygiene**: No em-dash characters anywhere, no shell execution.

## Acceptance & Verification
1. Run `node --test test/standalone-orchestrator.test.js test/registry.test.js test/tasks.test.js test/board.test.js` and `env -u HERDR_ENV ./verify.sh --public` and confirm 0 failures.
2. Commit your changes on branch `crew/pkg-standalone-orchestrator`.
3. Write your completion report to `docs/orchestration/reports/pkg-standalone-orchestrator.md` ending with `ORCHESTRATOR_DONE`.

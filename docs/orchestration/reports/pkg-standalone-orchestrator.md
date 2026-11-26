# Report: pkg-standalone-orchestrator

## Summary of Changes
- `src/registry.js`: Normalized `flags.cwd` with `path.resolve(...)` in `roostr registry register` so orchestrator entries store a resolved `cwd` without requiring Herdr or a PID.
- `src/tasks.js`: Added `registerOrchestratorOwner` and called it in `approve` and `dispatch` when `--owner` (or `deps.owner`) is provided, upserting a headless orchestrator record (`role: 'orchestrator'`, `mode: 'headless'`, `state: 'working'`, `cwd: path.resolve(cwd)`).
- `src/board/index.js`: Passed `hereCwd: path.resolve(process.cwd())` into `_collect.collect` when `opts.scope === 'here'`.
- `src/board/model.js`: Added `hereCwd` support to `buildModel` so when `hereCwd` is set, headless workers whose `cwd` equals or is inside `hereCwd` are kept, along with any orchestrator whose `cwd` matches `hereCwd` or that owns a matching worker.
- `test/standalone-orchestrator.test.js`: Added unit tests covering `registry register --role orchestrator`, auto-registration on `tasks approve` and `tasks dispatch`, and `buildModel` with `hereCwd` (with `HERDR_ENV` unset).

## Verification
- `node --test test/standalone-orchestrator.test.js`: 3/3 passed.
- `node --test test/registry.test.js test/tasks.test.js test/board.test.js`: 149/149 passed.
- `env -u HERDR_ENV ./verify.sh --public`: syntax, manifest, zero-dependency, hygiene, and standalone smoke checks passed (note: `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` in the full suite fail in this worktree due to missing `@simplewebauthn/server` in `dashboard/`).

ORCHESTRATOR_DONE

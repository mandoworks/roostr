# Package Brief: `pkg-p3-t3-backend-adapter`

## Objective
Add `t3` as an execution backend so a Roostr worker can run as a T3 Code thread with an explicit provider, model and option set, while Roostr keeps the registry, approval and ledger contract. T3 becomes one harness among opencode/claude/kilo/agy, never the owner of Roostr state.

## Prerequisite to document, not to solve
T3 requires a provider to be enabled once in Settings > Providers. If a provider instance is disabled, `t3 thread start` exits with `Provider instance "<id>" is disabled for project <id>`. Surface that text, and point the operator at Settings > Providers in `roostr t3 capabilities` output.

## Owned Files (`owns`)
- `src/t3.js` (new)
- `src/runner.js`
- `bin/roostr`
- `test/t3.test.js` (new)
- `docs/orchestration/reports/pkg-p3-t3-backend-adapter.md`

## Implementation Requirements

1. **`src/t3.js` helper** (zero deps, no shell):
   - `isAvailable(options)`: `T3_BIN_PATH` or `t3` on PATH, plus a short cached probe (`t3 status`, 500 ms). Cache false so a missing T3 never blocks a run. Expose `resetAvailabilityCache()`.
   - `capabilities(options)`: read `T3CODE_HOME` or `~/.t3/userdata/model-manifest.json`, return `{ drivers: [{ driver, models: [{ slug, name, options: [{ id, values }] }] }] }` from `manifest.providers[*].models` and each model profile's `optionDescriptors`. Never throw: a missing or partial manifest returns `{ drivers: [] }`.
   - `buildStartArgs({ cwd, task, provider, model, option, json })`: argv only, no shell. Always `--wait`, and `--json` when json is true. Do not add `--worktree` when `cwd` is already a git worktree (avoid nesting), else allow an optional `worktree` and `branch`.
   - `parseThreadResult(text)`: tolerant scan of the last JSON object in `--wait --json` output, returning `{ threadId, status, usage: { promptTokens, completionTokens, totalTokens } | null, costUsd | null }`; `null` when nothing parses.
2. **Runner kind (`src/runner.js`)**:
   - Add `t3` to `KINDS` and `buildRunnerCommand`. Build `t3 thread start <cwd> <task> --provider <p> --model <m>` plus repeated `--option id=value`, `--wait --json`. Pass `opts.t3Provider`, `opts.t3Options` and `opts.cwd`.
   - `roostr run --kind t3` requires `--t3-provider` and `--t3-option` (repeatable) parsing in the CLI.
   - Preflight before spawn: if T3 is unavailable, return `t3 is not available (install T3 Code or set T3_BIN_PATH)`. A disabled provider comes back in the worker log; make sure the runner result and `roostr run logs` show the log path so it is diagnosable.
3. **CLI (`bin/roostr`)**:
   - `roostr t3 capabilities [--json]`: availability plus the capability list; print the Settings > Providers prerequisite and every driver/model/option so a picker can be built later.
4. **Tests (`test/t3.test.js`)**: availability true/false and cache reset, manifest parsing with a fixture and with a missing file, argv for provider/model/options and no nested worktree, `parseThreadResult` on messy output, runner `KINDS` includes `t3`, and the preflight error path with no binary.

## Verification
- `node --test test/t3.test.js`
- `node --test test/runner.test.js test/t3.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies, `execFile` only, no `shell: true`.
- Keep every existing runner kind and test green. If a shared signature must change, keep it backward compatible.

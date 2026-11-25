# Report: pkg-p3-t3-backend-adapter

Owner: dispatched worker (branch `main`).
Task: `docs/orchestration/tasks/pkg-p3-t3-backend-adapter.md`.

## What changed

Scope is exactly the owned files.

- `src/t3.js` (new)
- `src/runner.js`
- `bin/roostr` (one help line and one dispatch branch)
- `test/t3.test.js` (new)
- `docs/orchestration/reports/pkg-p3-t3-backend-adapter.md` (this file)

T3 is one harness next to opencode/kilo/claude/agy. Roostr still owns the
registry, approval and ledger contract; this change only builds argv, reads the
T3 model manifest and captures the chosen provider, model and options.

### `src/t3.js` (new)

Zero external dependencies; `fs`, `os`, `path` and `child_process.execFile`
only. No shell.

- `resolveBin(options)` returns `options.binPath`, then `T3_BIN_PATH`, then
  `t3`.
- `isAvailable(options)` probes the binary with `t3 status`, a 500 ms timeout,
  and a 30 s cache; a timed out probe still counts as available because the
  binary did run. A spawn failure is the only `false`. Both answers are cached
  so a missing T3 costs one probe rather than one per call.
  `resetAvailabilityCache()` clears it.
- `capabilities(options)` reads `T3CODE_HOME` (or `~/.t3`) +
  `userdata/model-manifest.json` and returns
  `{ drivers: [{ driver, models: [{ slug, name, options: [{ id, values }] }] }] }`.
  Options come from each model profile's `optionDescriptors`; boolean
  descriptors expand to `true|false`. A missing, partial, or invalid manifest
  returns `{ drivers: [] }` and never throws.
- `buildStartArgs({ cwd, task, provider, model, option, worktree, branch, json })`
  returns argv only:
  `thread start <cwd> <task>`, `--worktree`/`--branch` only outside an existing
  git worktree (a `.git` file above `cwd` suppresses nesting), then
  `--provider`, `--model`, repeated `--option id=value`, always `--wait`, and
  `--json` when asked.
- `parseThreadResult(text)` scans backwards for the last complete JSON object,
  tolerant of surrounding log lines, strings and escapes. It returns
  `{ threadId, status, usage, costUsd }` with snake_case aliases, or `null`.
- `main(argv, options)` implements `roostr t3 capabilities [--json]`. Text
  output lists availability, the `Settings > Providers` prerequisite, the exact
  disabled-provider error text, and every driver/model/option. JSON output is
  `{ available, drivers }`.

### `src/runner.js`

- `t3` added to `KINDS` and `buildRunnerCommand`, using the same
  `buildStartArgs` argv with `--wait --json` always on.
- New parsing for `--t3-provider`, repeatable `--t3-option` (validated as
  `id=value`), plus optional `--worktree` / `--branch`.
- `roostr run --kind t3` requires a provider and at least one option and
  preflights availability, returning
  `t3 is not available (install T3 Code or set T3_BIN_PATH)` before any spawn.
- Registry rows capture `t3Provider`, `model` and `t3Options`.
- Both the JSON result and plain `roostr run` output show the log path.
  `roostr run logs` now prints `log: <path>` on stderr and includes `logFile` in
  its `--json` object, so a disabled provider (which arrives in the worker log)
  is diagnosable.

## Design notes

- **No shell.** Everything is `execFile`/`spawn` with an argv array, matching
  `verify.sh`'s guard.
- **Availability is advisory only.** A cached `false` never blocks board reads
  or non-T3 kinds, and the preflight only runs for `--kind t3`.
- **Worktree nesting.** T3 accepts `--worktree` to create a new worktree. When
  Roostr already runs inside a linked worktree the flag is dropped; a normal
  checkout can still request one explicitly.
- **Provider prerequisite.** Enabling a provider is a one-time T3 setting, not
  something Roostr can do. Both the capabilities output and the brief carry the
  exact failure text: `Provider instance "<id>" is disabled for project <id>`.

## Verification

- `node --test test/t3.test.js`: 12 passed, 0 failed.
- `node --test test/runner.test.js test/t3.test.js`: 20 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: exited 0 (`ALL CHECKS PASSED`; syntax, the
  full suite, manifest, zero-dependency audit, hygiene and shell guard all ok).
- Live argv smoke against the installed `t3` v0.1.12: the CLI reached a real
  thread and returned the expected JSON (`threadId`, `status`) for both
  `codex` and `claudeAgent` with `--option effort=low`. Both threads reported
  `status: "failed"` on this machine for provider-auth reasons
  (`codex provider session` / `claude auth login`), which is outside this
  package. The T3 project used for the smoke was added to the local T3 state
  only.

## Follow-ups (not in scope)

- Map the parsed `usage`/`costUsd` into the ledger when a runner finishes.
- A provider/model/option picker can now be built from
  `roostr t3 capabilities --json`.

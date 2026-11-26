# pkg-tool-capabilities

## Summary
Added the per-CLI capability matrix in `src/tools/capabilities.js`, wired the `codex` (`codex exec`) headless runner kind and `effortSupported` registry field in `src/runner.js`, and added unit tests in `test/capabilities.test.js` and `test/runner.test.js`.

## Changes
- `src/tools/capabilities.js`:
  - Defined `CAPABILITIES` for `agy`, `claude`, `opencode`, `kilo`, `codex`, `t3`, and `custom` with zero external dependencies (Node.js `child_process` builtin only).
  - Exported `CAPABILITIES`, `getCapability(tool)`, `supportsEffort(tool, effort)`, `effectiveEffort(tool, effort)`, `supportedTools()`, and `probeTool(tool, deps)`.
- `src/runner.js`:
  - Added `'codex'` to `KINDS` and `USAGE`.
  - Added `case 'codex':` in `buildRunnerCommand` supporting `exec` / `exec resume <session>`, `--json`, `--model`, and `-c model_reasoning_effort=<eff>` via `capabilities.effectiveEffort('codex', effort)`.
  - Recorded `effortSupported: Boolean(capabilities.getCapability(kind) && capabilities.getCapability(kind).effortFlag)` on spawned worker registry entries in `spawnHeadless`.
- `test/capabilities.test.js`:
  - Added tests covering `CAPABILITIES` for all 5 CLIs plus `t3` and `custom`, `supportsEffort`, `effectiveEffort`, `buildRunnerCommand('codex', ...)`, and `probeTool` with mocked `execFile`.
- `test/runner.test.js`:
  - Added `buildRunnerCommand('codex', ...)` assertions and `effortSupported` assertion in `spawnHeadless`.

## Verification
- `node --test test/capabilities.test.js test/runner.test.js`: 13/13 passed.
- `env -u HERDR_ENV ./verify.sh --public`:
  - Passed: syntax check (all scripts including `src/tools/capabilities.js`, `src/runner.js`, `test/capabilities.test.js`, `test/runner.test.js`), manifest check, zero dependency audit, and public repo hygiene (no machine paths, private names, em-dashes, or shell execution).
  - Pre-existing environment failures unrelated to this package: `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` failed on missing `dashboard/node_modules/@simplewebauthn/server`, and `bin/roostr --json` standalone smoke failed with `Cannot read properties of null (reading 'wW:p13')`.

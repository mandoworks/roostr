# pkg-ledger-hygiene Report

## Summary
- Added `test/helpers/isolate.js` as a zero-dependency `--import` test bootstrap that sets `HOME` to a temporary directory under `os.tmpdir()`, overrides any `ROOSTR_*` state env vars pointing outside `os.tmpdir()`, and removes the temporary directory on `exit`.
- Updated `verify.sh` line 33 to run `node --test --import ./test/helpers/isolate.js --test-reporter=dot test/*.test.js`.
- Updated `test/t3remote.test.js` to pass an explicit `ledgerFile: path.join(dir, 'ledger.jsonl')` to all 6 `tasks.dispatch(...)` calls.
- Updated `src/ledger.js`:
  - Added a `NODE_TEST_CONTEXT` write guard in `append()` that throws an `Error` if `os.homedir()` is outside `os.tmpdir()` and the resolved target equals the real default ledger (`~/.roostr/orchestration.jsonl`).
  - Extended `spawn()` with backward-compatible schema v2 fields (`schema: 2`, `tool`, `recommendedTool`, `recommendedModel`, `recommendedSkills`, `overridden`, `explored`, `propensity`, `policyVersion`) while preserving existing `model` and `effort` behavior.
  - Added `doctor(options)` and CLI `roostr ledger doctor [--quarantine] [--file <path>] [--json]` to count `total`, `polluted`, `clean`, and `labeled` rows, and when `--quarantine` is passed, append polluted rows (`name === 'mac-doc'` or `skills` containing `aaa` or `bbb`) to `orchestration.quarantine.jsonl` (mode `0600`) and atomically rewrite the clean ledger.
- Updated `test/ledger.test.js` so `withLedger` manages both `CREW_BOARD_LEDGER` and `ROOSTR_LEDGER`, and added unit tests for the test-write guard, schema v2 fields, and `doctor` with and without `--quarantine`.

## Verification
- `node --test --import ./test/helpers/isolate.js test/ledger.test.js test/t3remote.test.js`: 38 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh --public`: syntax check (section 1), manifest (section 3), zero dependency audit (section 4), and public repo hygiene (section 5: no machine paths, private names, em-dashes, or shell execution) all passed. Section 2 (`node --test`) has 9 pre-existing failures in `test/active-sessions.test.js`, `test/advisor-spawn.test.js`, and `test/approval-suggestions.test.js` due to missing `dashboard/node_modules` (`@simplewebauthn/server`) in this worktree, and section 6 (`bin/roostr --json` standalone) fails on a pre-existing `Cannot read properties of null (reading 'wW:p13')` error.

# pkg-ledger-hygiene

## Goal
Stop test suites from polluting `~/.roostr/orchestration.jsonl`, add a test-write guard and `roostr ledger doctor --quarantine`, and extend `ledger.spawn()` with backward-compatible schema v2 fields.

## Owns
- `test/helpers/isolate.js`
- `verify.sh`
- `src/ledger.js`
- `test/ledger.test.js`
- `test/t3remote.test.js`

## Requirements
1. **Test isolation bootstrap (`test/helpers/isolate.js`)**:
   - Zero external dependencies (Node.js builtins only).
   - Create a temporary directory via `fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-test-'))`.
   - Set `HOME`, `ROOSTR_HOME`, `ROOSTR_STATE_DIR`, `ROOSTR_LEDGER`, `ROOSTR_SUMMARY`, `ROOSTR_CONFIG`, `ROOSTR_REGISTRY`, and `ROOSTR_MODELS` to paths inside that temp directory if they are not already pointing inside `os.tmpdir()`.
   - Clean up (remove) the temp directory on process `exit`.
2. **`verify.sh`**:
   - Update line 33 so `node --test` runs with `--import ./test/helpers/isolate.js`:
     `if node --test --import ./test/helpers/isolate.js --test-reporter=dot test/*.test.js; then ...`
3. **`test/t3remote.test.js`**:
   - Pass `ledgerFile: path.join(dir, 'ledger.jsonl')` explicitly to every `tasks.dispatch(...)` call in `test/t3remote.test.js`.
4. **`src/ledger.js`**:
   - **Test-write guard in `append()`**: if `process.env.NODE_TEST_CONTEXT` is set and the resolved target file equals the real default ledger (`path.join(os.homedir(), '.roostr', 'orchestration.jsonl')` where `os.homedir()` is not inside `os.tmpdir()`), throw an `Error` refusing to write to the real ledger during tests.
   - **Schema v2 fields in `spawn()`**: add backward-compatible fields:
     - `schema: 2`
     - `tool: opts.tool || null`
     - `recommendedTool: rec.recommendedTool || null`
     - `recommendedModel: rec.recommendedModel || null`
     - `recommendedSkills: Array.isArray(opts.recommendedSkills) ? opts.recommendedSkills : null`
     - `overridden: opts.overridden || null`
     - `explored: Boolean(opts.explored)`
     - `propensity: Number.isFinite(opts.propensity) ? opts.propensity : null`
     - `policyVersion: opts.policyVersion || null`
     Keep existing `model` and `effort` behavior intact so existing `test/ledger.test.js` assertions stay green.
   - **Ledger doctor (`doctor(options)` + CLI `roostr ledger doctor [--quarantine] [--file <path>] [--json]`)**:
     - Identify test-pollution rows (`name === 'mac-doc'` or `skills` containing `aaa` or `bbb`).
     - Count `total`, `polluted`, `clean`, and `labeled` rows.
     - When `--quarantine` is passed, append polluted rows to `orchestration.quarantine.jsonl` (mode `0600`) in the same directory as the target ledger and atomically rewrite the clean ledger.
5. **Tests (`test/ledger.test.js`)**:
   - Add unit tests covering the `NODE_TEST_CONTEXT` default-ledger write guard, schema v2 fields on `spawn()`, and `doctor()` with and without `--quarantine`.
6. **Public hygiene**:
   - No em-dashes anywhere in added/edited files. No machine-specific paths or private project names.

## Verification
Run:
```bash
node --test --import ./test/helpers/isolate.js test/ledger.test.js test/t3remote.test.js
env -u HERDR_ENV ./verify.sh --public
```

## Report
Write your concise report to `docs/orchestration/reports/pkg-ledger-hygiene.md`.

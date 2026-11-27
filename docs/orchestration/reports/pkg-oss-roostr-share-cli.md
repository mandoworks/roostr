# Report: pkg-oss-roostr-share-cli

## Summary of Changes

1. **Graceful `EPIPE` handling & opt-in header comment (`bin/roostr`)**
   - Attached `error` listeners to `process.stdout` and `process.stderr` early in `bin/roostr` so `err.code === 'EPIPE'` exits cleanly with status `0` instead of throwing an uncaught stack trace when piped.
   - Updated the `roostr share [...]` header comment from `opt-out` to `opt-in signed run sharing for the public board`.

2. **Mask `keySecret` and align opt-in copy (`src/share.js`)**
   - Added `maskSecret(secret)` (`••••<last4>` for secrets of length `>= 8`, `••••` for shorter non-empty secrets, `null` when absent).
   - Updated `statusPayload()` to return masked `keySecret` and `hasKeySecret: Boolean(...)` so neither `roostr share status` nor `roostr share status --json` leaks the raw plaintext secret.
   - Updated file header comments and `USAGE` copy to accurately state that sharing is opt-in (`share.mode` defaults to `'off'`, enabled via `roostr share enable`).

3. **Standalone headless `HELP` (`src/board/index.js`)**
   - Rewrote `HELP` to lead with standalone headless multi-agent orchestration (noting Herdr is optional via `roostr attach --herdr`).
   - Documented all core commands implemented in `bin/roostr`: `run`, `wait`, `daemon`, `registry`, `route`, `recommend`, `tasks`, `approval`, `share`, `attach`, `t3`, `skills`, `summary`, `init`, and `board`, while preserving `REPORT_USAGE` and board options.

4. **Tests (`test/share.test.js`, `test/board.test.js`)**
   - Added tests in `test/share.test.js` verifying `roostr share status` (human and `--json`) masks `keySecret` and never leaks plaintext, and `roostr share --help` reflects opt-in / off-by-default behavior.
   - Added tests in `test/board.test.js` verifying `board.HELP` leads with standalone headless orchestration, documents all core commands, and `bin/roostr --help` exits `0` with empty stderr on `EPIPE`.

## Verification

- `node --test --import ./test/helpers/isolate.js test/share.test.js test/board.test.js`: **167/167 passed**.
- `./verify.sh`: Syntax checks, manifest checks, zero-dependency audit, public repo hygiene, and standalone smoke check all passed. Unit test section (`== 2. unit tests`) reported 1 failure group in unrelated dashboard auth tests (`test/advisor-spawn.test.js`, `test/approval-suggestions.test.js`) due to missing `dashboard/node_modules` (`@simplewebauthn/server`) in this worktree.

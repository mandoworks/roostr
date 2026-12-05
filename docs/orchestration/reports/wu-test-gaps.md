# Report: wu-test-gaps

Owner: dispatched worker (worktree `wu-test-gaps`).
Task: `docs/orchestration/tasks/wu-test-gaps.md`.
Status: Complete.

## Summary

`src/managed-library.js` and `src/supervise.js` now have direct tests instead
of being covered only through the skill and workflow wrappers or the runner.
The suite pins import and hash behaviour, trust reset on a byte change,
disable/enable, `0600` file modes, serialisation of two concurrent writers, and
the supervisor's success, failure and signal exit-code mapping.

No source files changed. Both new files pass under the full suite and
`./verify.sh`.

## Owned files

- `test/managed-library.test.js` (new, 5 tests).
- `test/supervise.test.js` (new, 5 tests).

`docs/orchestration/reports/wu-test-gaps.md` is this report.

## What the tests pin

Managed library (a minimal `createManagedLibrary` fixture with a `0600`
`SKILL.md` validator, so the core is exercised without the skill or workflow
wrappers):

- Import copies the tree, produces a 64-character hash, leaves the revision and
  item `unverified`, and queues exactly one review row. The library JSON, the
  entry file and an extra copied file are all mode `0600`.
- Re-importing identical bytes returns `existing: true` with the same hash and
  `createdAt`; the item still has one revision.
- Verifying a revision and then changing `SKILL.md` adds a second revision that
  is `unverified`. The item state returns to `unverified`, the earlier verified
  revision stays active, and the queue lists only the new hash.
- `setEnabled(name, false)` sets `disabled` and removes the item from the queue.
  Enabling restores `verified` when a verified revision is active and
  `unverified` when none is. An unknown name is rejected.
- Two child processes import different skills into the same library. A barrier
  releases both at once and the validator holds the lock for 400 ms, so the
  test would lose one item if the read-modify-write were not serialised. Both
  revisions survive and the `.lock` file is gone afterwards.

Supervisor (the real script spawned through `node`):

- Exit `0` is written to the exit file as `0\n` and returned; the file is mode
  `0600`.
- Exit `7` passes through unchanged.
- A child killed by `SIGTERM`, `SIGINT` or `SIGHUP` maps to `143`, `130` and
  `129`, matching the runner and roostrd signal handling.
- `SIGTERM` sent to the wrapper is forwarded to the real worker, which dies by
  signal and is recorded as `143`.
- Missing arguments print the usage line and exit `2`.

## Verification

```
node --test --import ./test/helpers/isolate.js \
  test/managed-library.test.js test/supervise.test.js
  10 pass, 0 fail

node --test --import ./test/helpers/isolate.js --test-reporter=dot test/*.test.js
  all tests pass

./verify.sh
  ALL CHECKS PASSED
```

`verify.sh` also ran the dashboard suite, the manifest, the zero-dependency
audit, public hygiene and the standalone smoke check. `web/node_modules` was
absent, so the web suite was skipped as the script intends.

## Bugs found

None in `src/managed-library.js` or `src/supervise.js`. The required behaviour
matched the code on every case above.

## Notes

- A fresh worktree has no `dashboard/node_modules`. Root tests such as
  `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` import
  `dashboard/src/auth.js`, which needs `@simplewebauthn/server`, so they fail
  with `MODULE_NOT_FOUND` until `npm ci` runs in `dashboard/`. This is an
  environment setup gap rather than a source bug; `verify.sh` only checks for
  `dashboard/node_modules` when deciding to run the dashboard suite.
  `dashboard/node_modules` is untracked and ignored, and is not part of the
  diff.
- The first full-suite run had load-sensitive failures in
  `test/board.test.js` and `test/checks.test.js` (wrong badge, a missing check
  result and a timeout). Both files passed alone and passed in the clean full
  run. They look like the same full-suite load class as audit finding 8, not a
  regression from these tests.

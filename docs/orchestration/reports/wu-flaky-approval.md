# wu-flaky-approval report

## Summary

The approvals test now proves its name: a **real second process** decides the
approval, and the waiter and the writer handshake before and after the write.
The 2 s wall-clock budget that the test raced against a 40 ms `setTimeout` is
gone, and `waitForApprovalFile` now measures its budget on the monotonic clock.

Five consecutive full-suite runs were clean, 1134/1134 each (below), and
`./verify.sh` passed.

## Root cause

`test/approvals.test.js` started `waitForApprovalFile` with a 2000 ms budget and
40 ms later decided the approval with a `setTimeout` in the same process. Three
things were wrong with that:

1. Nothing ordered the write against the wait. The function's documented
   contract is to return the **still-pending** approval when its budget expires.
   If the write had not been observed by then, the test saw `pending` and failed
   on the function doing exactly what it promises. The 40 ms delay was a guess
   about scheduler latency, not a synchronisation point.
2. The budget was wall-clock (`Date.now() + timeoutMs`). A clock step (NTP, a
   container clock jump) or a long stall can consume the whole budget regardless
   of how fast the decision is written. That matters beyond tests: the CLI's
   60 s long-poll decides whether to hibernate a worker from the same arithmetic.
3. The test was titled "written by another process" but the writer ran in the
   same process, so the cross-process path was never exercised at all: no second
   writer, no file-level env resolution, no lock contention between processes.

Honest scope note: the audited failure (1 of 1134) was not reproducible in this
worktree. Before the fix I ran the full suite 3 times and `test/approvals.test.js`
40 times under 8 CPU hogs with no failure; a 5 ms drift monitor during a
full-suite run measured a max event-loop gap of 30 ms. The race above is
structural, though: a delayed timer or a clock step loses it, so the flake is
rare, not absent. It is now removed by construction rather than by timing.

## Changes

### `src/approvals.js`

- `waitForApprovalFile(id, { timeoutMs, pollMs, options, onPoll })` accepts an
  `onPoll(current)` callback, invoked with the approval after every read (`null`
  when the id is gone). It is observability only: a throwing watcher cannot
  break the wait. This is the readiness handshake a caller uses instead of a
  sleep.
- The deadline is `process.hrtime.bigint()` based, so a wall-clock step cannot
  end a wait early (returning `pending` as final) or stretch it.
- A non-finite `timeoutMs` now falls back to `DEFAULT_WAIT_MS`. Previously
  `Date.now() >= NaN` was always false, so a `NaN` budget silently disabled the
  deadline.
- Behaviour with no `onPoll` is unchanged; `cmdWait` passes no new options.

### `test/approvals.test.js`

- New `decideInAnotherProcess(id)` helper: runs the approvals CLI in a child
  `node -e` process against the same state dir (`ROOSTR_STATE_DIR`), and resolves
  only after the child exits. File-level `ROOSTR_*`/`CREW_BOARD_*` path overrides
  are scrubbed from the child env so the child and the waiter cannot resolve
  different files.
- The test:
  1. creates the approval and starts `waitForApprovalFile` with
     `timeoutMs: 15000` and `onPoll`; the `onPoll` promise is the readiness
     handshake and asserts the waiter really read the file while the approval
     was still `pending`;
  2. only then starts the second process, and awaits its exit (the completion
     handshake: the decision is durable on disk);
  3. awaits the waiter and asserts `denied` with `decidedBy: 'pio'`.
- The negative half (a 60 ms budget with no decision returns `pending`) is
  unchanged.

## Why it cannot lose the race any more

- The write only starts after the waiter has completed a poll, so the decision
  is observed in flight, never "already on disk" and never "before the waiter
  existed".
- The child's exit guarantees the decision reached disk before the assertion.
- The waiter resolves on its next poll (normally 20-40 ms); the 15 s budget is
  only a failure bound for a broken implementation, not the mechanism. It is a
  bound on a hang, not a sleep that decides the outcome.
- The budget is monotonic, so the wall clock cannot end it early.

## Verification

Command (the `env -u` is explained under Deviations):

```
env -u NODE_TEST_CONTEXT node --test --import ./test/helpers/isolate.js \
  --test-reporter=spec test/*.test.js
```

Five consecutive clean full runs, run back to back:

| run | exit | duration | tests | pass | fail |
| --- | ---- | -------- | ----- | ---- | ---- |
| 1 | 0 | 26 s | 1134 | 1134 | 0 |
| 2 | 0 | 26 s | 1134 | 1134 | 0 |
| 3 | 0 | 27 s | 1134 | 1134 | 0 |
| 4 | 0 | 27 s | 1134 | 1134 | 0 |
| 5 | 0 | 26 s | 1134 | 1134 | 0 |

Raw summary lines from the five runs (logs `green-2`..`green-5` and `green6-1`
in this session's run directory):

```
run 1 exit=0 26s | ℹ tests 1134 | ℹ pass 1134 | ℹ fail 0
run 2 exit=0 26s | ℹ tests 1134 | ℹ pass 1134 | ℹ fail 0
run 3 exit=0 27s | ℹ tests 1134 | ℹ pass 1134 | ℹ fail 0
run 4 exit=0 27s | ℹ tests 1134 | ℹ pass 1134 | ℹ fail 0
run 5 exit=0 26s | ℹ tests 1134 | ℹ pass 1134 | ℹ fail 0
```

Four earlier post-fix runs (`after-1`..`after-4`, 29/29/27/27 s, 1134/1134) were
also clean; that sequence was cut short by an agent harness restart, not by a
test failure, so it is not counted in the five.

`./verify.sh`:

```
env -u NODE_TEST_CONTEXT ./verify.sh
   ALL CHECKS PASSED
```

(syntax, unit tests, manifest, zero-dependency audit, hygiene, no-shell-execution
and the standalone smoke check; the dashboard and web suites ran because their
`node_modules` exist).

## Deviations and notes

- **Worktree setup, not a code change.** This worktree had no
  `dashboard/node_modules` or `web/node_modules` (both gitignored), so
  `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` failed to
  load `@simplewebauthn/server`. I symlinked both from the main checkout to run
  the suite; nothing tracked changed.
- **`NODE_TEST_CONTEXT=child-v8` was inherited by this session's shell** and
  makes `node --test` print "run() is being called recursively ... skipping
  running files" and exit 0 with zero tests. Every run above used `env -u
  NODE_TEST_CONTEXT` so the gate actually executed. This is an environment
  leak, not repo state, but it can turn `verify.sh` into a vacuous green; worth
  fixing in the runner that leaked it.
- **Unrelated pre-existing flake found.** One earlier 5-run attempt
  (`green-1`) failed `updateJson: read-modify-write across processes loses no
  increment` (`test/security.test.js:158`, expected 6, got 5). It is a real
  race in `src/state.js` `withFileLock`: the lock file is created empty with
  `openSync(..., 'wx')` and only then written with `{ pid, at }`; a waiter that
  reads it in that window sees no holder, declares it dead, unlinks it and
  enters the critical section too, so two increments are lost. Publishing the
  lock with content atomically (temp file + `linkSync`, or an empty-lock grace
  on the waiter) would close it. I did not change it: `src/state.js` belongs to
  `pkg-p2-state-lock-and-hygiene` (`docs/orchestration/tasks/pkg-p2-state-lock-and-hygiene.md`),
  and this task owns only `test/approvals.test.js` and `src/approvals.js`. That
  task should pick this up; until then the full-suite gate can still flake about
  one run in six on a loaded box, independently of the approvals test.
- The approvals test now spawns one short-lived node child per run, so it costs
  roughly 50-200 ms more than the previous `setTimeout` version.

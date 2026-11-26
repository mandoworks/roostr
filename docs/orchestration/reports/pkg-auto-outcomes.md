# pkg-auto-outcomes Report

## Summary
Implemented automatic 3-stage outcome recording (`exit`, `verify`, `review`) joined by `runId`, plus `reworkCount` tracking on re-dispatch and rejection.

## Changes
- `src/tasks.js`:
  - `dispatch()`: generates `runId` via `ledger.spawn()` before `spawnHeadless()`, passes `runId` to `spawnHeadless()`, persists `runId` on the task in `tasks.json`, and increments `reworkCount` when re-dispatching a task that already had a `runId`.
  - `verifyTask()`: includes `runId` and `stage: 'verify'` on `verify` ledger events, and appends an `outcome` event (`stage: 'verify'`) joined by `runId` when `task.runId` is present.
  - Added `acceptTask`, `rejectTask`, and `resolveAutoAccept(task, now)`, wired `accept` and `reject` in `main()`, and exported them.
- `src/runner.js`:
  - `spawnHeadless()`: stores `runId: opts.runId || null` on the worker registry entry.
  - `refreshHeadless()`: when a worker with `w.runId` transitions to `done` or `failed` and `!w.exitOutcomeRecorded`, appends a provisional `stage: 'exit'` outcome to the ledger (respecting `NODE_TEST_CONTEXT` and wrapping in try/catch) and sets `w.exitOutcomeRecorded = true`.
- `test/tasks.test.js` & `test/runner.test.js`:
  - Added tests covering `runId` persistence, `exit` outcome recording in `refreshHeadless()`, `verify` outcome joined by `runId`, `acceptTask`/`rejectTask`, and `resolveAutoAccept()`.

## Verification
- `node --test --import ./test/helpers/isolate.js test/tasks.test.js test/runner.test.js`
- `env -u HERDR_ENV ./verify.sh --public`

# pkg-auto-outcomes

## Goal
Close the outcome feedback loop automatically across three stages (`exit`, `verify`, `review`) joined by `runId`, and track `reworkCount` on re-dispatch or rejection.

## Owns
- `src/tasks.js`
- `src/runner.js`
- `test/tasks.test.js`
- `test/runner.test.js`

## Requirements
1. **Persist `runId` on dispatched tasks and worker registry entries**:
   - In `src/tasks.js` `dispatch()`:
     - When re-dispatching a task that previously had a `runId`, increment `t.reworkCount = (t.reworkCount || 0) + 1`.
     - Persist `t.runId = runId` on the task in `tasks.json`.
     - Pass `runId` to `spawnHeadless` (and store `runId: opts.runId || null` on the worker registry entry in `src/runner.js`) so the runner knows its ledger `runId`.
2. **Stage 1 (`exit`) automatic outcome in `src/runner.js`**:
   - When `refreshHeadless()` transitions a worker to a terminal state (`done` or `failed`) and the worker has `w.runId` and `!w.exitOutcomeRecorded`:
     - Append a provisional outcome entry via `ledger.append({ at: when, event: 'outcome', stage: 'exit', runId: w.runId, outcome: failed ? 'fail' : 'pass', rework: 0, cost: w.costUsd ?? null, durationMs, exitCode: w.exitCode ?? null, note: null }, options.ledgerFile)`.
     - Wrap in try/catch so a ledger error never fails a heartbeat, and respect `NODE_TEST_CONTEXT` (skip default-ledger write when `options.ledgerFile` is not provided during tests).
     - Mark `w.exitOutcomeRecorded = true`.
     - Keep `ledger.outcome()` untouched; multi-stage outcome entries use `stage: 'exit' | 'verify' | 'review'`.
3. **Stage 2 (`verify`) joined by `runId` in `src/tasks.js`**:
   - In `verifyTask()`:
     - Include `runId: task.runId || null` and `stage: 'verify'` on the ledger `verify` event.
     - When `task.runId` is present, also append `{ at, event: 'outcome', stage: 'verify', runId: task.runId, outcome: result, rework: task.reworkCount || 0, cost: null, durationMs: null, note: gate.ok ? null : 'owns gate failed' }`.
4. **Stage 3 (`review`) CLI commands in `src/tasks.js`**:
   - Add `roostr tasks accept <task-id> [--file <path>] [--rework N] [--cost N] [--note "<text>"] [--json]` and `roostr tasks reject <task-id> [--file <path>] [--rework N] [--note "<text>"] [--json]`.
   - `accept` marks the task `status: "done"` in `tasks.json` and, when `task.runId` exists, appends `{ at, event: 'outcome', stage: 'review', runId: task.runId, outcome: 'pass', rework, cost, durationMs, note }`.
   - `reject` marks the task `status: "pending"` (ready for rework), increments `task.reworkCount = (task.reworkCount || 0) + 1`, and, when `task.runId` exists, appends `{ at, event: 'outcome', stage: 'review', runId: task.runId, outcome: 'fail', rework: task.reworkCount, cost: null, durationMs, note }`.
   - Export a low-risk auto-accept helper (`resolveAutoAccept(task, now)`) for `docs`/`tests` tasks whose `verify` stage passed with clean `owns` and >24h elapsed without a `review` stage.
5. **Tests (`test/tasks.test.js`, `test/runner.test.js`)**:
   - Cover `runId` persistence on `dispatch`, automatic `exit` outcome on terminal state in `refreshHeadless`, `verify` outcome joined by `runId`, and `tasks accept` / `tasks reject` / `resolveAutoAccept`.
6. **Public hygiene**:
   - Zero em-dashes, zero external dependencies, zero machine-specific paths or private project names.

## Verification
Run:
```bash
node --test --import ./test/helpers/isolate.js test/tasks.test.js test/runner.test.js
env -u HERDR_ENV ./verify.sh --public
```

## Report
Write your concise report to `docs/orchestration/reports/pkg-auto-outcomes.md`.

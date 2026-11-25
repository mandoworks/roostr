# Report: pkg-p3-t3-question-approvals

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p3-t3-question-approvals.md`.

## What changed

Scope is exactly the owned files plus this report.

- `src/roostrd.js`: new `sweepT3Questions` phase in the tick.
- `src/approvals.js`: native-question resume text, `answered` status,
  `markApprovalAnswered`, and the t3 unblock state.
- `test/t3-questions.test.js` (new).
- `docs/orchestration/reports/pkg-p3-t3-question-approvals.md` (this file).

A blocked T3 native question now produces one Roostr approval. The operator
answers in the one inbox, and the answer is sent into the same T3 thread as a
`thread send`. No second queue to watch.

## Detection (`src/roostrd.js`)

`sweepT3Questions` runs directly after `sweepT3Workers` in `runCycle` and is
also exported for direct tests. For each live `t3` worker with a stored session:

- `threadStatus` is read once for the tick.
- `blocked` (`blockedOnThreadWait` or a positive `pendingRequestCount`):
  - Reuse the one pending approval for the worker (`pendingApprovalId`), any
    pending approval with the same `agentId`, or any pending approval carrying
    the same `context.threadId`.
  - Otherwise create an approval with `riskClass: "routine"`,
    `action: "answer T3 question"`, the worker's `host`/`cwd`, and a
    `context.summary` naming the thread link. `context.kind` is
    `"t3-question"` and both `threadLink` and `threadId` are stored.
  - Patch the worker with `pendingApprovalId` and `state: "waiting-approval"`,
    plus `hibernated: true` and `rssKb: 0`. A t3 local CLI is disposable and the
    thread keeps running, so the row is parked instead of holding a live pid.
  - No `worker.blocked` event is emitted again; `sweepT3Workers` already owns
    the transition event.
- Unblocked with a `pendingApprovalId`: close the mirror as `answered` with
  `decidedBy: "t3"`, clear `pendingApprovalId`, and restore `working` (or
  `done`/`failed` from the reported thread status).
- Every worker body is `try/caught`, so a status read or approval write failure
  never fails a tick.

`t3Approvals: { created, answered }` is added to the tick event.

## Decision (`src/approvals.js`)

`buildResumeTask` recognises a mirrored question (`action === "answer T3
question"` or `context.kind === "t3-question"`) and returns only the message the
thread needs:

- approved with a note: the note verbatim;
- approved without a note: `approved, continue`;
- denied with a note: `denied: <note>`;
- denied without a note: `denied`.

The existing resume path is unchanged otherwise: the stored t3 session reaches
`t3.buildSendArgs`, which emits `thread send <id> <text> --wait --json`. A t3
question also always resumes, even if the row was not marked hibernated.

After a denied send, `resumeHibernatedWorker` checks `threadStatus`; the worker
becomes `failed` only when T3 reports `stopped`, otherwise `working`. An
unreadable status leaves it `working` because the send already happened.

Every decision still calls `appendDecisionLog` to `decisions.jsonl`.

## Reconciliation (`answered`)

`markApprovalAnswered(id, { decidedBy, note }, options)` writes status
`answered`, `decidedBy`, `decidedAt`, a null/optional note, saves the file,
appends the same `event: "decision"` audit record, and emits the usual
`decided:<id>` bus event. `answered` is added to `VALID_STATUSES`.
`expireStaleApprovals` ignores it because it only expires `pending`.

## Tests (`test/t3-questions.test.js`)

Eleven hermetic tests, no live T3 and no live daemon:

- one approval per worker under a repeated sweep (same id, still pending);
- reuse of an existing pending approval found by thread when the worker lost its
  `pendingApprovalId`;
- approved note, approved-without-note, and denied text through an injected
  `spawnHeadless` send;
- denied state `working` versus `failed` when the injected status says stopped;
- `decisions.jsonl` audit entry for a decision;
- unblock reconciliation to `answered`/`decidedBy: "t3"` with both the worker
  patch and the audit record;
- no approval for a non-t3 worker;
- an approval write failure and a status failure both leaving the sweep intact.

## Verification

- `node --test test/t3-questions.test.js`: 11 passed, 0 failed.
- `node --test test/approvals.test.js test/roostrd.test.js
  test/t3-questions.test.js`: 54 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: exited 0, `ALL CHECKS PASSED` (syntax, full
  suite, manifest, zero-dependency audit, hygiene, shell guard, smoke).

The worktree had no `dashboard/node_modules`, so the dashboard tests initially
failed on `@simplewebauthn/server`. A symlink to the main checkout's
`dashboard/node_modules` supplied the ignored install for the verify run.

## Notes and follow-ups

- Exactly one pending approval exists per worker and per thread; the reuse
  lookup covers all three identities.
- If the resume send itself fails, the approval stays decided and the worker
  keeps `pendingApprovalId`; the next blocked sweep will file a fresh approval.
  A retry-until-delivered queue is a reasonable follow-up.
- `answered` approvals are kept in `approvals.json` like any decided record, so
  the board history and `decisions.jsonl` agree.

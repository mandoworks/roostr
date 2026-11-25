# Package Brief: `pkg-p3-t3-question-approvals`

## Objective
When a T3 thread blocks on a native question, surface exactly one Roostr approval for it and send the operator's answer back into the same thread. One inbox and one audit trail, no second place to check.

## Owned Files (`owns`)
- `src/approvals.js`
- `src/roostrd.js`
- `test/t3-questions.test.js` (new)
- `docs/orchestration/reports/pkg-p3-t3-question-approvals.md`

## Behavior

1. **Detection (`src/roostrd.js` sweep)**: when `t3.threadStatus` reports `blocked` or `pendingRequestCount > 0` for a `t3` worker, create one approval when none is pending for that worker:
   - `riskClass: "routine"`, `action: "answer T3 question"`, `host` from the worker, `context.summary` naming the thread link, `cwd` from the worker.
   - Store the approval id on the worker as `pendingApprovalId` and set `state: "waiting-approval"`.
   - Never duplicate: reuse the existing pending approval for that worker or thread.
2. **Decision (`src/approvals.js`)**: a t3 worker's resume is already a `thread send`, so the existing resume path is correct. Make sure the decided text reaches the thread:
   - Approved sends the operator note when present, otherwise `approved, continue`.
   - Denied sends `denied: <note>` and leaves the worker `failed` only if T3 reports stopped; otherwise `working`.
   - Append every decision to `decisions.jsonl` as today.
3. **Unblock reconciliation (`src/roostrd.js`)**: when a thread stops being blocked and its approval is still pending, mark it `answered` with `decidedBy: "t3"` and clear `pendingApprovalId`. Do not leave a stale question in the queue.
4. **Tests (`test/t3-questions.test.js`)**: create-once under a repeated sweep, reuse across ticks, decide-approved sends the note into the thread via an injected send, deny text, reconciliation clearing, and no approval for non-t3 workers.

## Verification
- `node --test test/t3-questions.test.js`
- `node --test test/approvals.test.js test/roostrd.test.js test/t3-questions.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies.
- Exactly one pending approval per worker and thread.
- An approval creation failure never fails a tick.

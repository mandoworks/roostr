# Report: pkg-p6-approval-integrity

- Branch: `crew/pkg-p6-approval-integrity`
- Status: Complete

## Changes Made

1. **`src/approvals.js`**
   - `cmdDecide` no longer defaults `--auth`. A decision without it exits 2 before touching the approval. `--auth` is validated against `passkey|token`.
   - `passkey` requires `--actor` and writes `actorAuth: "cli-passkey"`; `token` requires `--token-label` (stored role looked up) or `--role resident-operator`, and a supplied non-resident role is refused with a readable 403. Token claims write `actorAuth: "cli-token"`. `decideApproval` stores `authType` and `actorAuth` on the approval and both fields reach `decisions.jsonl`, so the log says which authority was claimed.
   - `maybeResumeAfterDecision` also revives a `failed` row that still carries this approval id, so a death noticed by the daemon does not strand an otherwise valid decision.
   - `resumeHibernatedWorker` signals a still-live stored pid and terminates it, waits up to 2000 ms for it to leave, then spawns. A pid that survives the wait, and a new pid equal to the old one, produce one stderr warning and are recorded as `resumeWarning`. `resumedAt` is stamped on a successful resume.
   - A failed resume waits 3000 ms, retries once, then marks the worker `failed` with `resumeError`, clears `pendingApprovalId`/`hibernated`, and returns the error. `cmdDecide` still awaits it.
   - `expireStaleApprovals` returns the rows it expired and, after releasing the lock, resumes each worker with the denial text. A T3 mirror with no thread id is marked `failed` with `resumeError` instead of being left parked.
   - Resume spawn options now carry `model`, `effort`, `placement`, `placementReason` and a rebuilt `remote`, and fall back to the context thread id for a T3 send.
   - `createT3Approval` re-checks pending T3 mirrors for the worker and thread under the approvals file lock, returning `{ approval, created }`; `createApproval` was split so both paths share one builder.

2. **`bin/roostr`**
   - Help comment records that `decide` requires `--auth`, that a token needs `--role` or `--token-label`, and that a passkey needs `--actor`.

3. **`src/roostrd.js`**
   - `reconcileDeadWorkers` inspects hibernated rows too. A dead pid on a hibernated row with no T3 session becomes `failed` with `note`/`resumeError: "died while hibernated"` and clears `hibernated`; live pids, null pids and T3 threads with a session are left alone.
   - `sweepT3Questions` uses `createT3Approval` when the API offers it, so two concurrent sweeps reuse one mirror instead of filing twice. The `createApproval` fallback is kept for injected fakes.
   - `expireApprovals` forwards resume dependencies, and `runCycle` waits for timeout-triggered resumes before broadcasting a tick.

4. **`dashboard/src/skills-bridge.js` and `dashboard/src/app.js`**
   - `/agents/api/skills/verify` remains gated on the passkey session plus the step-up nonce. A bare `X-Roostr-Token` request is refused with 403 before the CSRF gate, and the refusal is audited.
   - The verify response carries the actor and the verified hashes, and the audit summary records `actor=... hashes=...`.
   - Web approval decisions now record `actorAuth` (`passkey-session` or `token`) through the bridge.

5. **`src/registry.js` and `src/board/views.js`**
   - Added `resumeError`, `resumeWarning`, `resumedAt` and `note` to the writable patch and record field lists. The local TUI decision path records `actorAuth: "cli-passkey"`.

6. **Tests**
   - `test/approval-integrity.test.js` (new): missing/unknown `--auth`, passkey actor requirement and logged CLI claim, token role rules, big-decision token refusal, signal-before-spawn ordering, reused-pid warning, retry-then-fail, TTL denial resume, TTL T3 mirror with no thread, hibernated death, revival of a failed hibernated row, and mirror deduplication.
   - `test/approval-role.test.js` and `test/roostrd.test.js` updated for the new CLI requirement and the hibernated reconciler.
   - `dashboard/test/app.test.js` asserts the returned actor/hashes, the audit summary, and the token 403.
   - `test/t3mcp.test.js` now pins the "no token means ssh" case to a nonexistent token file inside its fixture, so a developer's real `~/.roostr/t3-mcp-token` cannot make that test fail on one machine only.

## Notes

- `--auth passkey` is still a CLI assertion, not a verified WebAuthn ceremony; `actorAuth: "cli-passkey"` is what makes that explicit in the audit trail.
- Hibernation and the decision path remain in-process: no live daemon or Mac link was exercised.
- `dashboard/node_modules` is absent in a fresh worktree and root tests import dashboard auth. The main checkout's `dashboard/node_modules` was symlinked in to run the suite locally; the link is untracked/gitignored.

## Verification

- `node --test test/approval-integrity.test.js test/approvals.test.js test/roostrd.test.js`: 57 tests, 0 failed, exit 0.
- `node --test test/approval-role.test.js test/t3-questions.test.js test/approval-policy.test.js`: 38 tests, 0 failed, exit 0.
- `(cd dashboard && npm test)`: 47 tests, 0 failed, exit 0.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`, exit 0.
- No em dashes added. No commit or push performed.

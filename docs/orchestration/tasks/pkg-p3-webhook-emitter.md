# Package Brief: `pkg-p3-webhook-emitter`

## Objective
Emit Roostr lifecycle events to a signed webhook receiver, so no agent has to poll the repo or the board. The contract is fixed in `docs/orchestration/p2-rollout-design.md` and in the relay thread with nova. Build the emitter, not the receiver.

## Owned Files (`owns`)
- `src/webhooks.js` (new)
- `src/daemon.js`
- `bin/roostr`
- `test/webhooks.test.js` (new)
- `docs/orchestration/reports/pkg-p3-webhook-emitter.md`

## Contract (must match exactly)
Envelope:
`{ id, spec_version: "1", host, project?, kind, event, severity, at, run_id?, parent_id?, worker_id?, pane_id?, agent?, status?, task?, model?, effort?, tokens?, cost?, verdict?, exit_code?, checks?, evidence_ref?, note? }`

- `id` is a stable ULID generated once and reused across retries.
- `event` enum: `worker.spawned`, `worker.heartbeat`, `worker.blocked`, `worker.done`, `worker.failed`, `desk.blocked`, `desk.idle`, `gate.result`, `acceptance.verdict`, `smoke.verdict`, `backup.result`, `tag.cut`, `package.finished`, `pool.low`.
- `status` stays the registry vocabulary: `working | waiting-approval | blocked | idle | done | failed`.
- `tokens` and `cost` are `null` mid-flight, otherwise `{ v, provenance: "reported" | "estimated" }`.
- `severity`: `info` deliver-only, `notice` plus board, `action` and `critical` may wake.
- `checks` is `[{ name, verdict: "pass" | "fail", exit_code?, evidence_ref? }]`; `verdict` is `GO | NO-GO` for acceptance and `pass | fail` for gates.

Signing: Standard Webhooks v1, `webhook-id: <id>`, `webhook-timestamp: <unix seconds>`, `webhook-signature: v1,<base64 HMAC-SHA256 over "<id>.<timestamp>.<raw body>">`. Five minute tolerance on the receiver side.

Retries: 1 s, 5 s, 30 s, 2 min, 10 min, 30 min, then append to `~/.roostr/webhooks-dead-letter.jsonl`. Any 2xx stops. 4xx except 408/429 is terminal. Dedupe on `id` for 24 h in memory.

Rate cap: per-host token bucket 60/min, burst 20. `worker.heartbeat` coalesces to at most one per worker per 30 s.

## Implementation Requirements

1. **`src/webhooks.js`** (zero deps):
   - `envelope(input)` builds a validated envelope (ULID-like monotonic id, `spec_version`, `at`).
   - `sign(secret, id, timestamp, body)` returns the `v1,` signature.
   - `emit(event, input, deps)` with injected `fetch`, `now`, `sleep`, `secret`, `url`, `host`, `deadLetter`. Skip cleanly when no URL or secret. Apply dedupe, coalescing and the token bucket before sending.
   - Env: `ROOSTR_WEBHOOK_URL`, `ROOSTR_WEBHOOK_SECRET`, `ROOSTR_WEBHOOK_SECRET_FILE` (read, 0600), `ROOSTR_WEBHOOK_HOST` (default `ovh`), `ROOSTR_WEBHOOK_DISABLED=1`.
2. **Daemon lifecycle (`src/daemon.js`)**:
   - Emit `worker.spawned` and `worker.heartbeat` when a spawn/refresh is observed, `worker.blocked` / `worker.done` / `worker.failed` on state transitions, `gate.result` from a verification result, `backup.result` from a capture result, and `pool.low` when the burn ratio crosses the existing threshold.
   - Emission is best-effort: a webhook failure never fails a spawn, decision or gate.
3. **CLI (`bin/roostr`)**:
   - `roostr webhook test [--json]`: emit one synthetic `notice` event and print status, attempts and the envelope id.
   - `roostr webhook status [--json]`: configured or not, host, dead-letter count, and the last five dead-letter entries.
4. **Tests (`test/webhooks.test.js`)**: envelope shape and id stability across retries, signing vector, severity gating, bucket refusal, heartbeat coalescing, dedupe, retry then dead-letter, disable switch, daemon transition emission with injected deps, and the two CLI paths with injected emit.

## Verification
- `node --test test/webhooks.test.js`
- `node --test test/daemon.test.js test/webhooks.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies, `execFile` only, no `shell: true`.
- Never block the lifecycle path; a slow receiver gets the retry ladder, not the caller.

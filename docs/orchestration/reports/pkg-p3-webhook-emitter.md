# Report: `pkg-p3-webhook-emitter`

Status: DONE.

## Objective recap

Add a signed lifecycle webhook emitter so no agent has to poll the repo or the
board. The envelope, event enum, severity routing, Standard Webhooks v1 signing,
retry ladder, dedupe, coalescing and rate cap are fixed by the brief, and the
daemon lifecycle and CLI must use them without ever blocking a spawn, decision
or gate. The receiver is out of scope.

## What changed

### 1. Emitter (`src/webhooks.js`, new)

Zero external dependencies. Every I/O edge is injectable: `fetch`, `now`,
`sleep`, `secret`, `secretFile`, `url`, `host` and `deadLetter`.

- `envelope(input, deps)` validates and builds the exact contract envelope:
  `{ id, spec_version: "1", host, project?, kind, event, severity, at, run_id?,
  parent_id?, worker_id?, pane_id?, agent?, status?, task?, model?, effort?,
  tokens?, cost?, verdict?, exit_code?, checks?, evidence_ref?, note? }`.
  `kind` is derived from the event prefix (or supplied and validated), `at`
  defaults to an ISO timestamp, `tokens` and `cost` default to `null` and
  otherwise must be `{ v, provenance: "reported" | "estimated" }`, and `checks`
  entries must be `{ name, verdict: "pass" | "fail", exit_code?, evidence_ref? }`.
  `status` stays the registry vocabulary. An unknown event, status, severity or
  verdict throws, and `emit` turns the throw into an error result.
- `id` is a monotonic ULID: 48 bits of millisecond time plus 80 random bits,
  incremented inside the same millisecond. It is minted once and reused across
  every attempt, so a receiver can dedupe on it.
- Default severity routing follows the contract: `info` for spawned, heartbeat
  and backup; `notice` for done, desk idle, gate, acceptance and smoke verdicts,
  tag and package finish; `action` for blocked, failed, desk blocked and failing
  gates; `critical` for `pool.low`. A caller may raise severity and
  `ROOSTR_WEBHOOK_MIN_SEVERITY` (default `info`) drops anything below the floor.
- `sign(secret, id, timestamp, body)` returns
  `v1,<base64 HMAC-SHA256 over "<id>.<timestamp>.<raw body>">`. `whsec_` is
  stripped and a base64 secret is decoded, matching Standard Webhooks; a plain
  string is used as UTF-8. The emitted headers are `webhook-id`,
  `webhook-timestamp` and `webhook-signature`.
- Retry ladder: immediate attempt, then 1 s, 5 s, 30 s, 2 min, 10 min, 30 min,
  then one JSON line in the dead letter (default
  `~/.roostr/webhooks-dead-letter.jsonl`, mode `0600`). Any 2xx stops. 4xx
  except 408/429 is terminal and dead-letters at once; 408, 429, 5xx and network
  errors walk the ladder.
- Dedupe on `id` for 24 h in memory, heartbeat coalescing to one per worker
  (`worker_id` or `pane_id`) per 30 s, and a per-host token bucket of 60/min
  with a burst of 20. All three run before the network and return a skipped
  result instead of sending.
- Configuration: `ROOSTR_WEBHOOK_URL`, `ROOSTR_WEBHOOK_SECRET`,
  `ROOSTR_WEBHOOK_SECRET_FILE` (read, trimmed, flagged
  `secret-file-permissive` when group or world readable),
  `ROOSTR_WEBHOOK_HOST` (default `ovh`), `ROOSTR_WEBHOOK_DEAD_LETTER` and
  `ROOSTR_WEBHOOK_DISABLED=1`. No URL, no secret, or disabled skips cleanly
  before any I/O. `emit` never throws.
- `mainWebhook(argv, deps)` implements the CLI and accepts an injected `emit`,
  so both commands are testable without a receiver.

### 2. Daemon lifecycle (`src/daemon.js`)

All emission is fire-and-forget through one `emitDaemon` helper. The helper
prefers an injected `options.emit` or `options.webhookDeps.emit`, always catches
synchronously, attaches a `.catch()`, and can collect promises in
`options.webhookPending` for tests. A slow receiver therefore never delays a
caller.

- `processEvent` emits `worker.heartbeat` on a working observation,
  `worker.blocked` on blocked or waiting-approval, `worker.failed` on failed,
  `worker.done` on done and `desk.idle` on idle. Duplicate deliveries still
  emit nothing.
- `executePlan` emits `worker.spawned` plus `worker.heartbeat` after a
  successful herdr or headless spawn, and `worker.failed` with the spawn error
  when either path throws.
- `gate.result` via `emitGateResult(result)` with pass/fail checks,
  `acceptance.verdict` via `emitAcceptanceVerdict(result)` with `GO | NO-GO`,
  and `backup.result` via `emitBackupResult(rows)` with one check per workspace.
  A failing gate or acceptance raises severity to `action`; a failed backup row
  does the same.
- `evaluateCircuitBreakers` emits `pool.low` only when the state actually
  crosses the existing 0.15 pool or 0.80 burn thresholds, with `critical` for a
  pause and `action` for a throttle. Module state is reset by
  `resetBreakerStatus()`.
- `LIFECYCLE_STATES` gained `failed` and `waiting-approval`, both already in the
  envelope status vocabulary.

### 3. CLI (`bin/roostr`)

- `roostr webhook test [--json]` emits one synthetic `package.finished`
  (`notice`) event and prints `ok`, status, attempts and the envelope id.
  Exit 1 on a failed delivery or a clean skip, so a smoke is honest.
- `roostr webhook status [--json]` reports configured yes/no, host, disabled
  state, the dead-letter path and count, and the last five entries (newest
  first).
- Both help lines are documented and an unknown subcommand exits 2.

## Tests (`test/webhooks.test.js`, new)

24 cases, all with injected deps:

- envelope shape, derived kind, meter/check validation and rejection of unknown
  event, status and provenance;
- ULID shape, monotonicity and uniqueness inside one millisecond;
- the published Standard Webhooks v1 signing vector, plus a raw-secret HMAC;
- stable id and raw body across retries, with headers verified against `sign`;
- severity defaults, caller override and the minimum-severity floor;
- 20-request burst, per-host refusal and one-token-per-second refill;
- heartbeat coalescing per worker and release after 30 s;
- duplicate suppression inside 24 h and resend after it;
- full retry ladder, exact sleep list, one dead-letter line with mode `0600`,
  and an unwritable dead-letter path that still resolves;
- terminal 400 stops at one attempt, while 408 and 429 retry;
- disable switch via deps and env, missing URL and missing secret skipping with
  zero fetches;
- secret-file read, permissive-mode warning and unreadable file;
- env-only configuration and `emit` never throwing on a bad event, bad severity
  or throwing fetch;
- daemon transition, spawn success/failure, gate, acceptance, backup and
  `pool.low` crossing emissions, and a throwing emitter not failing a spawn or
  a gate;
- both CLI paths with an injected emit, plus help and unknown subcommand.

## Verification

```
$ node --test test/webhooks.test.js
# tests 24
# pass 24
# fail 0

$ node --test test/daemon.test.js test/webhooks.test.js
# tests 50
# pass 50
# fail 0

$ env -u HERDR_ENV ./verify.sh
...
   ok   all tests pass
   ok   no machine paths or private project names in shipped files
   ok   no em dashes
   ok   no shell execution: every command runs through execFile with an argv array
   ok   bin/roostr --json read the standalone board with HERDR_ENV unset
   ALL CHECKS PASSED
```

Live signing smoke against a local receiver confirmed a signed `POST` (the
receiver recomputed the HMAC and matched), a `204` stop at attempt 1, and the
CLI printing the same id the receiver saw. `roostr webhook status` against a
seeded dead letter printed the count and the entry, and a disabled run printed
`skipped reason=disabled`.

## Scope note

`verify.sh` initially failed in this worktree on
`dashboard/src/auth.js` requiring `@simplewebauthn/server`, because
`dashboard/node_modules` exists only in the primary checkout and is not tracked.
Linking the primary checkout's `dashboard/node_modules` into this worktree
(a local, untracked symlink) made the whole suite green. No package or source
change was needed for it.

## Files changed

- `src/webhooks.js` (new)
- `src/daemon.js`
- `bin/roostr`
- `test/webhooks.test.js` (new)
- `docs/orchestration/reports/pkg-p3-webhook-emitter.md`

ENRIQUE_DONE

# Package Brief: `pkg-p4-share-client`

## Objective
Contribute run metrics from the local ledger to the public leaderboard: shared by default, globally opt-outable, per-run private, signed, and never sending a prompt.

## Owned Files (`owns`)
- `src/share.js`
- `src/config.js`
- `bin/roostr`
- `test/share.test.js`
- `docs/orchestration/reports/pkg-p4-share-client.md`

## Behavior
- Config gains `share: { mode: "on" | "off", url }`, default `on` and `https://roostr.mando.works`. Existing configs without it behave as `on`; an env `ROOSTR_SHARE=off` wins.
- Key material at `<state-dir>/share.json`, `0600`: `{ id: uuid, secret: 32-byte hex, createdAt }`. Generated on first sync. `secret` never printed by default.
- `roostr share status [--json]`: mode, url, key id (not secret), pending, uploaded, private counts, last error.
- `roostr share enable|disable`: flip the mode in config atomically.
- `roostr share private <run-id>` / `unprivate <run-id>`: keep a private set in `<state-dir>/share-state.json`. `share-state.json` also stores uploaded run ids and a small retry queue.
- `roostr share sync [--dry-run] [--limit N] [--json]`: read `orchestration.jsonl`, join each `outcome` with its `spawn` by runId, build the envelope from the contract, skip private/uploaded/older-than-30d, sign and POST with the contract headers, stop on `429` and keep the rest queued. A failure never throws out of the CLI.
- `roostr share export [--json]`: print the exact envelopes that would be sent, for inspection.
- `taskHash` is sha256 of the task string; no task text, prompt or path leaves the machine. `tokens` include `provenance: "reported"`.
- Only rows with a terminal `outcome` are eligible. `rework` defaults 0; `durationMs` from the ledger.

## Tests
- Envelope from a spawn+outcome pair, prompt never present.
- Mode off sends nothing; private skips one; already-uploaded skips.
- 429 stops and keeps the queue; 500 retries and records last error; dry-run sends nothing.
- Key created once, 0600, reused; timestamp/signature headers match the contract vector.
- `export` writes the same payloads.

## Verification
- `node --test test/share.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies, `fetch` injectable.
- Never block or crash outcome recording.
- `share.json` and `share-state.json` are 0600.

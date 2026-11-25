# Report: `pkg-p4-share-client`

Status: DONE.

## Objective recap

Contribute sanitized run metrics from the local orchestration ledger to the
public leaderboard: shared by default, globally opt-outable, per-run private,
signed, and never sending a task, prompt or path. Follow
`docs/orchestration/public-routing-contract.md` exactly, keep core zero
dependency with an injectable `fetch`, and make a failed upload unable to break
outcome recording or the CLI.

## What changed

### 1. Config (`src/config.js`)

- `defaultConfig()` now carries `share: { mode: "on", url:
  "https://roostr.mando.works" }`. An existing config with no `share` key is
  normalized to that default, so it behaves as on.
- `normalize` accepts `share.mode` as `on` or `off` and a `share.url` that must
  parse as http(s); a bad value warns and falls back to the default. Trailing
  slashes are stripped once so the endpoint path never doubles up.
- `loadConfig` applies `ROOSTR_SHARE=on|off` after the stored preference. The
  override clones the cached value, so removing the env var restores the file
  setting instead of sticking.
- `loadRaw` is split out and exported for callers that need the stored value
  without an env override (`share enable|disable`).
- `SHARE_MODES` and `SHARE_URL` are exported.

### 2. Share client (`src/share.js`, new)

Zero external dependencies. Every I/O edge is injectable: `fetch`, `sleep`,
`now`, `host`, `env`, `config`, `keyFile`, `stateFile` and `ledgerFile`.

- **Key material**: `<state-dir>/share.json`, mode `0600`, holding `{ id,
  secret, createdAt }` where `id` is a UUID v4 and `secret` is 32 random bytes
  hex. Minted only on the first real sync, never on `status`. Status prints the
  key id and never the secret. A permissive key file is reported as a warning.
- **State**: `<state-dir>/share-state.json`, mode `0600`, holding the private
  set, uploaded run ids and a bounded retry queue (plus the last error). Writes
  go through the existing atomic JSON writer and its advisory lock for private
  toggles.
- **Envelope** (`envelopeFor`): the contract field order `{ schema: 1, id, at,
  host, tool, model, effort, kind, outcome, rework, durationMs, costUsd?,
  taskHash, tokens: { v, provenance: "reported" }, source }`. `id` is the run
  id, `taskHash` is SHA-256 of the task string, `costUsd` is omitted when the
  ledger has no cost, and nothing textual about the task leaves the machine.
- **Eligibility** (`pendingEnvelopes`): only `outcome` rows with a terminal
  `pass|fail|blocked` that join a `spawn` by run id, not private, not already
  uploaded, and not older than 30 days on the spawn timestamp. Queued ids are
  retried first. `--limit` caps the batch.
- **Transport** (`deliver`, `sync`): `POST <url>/api/contribute`,
  `Content-Type: application/json`, `X-Roostr-Key`,
  `X-Roostr-Timestamp` (unix seconds) and `X-Roostr-Signature`
  (`v1,<base64 HMAC-SHA256 over "<key-id>.<timestamp>.<raw body>">`). Any 2xx
  is success, a network error or 5xx retries twice and then records the error
  and keeps the row queued, and a 429 stops the batch and keeps this row and
  every remaining row queued. `sync` catches everything, so sharing can never
  throw into a caller.
- **Privacy/mode**: `ROOSTR_SHARE=off` or the stored mode off sends nothing.
  `--dry-run` builds and returns envelopes without writing state or making
  requests.
- **CLI** (`main`): `status [--json]`, `enable`, `disable`, `private <run-id>`,
  `unprivate <run-id>`, `sync [--dry-run] [--limit N] [--json]`, `export
  [--json]`. `status` reports mode, URL, key id, pending, uploaded, private and
  the last error. `export` prints exactly what a sync would send. Unknown
  subcommands and missing arguments return 2 rather than throwing.

### 3. CLI wiring (`bin/roostr`)

- Added the `roostr share` command to the header map and to dispatch. Async
  `main` is chained with a `.catch` that turns a failure into exit code 1.

### 4. Tests (`test/share.test.js`, new)

16 tests cover the required cases: envelope shape and join, prompt/repo/pane
absence, task hash, config default and env precedence, mode off, dry run,
private skip, uploaded skip, terminal-only and 30-day window, 429 stop with the
queue retained, 5xx retry then recorded error, network error containment, key
minted once with `0600` and reused, both state files `0600`, the fixed
contract signature vector, contract path/headers/body on the wire, `export`
matching a sync payload, private toggling and id validation, atomic
enable/disable, exit code 2 paths, and `status` not minting a key.

## Verification

- `node --test test/share.test.js`: 16 pass, 0 fail.
- `node --test test/*.test.js`: all pass (the worktree needs a dashboard
  `node_modules` for the existing dashboard suites; a symlink to the main
  checkout was used and is untracked).
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`, including the syntax,
  full unit suite, zero-dependency audit, no-em-dash and no-shell checks, and
  the standalone board smoke test.

## Decisions and notes

- The HMAC key is the stored 64-character hex secret used as UTF-8, matching
  the other signed emitter in this repo. The server side must use the same
  reading of the secret; this is the one point where the contract leaves room
  for interpretation.
- `tool` comes from the spawn row when a newer ledger records it, otherwise the
  configured default tool, else `unknown`. `model` and `effort` keep the ledger
  value or `unknown`.
- `tokens` has no ledger source, so `v` is 0 unless a row records a numeric
  `tokens` value; provenance is always `reported` per the brief.
- The 30-day cutoff is measured on the spawn time, not upload time, so an
  ancient row cannot sneak into a batch through the retry queue.
- `private` is local only in this package. The contract also exposes
  `POST /api/contribution/:id/private`; a row already uploaded and later marked
  private stays in the uploaded count until a follow-up wires that call.
- `share sync` is explicit. Nothing in `ledger.outcome` was touched, so this
  package does not change outcome-recording timing at all.

# pkg-p2-approvals-engine-and-web report

Owner: Enrique (branch `crew/enrique`, worktree `.worktrees/enrique`).
Task: `docs/orchestration/tasks/pkg-p2-approvals-engine-and-web.md`.
Reference blueprint: `docs/orchestration/reference-code/approvals.js`.

## What changed

Scope: the package's owned files plus the one required dispatch line in
`bin/roostr`.

- `src/approvals.js` (new)
- `test/approvals.test.js` (new)
- `dashboard/src/approvals-bridge.js` (new)
- `dashboard/src/app.js`
- `dashboard/public/control/index.html`
- `dashboard/public/control/app.js`
- `dashboard/public/control/style.css`
- `dashboard/test/app.test.js`
- `bin/roostr` (dispatch + help line only)
- `docs/orchestration/reports/pkg-p2-approvals-engine-and-web.md` (this file)

Committed on `crew/enrique`; not pushed.

### `src/approvals.js` (new)

Zero external dependencies; `node:crypto` and `node:events` only. Every write is
atomic (temp file + `chmod 0600` + `renameSync`).

- Storage under `~/.roostr/` via `src/state-dir.js` `resolvePath`:
  `approvals.json` (active + recent objects, schema `{ schema, updatedAt,
  approvals }`) and `decisions.jsonl` (append-only audit of every decision and
  TTL expiry). Overrides: `ROOSTR_APPROVALS`, `ROOSTR_DECISIONS`, plus
  `ROOSTR_STATE_DIR` / `CREW_BOARD_STATE_DIR`; every public function also takes
  an `options` object with `{ file, dir, env, now }` for isolated tests.
- Approval schema: `{ id, agentId, owner, host, action, command, cwd, riskClass,
  context, status, requestedAt, expiresAt, decidedAt, decidedBy, decisionNote,
  grillSessionId, grillSpecPath }` plus `actorHostScope` after a token decision.
  Risk classes `routine | big-decision`; `DEFAULT_TTL_MS = 86400000` (24h).
- `expireStaleApprovals(now, options)` transitions any `pending` item with
  `now >= Date.parse(expiresAt)` to `denied-timeout`, `decidedBy: 'system:ttl'`,
  appends to `decisions.jsonl`, and emits `decided:<id>`.
- `decideApproval({ id, decision, actor, authType, actorRole, actorHostScope,
  note, grillSpecPath, now, options, deps })` authority:
  - `big-decision` with `authType !== 'passkey'` throws `403` with the exact
    message `big-decision approvals require human passkey session`.
  - `routine` with `authType === 'token'` is allowed only when `host === 'ovh'`
    and the actor is `hermita` or `actorRole === 'resident-operator'`;
    `host === 'mac'` throws `403` (passkey required).
  - `404` unknown id, `409` already decided, `400` bad decision.
  - Records the decision, appends the audit line, emits, then triggers
    auto-resume when the worker is `hibernated: true`.
- Lifecycle / zero-RAM hibernation:
  - `markWorkerWaitingApproval(workerId, approval, { hibernated })` patches the
    registry worker with `state: 'waiting-approval'`, `hibernated`,
    `rssKb` (0 when hibernated), `pendingApprovalId`, `updatedAt`,
    `lastHeartbeat`.
  - `waitForApproval(id, ms, options)` is the in-process (dashboard) long-poll:
    resolves on the bus `decided:<id>` event, on a file change from another
    process, or at the deadline with the still-pending approval.
  - `waitForApprovalFile(id, { timeoutMs, pollMs, options })` is the CLI
    cross-process poll of `approvals.json`.
  - `resumeHibernatedWorker(approval, { options, deps, worker })` builds a
    resume task that injects the signed decision, the operator note, and any
    cooked `grillSpecPath`, then wakes the worker. It prefers an injected
    `deps.resumeAfterApproval` (or `runner.resumeAfterApproval` when present)
    and otherwise falls back to the existing `runner.spawnHeadless` with the
    worker's stored `sessionId`. After a wakeup it clears `hibernated`, restores
    `state: 'working'`, sets the new `pid`, and clears `pendingApprovalId`.
  - `pendingResumes` (Map id -> promise) lets a caller await an in-flight wakeup.
- CLI `main(argv, deps)`:
  - `roostr approval request --agent <id> --action <text> [--risk routine|big-decision]
    [--host ovh|mac] [--command <cmd>] [--cwd <dir>] [--context <text>]
    [--owner <name>] [--ttl-ms <n>] [--json]` creates the approval and marks the
    worker `waiting-approval` (not yet hibernated).
  - `roostr approval wait <id> [--timeout-sec 60] [--worker <id>] [--poll-ms 1000]
    [--json]` polls up to the timeout; if decided prints the JSON decision and
    exits `0` (`approved`) or `2` (anything else); if still pending (or
    immediately for `big-decision`) it hibernates the worker, prints
    `HIBERNATED_FOR_APPROVAL <id>`, and exits `0`.
  - `roostr approval decide <id> --decision approved|denied [--actor <name>]
    [--auth passkey|token] [--role resident-operator] [--host-scope ovh|mac]
    [--note <text>] [--grill-spec <path>] [--json]`.
  - `roostr approval list [--status pending|all] [--json]` returns approvals
    sorted `big-decision` first then oldest `requestedAt`, plus the recent
    `decisions.jsonl`.

### `dashboard/src/approvals-bridge.js` (new)

Dependency-injected adapter over `src/approvals.js` scoped to `roostrStateDir`:

- `create/paths`, `list({ status })`, `get(id)`, `wait(id, ms)`, `decide(id, ...)`,
  `grill(id, { actor })`.
- `big-decision` creation dispatches best-effort notifications: a PioRelay
  message to `roman` (`sendRelay`, default `muse.sendPioRelayMessage`) and a Web
  Push / Pushover webhook POST when `pushUrl` / `ROOSTR_PUSH_URL` is configured.
  Notification failures never fail creation.
- `grill` POSTs `{ action, command, context, meta }` to
  `${GRILLD_URL|http://127.0.0.1:7433}/api/v1/sessions`, stores `grillSessionId`
  (and `grillSpecPath` when grilld returns one) on the approval, and returns the
  Coop Board URL.

### `dashboard/src/app.js`

- Added `POST /agents/api/approvals` and `POST /agents/api/approvals/:id/decide`
  to the early agent bridge: `X-Roostr-Token` OR a passkey session. A passkey
  caller must still send `X-Roostr-CSRF: 1` + the configured `Origin`; a token
  caller is not required to. Token decides default `actor` to `hermita` and
  `actorRole` to `resident-operator`.
- Added, behind the passkey session gate:
  - `GET /agents/api/approvals?status=pending|all` (sorted approvals + recent
    decisions).
  - `GET /agents/api/approvals/:id/wait?timeout=<sec>` (long-poll, 0-120s).
  - `POST /agents/api/approvals/:id/grill` (passkey + CSRF).
- Audit entries: `approvals.create`, `approvals.decide`, `approvals.grill`,
  `approvals.auth_denied`.
- `createApp` gained an `approvalsDeps` seam forwarded to the bridge (used by
  tests to stub relay/push/grilld).

### Web Control UI (`dashboard/public/control/`)

- `index.html`: an **Approvals** card with a live pending-count badge, refresh
  button, status line, the approval cards, and a nested collapsible **Decision
  Log** table.
- `app.js`: `refreshApprovals`/`renderApprovals`, per-card risk badge
  (`BIG-DECISION` red, `ROUTINE` amber), host badge (`OVH` / `MAC`),
  agent/action/`command`/`cwd` preview, optional note input, **Approve** /
  **Deny** / **Grill First** buttons, decision-log rendering, and wiring into
  the initial load, the 5s poll, the section toggle, and the refresh button.
- `style.css`: `.approval-card`, `.risk-badge.risk-big|risk-routine`,
  `.host-badge.host-ovh|host-mac`, `.approval-actions`, `.approval-note`.

## Verification

- `node --test test/*.test.js`: **585 pass / 0 fail** (16 new in
  `test/approvals.test.js`).
- `(cd dashboard && npm test)`: **35 pass / 0 fail** (1 new HTTP integration
  test covering the approvals routes; all pre-existing tests still pass).
- `env -u HERDR_ENV ./verify.sh`: **ALL CHECKS PASSED** (syntax, tests, manifest,
  zero-dependency audit, hygiene, no shell execution). No `--public` warnings
  originate from the files in this package.
- `node bin/roostr approval --help`: the new dispatch branch prints the
  `request | wait | decide | list` usage and exits `0`.

New coverage, mapped to the brief:

- `routine` OVH token approval (unit + HTTP), `routine` Mac token rejection
  `403` (unit + HTTP), non-hermita token rejection `403`.
- `big-decision` token rejection `403` (exact message) and passkey approval
  (unit + HTTP).
- Passkey `routine` approval on Mac.
- 24h TTL `denied-timeout` with `decidedBy: system:ttl` and a `decisions.jsonl`
  entry (file 0600).
- `request` marks `waiting-approval`; `wait` hibernates after 60s-equivalent
  timeout -> `hibernated: true`, `rssKb: 0` -> auto-resume on decision spawns
  with the stored `sessionId`, the note, and the cooked spec path, then clears
  the hibernation flags.
- Cross-process wait (file poll) observes a decision from another writer.
- Big-decision `wait` hibernates immediately without polling.
- `/grill` escalation stores `grillSessionId`, returns the Coop Board URL, and
  rejects non-passkey callers.

## Deviations and integration seams

- The blueprint's `stateDir.resolveStateDir()` does not exist in this tree;
  paths resolve through `state-dir.resolvePath` (the same helper `registry.js`
  uses).
- Hibernation fields (`hibernated`, `pendingApprovalId`) are written by a small
  atomic registry patcher inside `src/approvals.js`, not by `src/registry.js`:
  `registry.js` is owned by `pkg-p2-registry-governor` and its fixed
  `RECORD_FIELDS` would strip unknown fields. The patch preserves all existing
  worker fields and the array-vs-`{ workers }` container.
- `runner.resumeAfterApproval` does not exist yet; `src/runner.js` is owned by
  another package. `resumeHibernatedWorker` uses that hook when it appears and
  otherwise resumes through the public `runner.spawnHeadless` API.
- `bin/roostr` is owned by `pkg-p2-herdr-demotion-and-orchestrator`, but the
  brief requires a real `roostr approval` entrypoint, so this package adds only
  the dispatch branch (`argv[0] === 'approval'` -> `require('../src/approvals').main(...)`)
  and its help line. No other `bin/roostr` behavior changed.
- Added `--poll-ms` to `approval wait` (defaults to 1000ms) so cross-process
  polling is testable and tunable; the 60s default timeout is unchanged.

ENRIQUE_DONE

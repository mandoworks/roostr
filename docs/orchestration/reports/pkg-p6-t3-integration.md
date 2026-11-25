# Report: pkg-p6-t3-integration

Owner: dispatched worker (branch `crew/pkg-p6-t3-integration`).
Task: `docs/orchestration/tasks/pkg-p6-t3-integration.md`.

Status: **proven live, with three corrections to the documented contract and one
capability gap that no code here can close.**

## What was done

The Mac answered, so the live half of the brief ran for real: a supervised link,
a token, `initialize`, `tools/list`, a launch, a wait, a read, a resume, a stop,
a queued offline task, and the duplicate-question dedupe against a genuinely
blocked thread. The first pass proved the adapter's MCP argument names were
wrong, so the transport was rewritten against the real `tools/list` schema and
re-proven.

Owned files changed:

- `src/t3mcp.js` - real tool contract, project resolution, queue-by-default send,
  item-text read, interrupt stop, single-call status, markdown link unwrapping.
- `src/t3.js` - provider text parsing, `t3 mcp-token` OAuth bootstrap, MCP title
  lookup, capability text.
- `src/runner.js` - bounded provider-failure watch after spawn.
- `src/roostrd.js` - dedupe by thread id and mirror expiry without the row id.
- `test/t3-integration.test.js` (new), `test/t3mcp.test.js` (retargeted).
- `docs/orchestration/t3-mac-link-runbook.md` - corrected and extended.

## 1. Live proof

Environment: OVH `roostr` repo, Mac `puntopio@mandola`
(`Pio-MacBook-Air-M3`, `100.114.241.76`, MagicDNS
`mandola.tail5f1fde.ts.net`).

Preconditions found and fixed:

- The Mac's `t3` was 0.1.11, below the supported 0.1.12. `t3 update` installed
  0.1.12 but the launcher still pointed at the 0.1.11 app bundle, and `t3` was
  not on the non-interactive ssh PATH at all. A shim in `~/.cargo/bin` pointing
  at the 0.1.12 runtime fixed both.
- No T3 service was running (`t3 status`: `Service not installed`). `t3 up
  --yes --lan` installed and started it.
- Linked environments was off on both machines. `linkedEnvironmentsEnabled:
  true` in each `userdata/settings.json` plus `t3 service restart` is the
  headless equivalent of Settings > Labs.
- `t3 environment link --access supervised` (as the old runbook said) does not
  exist. The real values are `read-only`, `approval-required`,
  `auto-accept-edits`, `auto`, `full-access`. `approval-required` is the
  supervised mode.
- The link refuses plain `http://<ip>` addresses. The MagicDNS name works.
- The Mac had no checkout. It was cloned to `~/workspace/roostr` and registered
  with `t3 project add`; project-create over an `approval-required` MCP client
  is denied with `capability_denied`.

Link created: environment `4e9cfb8c-c3cd-4a91-b9dc-da0c48878eb9`,
`approval-required`, 30 day expiry. `t3 environment list` showed `reachable`.

**MCP transport, every step, through `src/t3mcp.js`:**

| step | result |
| --- | --- |
| `initialize` | 200, `protocolVersion 2025-06-18`, server `T3 Code 0.1.12` |
| `tools/list` | 200, 63 tools incl. `t3_thread_launch`, `t3_thread_wait`, `t3_thread_read`, `t3_thread_send`, `t3_thread_interrupt` |
| `health` | `{"ok":true,"tools":63,"modeOk":true}` |
| `launch` | `mcp:3176de7d-ea07-4836-b0fc-4cc1817a5ea3`, link `t3-thread://v2/4e9cfb8c-.../mcp:3176de7d-...` |
| `wait` | blocked on a permission prompt (`blocked:true`, `Waiting for 1 answer(s)`) |
| `read` | returned the thread items |
| `send` | queued behind the prompt |
| `status` | `working`, `pendingRequestCount` exposed |
| `stop` | `no_active_run` on a finished thread, `interrupt_requested` on a live one |

Adapter run through `roostr run --placement mac`, provider `antigravity`,
model `gemini-4-carbon`, after relinking at `auto`:

- row `p6-mac-docs2`, thread `mcp:037808c9-ce69-4152-b764-646051a2f73d`,
  `transport: "mcp"`, `cwd: /Users/puntopio/workspace/roostr`, no token in the
  command, row or log;
- thread completed (`status":"done"`, exit 0) with a real assistant answer;
- resume once with `--session mcp:037808c9-...`: reply `RESUMED`, `done`, exit 0.

Queue and dedupe, against the live blocked thread `mcp:55a3b261-...`:

- sweep 1 created one mirror `apr_1795631600123_567e8c` while the row had no
  `pendingApprovalId`;
- the id was deleted again and sweep 2 created nothing (`pending after sweep2 1`);
- after the thread unblocked, the sweep closed the mirror `answered` by `t3`,
  cleared the row to `working` and `hibernated: false`.

Offline queue, live: `ROOSTR_T3_REMOTE_HOST=offline-mac` gave
`queued p6-offline-task: mac offline`, exit 0, the task stayed `pending` and no
worktree was cut.

## 2. MCP contract corrections

The previous package shipped its argument names from the design doc. The real
`tools/list` schema differs on nearly every call, so an MCP launch would have
been rejected before this package:

| assumed | real |
| --- | --- |
| `project` (path) | `projectId`, plus `t3_project_list` / `t3_project_create` to resolve it |
| `task` | `message` |
| `provider`, `model`, `option: string[]` | `modelSelection: { instanceId, model, options: [{id, value}] }` |
| `t3_thread_stop` | `t3_thread_interrupt` with `stop: true` |
| `read` with `lines` | `read` with `limit` (max 100), items to join |
| `list` with no args | `projectId` or `allProjects: true` |
| poll for every status | `t3_thread_wait` for the quiet time, `read` for the status |

`send` also gets `mode`: the default `steer` is refused while a thread waits on
a permission (`Can't add this prompt ... answer it or send session/cancel`), so
Roostr now always queues.

## 3. Provider matrix

Live, through `roostr run` and the remote `t3 thread start`:

| provider | where | outcome |
| --- | --- | --- |
| `opencode` + `explabs/deepseek-v4.1-flash-uncensored-fast:free` | OVH, project `roostr-t3-smoke` | works, reply `OK`, exit 0, thread `mcp:83e59dd9-ffe6-4da6-a072-6bce263fd46e` |
| `antigravity` + `gemini-4-carbon` | Mac | works, thread `mcp:d2a9bc92-...` |
| `antigravity` | OVH project `t3test` (disabled there) | `Provider instance "antigravity" is disabled for project 373c4ccf-... . (enable it once in Settings > Providers)`, exit 2 |
| `claudeAgent` | Mac (disabled) | `Provider instance "claudeAgent" is disabled for project b7a47967-... .`, exit 2 |
| `claudeAgent` + `nope-1` | OVH | `Model nope-1 is not advertised by provider claudeAgent. (pick a model the provider advertises (roostr t3 capabilities))`, exit 2 |

Provider enablement is per project, not per install: `opencode` works in one OVH
project and is disabled in the other. `roostr t3 capabilities` now names
`opencode` through the explabs key as the supported path and repeats the
provider text shape.

The runner watches the fresh log for three seconds after spawn. A provider
refusal is printed verbatim with the hint and the run exits 2, instead of
leaving a row that looks healthy with the text buried in a log.

## 4. Token bootstrap

The runbook's `t3 mcp token create --scope orchestrator` does not exist in
0.1.12, and a plain `t3 auth session issue` bearer is refused by `/mcp` with
`invalid_mcp_credential`: it is not an MCP client session. The working path is
the OAuth authorization-code flow with PKCE, approved by a pairing credential.
`roostr t3 mcp-token` now does the whole dance and writes only the bearer:

```sh
node bin/roostr t3 mcp-token --url http://127.0.0.1:3773 --access approval-required --ttl 30d
```

Verified live (`wrote ~/.roostr/t3-mcp-token (auto, 30d)`, 0600, 349 bytes).
Scopes on the pairing credential matter: an overridden `--scope` set drops the
scopes MCP wants and the decision fails with `That pairing code cannot grant
this access`. The default set works.

## 5. Duplicate questions

`findPendingApprovalFor` now joins by thread id before the worker id, so a row
that lost `pendingApprovalId` still finds its mirror, and two rows on one thread
share a single approval. The unblock path closes the mirror found by thread even
when the row carries no id, and only patches the row when something actually
changed, so an idle row is not rewritten every sweep.

Gap that remains: under `approval-required` the block is usually a **permission
request**, and `t3_pending_request` lists questions, not approvals (`list`
returned `{"requestIds":[]}` on a thread showing `Waiting for 1 answer(s)`).
Roostr's text answer queues behind the prompt. The prompt is answered in the T3
app. The mirror still records the wait and the link, and expires on unblock.

## 6. Runbook

Rewritten against the live contract: access levels, Labs on both sides, a
MagicDNS link address, the remote PATH requirement, the checkout and
`t3 project add`, the token command and its scope trap, the pending-prompt
behaviour, revocation in three parts (`auth session revoke`, delete the token,
`environment unlink`), offline in both directions, and rollback.

## Tests

`test/t3-integration.test.js` (20 tests) covers the deliverable end to end
without a live T3: launch arguments and project resolution, project-create
refusal text, queue-by-default send, read joining, `allProjects`, interrupt stop,
a failed-but-blocked wait, health and missing token, thread-id dedupe with no
row id, two rows on one thread, expiry without a row id, no idle churn, the
provider patterns and exit 2, `watchStart`, the offline queue then dispatch
sequence, and the token flow (decision shape, 0600 write, no token on stdout,
validation, refusal text).

`test/t3mcp.test.js` was retargeted to the real contract.

## Verification

- `node --test test/t3-integration.test.js test/t3remote.test.js
  test/t3mcp.test.js test/t3.test.js`: 75 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`, every suite green, the
  manifest, zero-dependency audit, hygiene, no-em-dash and shell guard checks
  ok. The only note is the standing hygiene WARN on the runbook.
- The worktree has no installed packages, so the shared `dashboard/node_modules`
  and `web/node_modules` from the main checkout were symlinked in. They are
  ignored by the zero-dependency audit and untracked.
- `node bin/roostr tasks verify pkg-p6-t3-integration`: `pass (9 changed
  file(s), all owned)`, which ran the same full `verify.sh` under the owns gate.

## Deviations and outside changes

- `test/t3mcp.test.js` is not in the original `owns` list but had to change: its
  assertions pinned the stale argument names (`project`, `task`, `lines`,
  `t3_thread_stop`). `docs/orchestration/tasks.json` gains both that file and
  itself in this package's `owns`, so the gate passes.
- Outside the repo, on the Mac: `t3 update` to 0.1.12, a `t3` shim in
  `~/.cargo/bin`, `t3 up --yes --lan`, the Labs flag, `~/workspace/roostr`
  cloned and registered, and the link left in place (expires 2026-12-25).
- On OVH: the Labs flag in `~/.t3/userdata/settings.json` and one
  `t3 service restart`. The service is back up; the flag is harmless.
- `~/.roostr/t3-mcp-token` now exists, 0600, `auto` access. That changes the
  default selection for any mac run on this box: with `transport: "mcp"` and a
  readable token, MCP is chosen. The stored `config.json` still has no
  `t3Remote` block, so only env-configured shells select MCP.
- Live threads were left in T3 (`mcp:3176de7d-...` failed on the first adapter
  pass, `mcp:037808c9-...` done, plus the two probe threads).

## Limits

- `stop` on a thread started under a **previous** link pairing is denied:
  `This work was started ... through a linked environment, so it may change only
  threads that link started. A link paired with full access is not limited this
  way.` After a relink, older threads are read-only to Roostr. Not worked
  around here.
- `auto` access was needed for the thread to finish unattended. The
  `approval-required` evidence is the blocked/dedupe/expire run, not a completed
  task.
- `health` proves the endpoint and tool list, not provider enablement. Only a
  real launch does.
- The link and the token are live on this machine; nothing removes them
  automatically.

## Follow-ups (not in scope)

- Map `t3_pending_request` responses into the approval answer so a permission
  prompt can be decided from the board instead of the T3 app.
- Surface `transport`, `transportFallback` and the thread link in the web/board
  row detail.
- Token expiry warning before the 30 day TTL, and a rotation command that
  revokes the old session.
- A `roostr t3 link status` that reads the link access, expiry and reachability.

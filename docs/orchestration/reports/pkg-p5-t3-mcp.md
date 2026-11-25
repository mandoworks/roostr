# Report: pkg-p5-t3-mcp

Owner: dispatched worker (branch `crew/pkg-p5-t3-mcp`).
Task: `docs/orchestration/tasks/pkg-p5-t3-mcp.md`.

## What changed

A mac-marked t3 task can now run over the T3 orchestrator MCP instead of the
SSH shim, behind the same adapter contract. SSH stays the default, the
per-call fallback, and the only transport when no token exists. The runbook for
pairing a Mac, proving the link and revoking it ships with the code.

Owned files:

- `src/t3mcp.js` (new)
- `src/t3remote.js`
- `src/t3.js`
- `test/t3mcp.test.js` (new)
- `docs/orchestration/t3-mac-link-runbook.md` (new)
- `docs/orchestration/reports/pkg-p5-t3-mcp.md` (this file)

Required wiring outside `owns`:

- `src/runner.js`
- `src/config.js`
- `src/governor.js`

All three are called out under Deviations below. No other package in flight owns
any of them.

### `src/t3mcp.js`

Zero dependencies. `globalThis.fetch`, `node:crypto` for ids, and the rest of
Node's builtins. No shell.

- JSON-RPC 2.0 envelope: `{ jsonrpc: "2.0", id, method, params }` over HTTP
  POST to `<environment>/mcp`. Bearer header from
  `~/.roostr/t3-mcp-token` (or `ROOSTR_T3_MCP_TOKEN`, or `t3Remote.tokenFile`).
  The raw token is never in argv, the row, or a log.
- `initialize` (protocol version, `clientInfo.name: "roostr"`), optional
  `notifications/initialized`, `tools/list`, `tools/call`. A returned
  `mcp-session-id` is reused. SSE `data:` frames are accepted as a response.
- Tool wrappers: `launch`, `wait`, `read`, `send`, `stop`, `list`, plus
  `health`. Every argument object carries `environmentId` when configured and
  omits it otherwise.
- `wait` polls until a terminal status, a blocked thread or the deadline. The
  status vocabulary is the same one `threadStatus` already returns; a timeout
  comes back as `timedOut` instead of hanging.
- `threadInvocation()` builds a local `node -e` poller. The poller prints the
  changing thread tail, then exits 0 on done, 2 on an approval wait, 1 on
  failure, stop or timeout.
- `tokenState()` reports presence and whether the mode is tight. A loose mode
  still works and shows up in the selection reason; a missing or empty file
  selects SSH.

### `src/t3remote.js`

- `settings()` gains `transport` (`ssh` default), `mcpUrl`, `environmentId` and
  `tokenFile`. Env overrides: `ROOSTR_T3_TRANSPORT`, `ROOSTR_T3_MCP_URL`,
  `ROOSTR_T3_MCP_ENVIRONMENT_ID`, `ROOSTR_T3_MCP_TOKEN`. Config stays the base
  and the env always wins, as with the host and map.
- `transportFor()` is the single selection point: MCP needs the stored `mcp`
  transport, an http(s) `mcpUrl`, and a readable token. Otherwise it returns
  SSH with a reason.
- `mcpOptions()` resolves the connection fields without the secret.

### `src/t3.js`

`findThreadByTitle` and `threadStatus` take the same MCP path when the remote
settings select it. An error falls back to the existing SSH call once and
reports through `opts.onFallback`, so a row can record it. `opts.fetch` is
injectable for tests. The adapter contract, session id, thread link and status
vocabulary are unchanged.

### `src/runner.js`

- `spawnHeadless` launches over MCP only for a mac t3 placement. Success keeps
  the thread id and link and spawns the local poller as the worker pid. A
  failed call is a single fallback: one `mcp unavailable (...); using ssh` log
  line, SSH for the rest of the spawn, `transport: "ssh"` and
  `transportFallback` on the row.
- Rows record `transport`, the fallback reason, `mcpUrl`, `environmentId` and
  `tokenFile` when MCP was used. Local OVH rows keep the old shape.
- `refreshHeadless` rebuilds the remote settings from the row, reads an MCP row
  over MCP, and permanently flips a row to SSH if its MCP status fails.
- `roostr run --placement mac` health-checks MCP first when it is selected. A
  failure is printed and the run continues over SSH. An offline Mac is still
  reported verbatim and exits 2.

### `src/governor.js`

A reaped MCP row's pid is only the local poller, so the kill alone leaves the
server-side thread running. After a confirmed kill of a row with
`transport: "mcp"`, `t3_thread_stop` is called best effort and not awaited, so a
slow MCP call cannot hold the synchronous reap tick. The token comes from the
row's file path.

### `src/config.js`

`t3Remote` gains `transport`, `mcpUrl`, `environmentId` and `tokenFile`, all
defaulted. `transport` only accepts `ssh` or `mcp`; `mcpUrl` must be http(s);
a bad value warns and falls back. A missing field is `ssh`, so nothing leaves
the shim by accident.

## Design notes

- **Selection is a field, not a guess.** MCP needs all three of a mac
  placement, `transport: "mcp"`, and the token file. The runbook repeats that.
- **Fallback once, recorded twice.** The row and the worker log both carry the
  reason, and the row flips to SSH so refresh does not retry MCP every sweep.
- **No secret on the command line.** The poller gets only the thread id and
  connection fields; the token is read from the 0600 file by each call.
- **The worker process changes, the row contract does not.** A thread id, link
  and status are produced exactly as the SSH shim produced them.
- **The queue still wins.** An offline Mac queues before any transport is tried,
  because the SSH probe remains the link gate even when MCP is selected.

## Tests

`test/t3mcp.test.js` (17 tests) covers:

- the JSON-RPC envelope, method, POST, bearer header and id, with no token in
  the URL
- endpoint joining without a doubled `/mcp`
- initialize first, the client name and protocol version, then `tools/list`
- launch argument mapping including `environmentId`, and its absence when not
  configured
- the full status vocabulary, a blocked thread ending the wait, and a timeout
- token presence, empty file, `0600` and a loose `0644` mode
- selection precedence and the env overrides
- no token means SSH and never calls fetch
- a failed MCP launch falling back to SSH exactly once, recorded on the row and
  in the log
- an MCP status error falling back once with `onFallback`
- a successful MCP launch keeping the session and link, with no token in the
  command, the row JSON or the log
- the main-run health fallback, the poller invocation, and the poller exit
  codes 0, 1 and 2
- a reap stopping an MCP thread once and not touching an SSH row

## Verification

- `node --test test/t3mcp.test.js test/t3remote.test.js`: 36 passed, 0 failed.
- `node --test test/t3mcp.test.js test/t3remote.test.js test/t3.test.js
  test/runner.test.js test/tasks.test.js`: 66 passed, 0 failed.
- `node --test test/t3mcp.test.js test/t3remote.test.js test/governor.test.js
  test/roostrd.test.js`: 74 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: exited 0, `ALL CHECKS PASSED`, all suites
  green, manifest, zero-dependency audit, hygiene, the shell guard and the
  standalone smoke all ok.
- The worktree has no installed dashboard or web packages, so the shared
  `dashboard/node_modules` and `web/node_modules` from the main checkout were
  symlinked in before the run. They are ignored by the zero-dependency audit and
  are not tracked.

## Deviations

`src/runner.js`, `src/config.js` and `src/governor.js` are not in the brief's
`owns` list but are required by it: the runner is where a transport is chosen
and recorded, config normalization strips a key it does not know, and the
reaper must stop the server-side thread it just detached. The changes are
additive and keep the OVH path byte-for-byte.

## Limits

No live Mac was reachable, so the transport is proven with fake fetch, fake
`execFile` and a fake `spawn`, not a real `/mcp` endpoint. Three details come
from the design docs rather than a captured response and should be watched on
the first real link:

- the launch argument names (`project`, `task`, `option`) and the list payload
  shape (`threads`),
- the tool result shape (`structuredContent`, or JSON in a text block),
- the `t3 mcp token create` subcommand in the runbook.

A response lost after the launch tool ran could start a second thread on the
SSH fallback. The row still points at the SSH thread; the MCP one would be an
extra, not a lost worker.

The reap stop is fire-and-forget. If the MCP call fails there, the poller is
gone and only the ledger row shows the reap; the thread can still be open in
T3 until it is stopped by hand.

## Follow-ups (not in scope)

- Capture one real MCP launch, list and wait payload and tighten the parser to
  the actual shapes.
- Surface `transport` and `transportFallback` in the board and the web row
  detail; this package only writes them.
- Rotate the token from a Roostr command once the token subcommand is confirmed.
- A `roostr t3 mcp status` one-liner for the operator, next to the link state.

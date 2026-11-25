# Package Brief: `pkg-p5-t3-mcp`

## Objective
Add the MCP transport for a linked Mac environment behind the existing t3 adapter contract: OAuth-backed JSON-RPC over the T3 `/mcp` endpoint, launch/wait/read/send/stop, with SSH kept as fallback. Also write the pairing runbook.

## Owned Files (`owns`)
- `src/t3mcp.js`
- `src/t3remote.js`
- `src/t3.js`
- `test/t3mcp.test.js`
- `docs/orchestration/t3-mac-link-runbook.md`
- `docs/orchestration/reports/pkg-p5-t3-mcp.md`

## Transport
The MCP endpoint is `<environment>/mcp`, JSON-RPC 2.0 over HTTP POST. Token at `~/.roostr/t3-mcp-token` (`0600`, bearer). Client functions: `initialize` (protocol version, client name), `tools/list`, `tools/call`. Tool names from the docs: `t3_thread_launch`, `t3_thread_wait`, `t3_thread_read`, `t3_thread_send`, `t3_thread_stop`, `t3_thread_list`. Each call carries `environmentId` when configured.

## Selection
`config.t3Remote.transport`: `ssh` (default) or `mcp`. The runner uses MCP only for a mac placement when the token file exists; otherwise SSH; a failed MCP call falls back to SSH once and records the fallback on the row. Never flip transport silently without the field.

## Mapping
- launch → thread start with project, title `<worker-id>`, provider, model, option.
- wait → poll until terminal or timeout, mapping the same status vocabulary as `threadStatus`.
- resume → send.
- stop → stop on reap.
- read → log tail.
The adapter contract, session id and thread link stay identical, so nothing above the transport changes.

## Runbook
`docs/orchestration/t3-mac-link-runbook.md`: enable Labs on both, Mac mints a `t3 pair` code, OVH runs `t3 environment link <mac> --pairing-code <code> --access supervised`, verify `t3 environment list`, connect the Mac app to OVH for the window, then a mac-marked docs task end to end. Include revoke and both offline cases.

## Tests
JSON-RPC envelope, initialize and tools list, tool arg mapping with environmentId, terminal status mapping, timeout, MCP failure falls back to SSH once, no token means SSH, token file mode, and no secret in logs.

## Verification
- `node --test test/t3mcp.test.js test/t3remote.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero new dependencies, global `fetch`.
- A live Mac is optional for this package; say clearly in the report what was only stubbed.

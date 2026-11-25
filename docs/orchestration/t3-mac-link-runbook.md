# Runbook: link a Mac environment behind the MCP transport

Purpose: attach one Mac to the OVH T3 environment as a supervised linked
environment, prove a mac-marked docs task end to end over MCP, and keep the SSH
shim as the fallback. Read `docs/orchestration/t3-topology-design.md` first.

The MCP transport is opt-in. A machine keeps using SSH until
`config.t3Remote.transport` says `mcp`, so nothing flips by itself.

## Terms and names

- **OVH**: the box that runs the T3 environment, Roostr and the queue.
- **Mac**: the linked laptop.
- **pairing code**: the short-lived code the Mac mints for one link.
- **environment id**: the T3 handle for the linked Mac, carried on every MCP
  tool call.
- **token**: the 0600 bearer file at `~/.roostr/t3-mcp-token` on OVH.

## 1. Preconditions

Both machines must satisfy all of these before pairing:

1. Tailscale is up on both, and OVH can resolve the Mac by its tailnet name.
2. `ssh <mac> -- true` from OVH succeeds without a passphrase prompt. SSH stays
   the fallback, so it is not optional.
3. T3 is at least the supported version on both (`t3 --version`). Run
   `t3 update` on either side if not.
4. Labs is enabled on both machines, and the linked-environments beta is
   accepted. Labs lives in T3 Settings on each machine.
5. On OVH, `jq` and `curl` exist. Neither is a Roostr dependency, they are only
   for the checks below.

Do the first link while someone is at both machines. A wrong access level is
the largest first risk.

## 2. Mint the code on the Mac

On the Mac, in a terminal:

```sh
t3 pair
```

Record two values from the output:

- the pairing code, which is short lived,
- the Mac address T3 prints, which is the value the link is created against.

The code is a secret. Do not paste it into a ticket or a log.

## 3. Link from OVH, supervised

On OVH:

```sh
t3 environment link <mac-address> --pairing-code <code> --access supervised
```

`supervised` is the default for a first link. Raise to full only for a named
task kind after watching a supervised run behave. The link is capped by both the
access level and the agent's own mode, so a full agent under a supervised link
still stops for approvals.

## 4. Verify the link

```sh
t3 environment list
```

The Mac must appear with the supervised access level and the environment id.
Then confirm the environment answers MCP before trusting it:

```sh
curl -fsS -X POST "https://<mac>/mcp" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"roostr"}}}'
```

A JSON-RPC result with a `protocolVersion` is good. A 401 means the token from
step 5 is missing or wrong; a connection error means the Mac or its T3
environment is down, see Offline cases.

## 5. Mint and install the MCP token on OVH

The MCP client authenticates with a bearer token over the OAuth flow T3 exposes
for outside agents. Mint a scoped token on OVH (the subcommand follows the T3
build; use the token command its help prints if it differs):

```sh
mkdir -p ~/.roostr
t3 mcp token create --scope orchestrator --environment <environment-id> \
  > ~/.roostr/t3-mcp-token
chmod 600 ~/.roostr/t3-mcp-token
```

Check the file is non-empty and `0600`:

```sh
stat -c '%a %s %n' ~/.roostr/t3-mcp-token
```

`600` and a non-zero size is what Roostr expects. A looser mode still works but
is reported in the selection reason, so fix it.

The token is read on every call and never written to argv, the registry row, or
the log. Nothing needs restarting after a rotation.

## 6. Configure the transport

Edit `~/.roostr/config.json`:

```json
{
  "t3Remote": {
    "sshHost": "mac",
    "cwdMap": { "/home/ubuntu/workspace": "/Users/<you>/workspace" },
    "transport": "mcp",
    "mcpUrl": "https://<mac>",
    "environmentId": "<environment-id>"
  }
}
```

One-shot overrides for a shell:

```sh
export ROOSTR_T3_TRANSPORT=mcp
export ROOSTR_T3_MCP_URL="https://<mac>"
export ROOSTR_T3_MCP_ENVIRONMENT_ID="<environment-id>"
```

`sshHost` and `cwdMap` stay set even on MCP: they are the fallback path and the
project mapping.

Selection is exact. MCP is used only when all three hold:

1. the placement is `mac`,
2. `transport` is `mcp`,
3. the token file is readable.

Anything else uses SSH. A failed MCP call falls back to SSH once, writes
`transport: "ssh"` and `transportFallback` on the row, and adds one
`mcp unavailable (...); using ssh` line to the worker log. The next refresh
reads the row's transport, so it does not keep retrying MCP.

## 7. Connect the Mac app to OVH for the window

For the duration of this proof the Mac desktop app pairs to the OVH environment,
so the same thread is visible on both sides. On the Mac, pair the app to OVH and
open the environment. Keep the window open until step 9 finishes.

This is the reverse edge and it is temporary. It lets you watch the linked work
land in the UI and answer any prompt directly, without a second terminal.

## 8. Prove a mac-marked docs task end to end

Still on OVH, from the repo:

```sh
node bin/roostr tasks dispatch --file docs/orchestration/tasks.json --dry-run
node bin/roostr tasks dispatch --file docs/orchestration/tasks.json
node bin/roostr run logs <task-id> --lines 60
node bin/roostr run refresh
```

A healthy proof has all of these:

- the dry run shows the task with `placement: mac`,
- the dispatch prints `dispatched <id> -> ...` with a pid and a thread link,
- `roostr run logs` shows the thread output and no token,
- the row records `transport: "mcp"`, the environment id and the mapped Mac
  path,
- the thread is visible in the T3 app, marked as coming from OVH,
- `refresh` moves the row to `done` with usage when T3 reports it.

Confirm the row explicitly:

```sh
node -e "const r=require(process.env.HOME+'/.roostr/registry.json');console.log(r.workers.find(w=>w.id==='<task-id>'))"
```

Check the fallback path once, while the link is still supervised:

```sh
mv ~/.roostr/t3-mcp-token ~/.roostr/t3-mcp-token.off
node bin/roostr run --kind t3 --task 'fallback check' --t3-provider <provider> \
  --placement mac --mac-reason 'fallback check'
```

That run must come out over SSH, with no MCP attempt, and a second run with the
token restored must not fall back.

## 9. Revoke the app window

When the proof is done, unpair the Mac desktop app from OVH on the Mac. The
linked environment stays in place for Roostr.

## 10. Revoke the link

On OVH, when the Mac should no longer accept work:

```sh
t3 environment unlink <environment-id>
rm -f ~/.roostr/t3-mcp-token
```

Then set `t3Remote.transport` back to `ssh` or leave it on `mcp` with no token,
which selects SSH with the reason `token file missing`.

Revoke the app pairing separately if it is still open. Unlinking the environment
does not close an app pairing by itself.

## Offline cases

Both cases queue. Nothing is rerouted to OVH.

### The Mac is asleep or off the tailnet

- `roostr tasks dispatch` probes SSH before cutting a worktree, keeps the row
  `pending` with reason `mac offline`, and returns success with a `queued`
  count.
- `roostr run --placement mac` exits 2 with `mac offline: <connect error>`.
- A later dispatch retries the row. Do not mark it failed and do not move it to
  OVH by hand.

Wake the Mac, confirm `ssh <mac> -- true`, then dispatch again.

### The Mac is awake but its T3 environment is closed

- The SSH probe succeeds, so the task is not queued.
- The MCP health check fails. The run reports
  `mcp unavailable (...); using ssh` and continues over SSH.
- If the remote `t3` is not reachable either, the remote preflight fails with
  the Mac-side stderr line and the dispatch records that as a failed row.
- Opening T3 on the Mac and re-running is enough. No config change is needed.

### The token is gone but the link is fine

Selection falls back to SSH with `token file missing`. Mint a new token (step 5)
and the next run uses MCP again. This is the expected state after a revoke.

## Rollback

1. Set `t3Remote.transport` to `ssh`.
2. Delete `~/.roostr/t3-mcp-token`.
3. `t3 environment unlink <environment-id>`.

Rows already written keep their `transport` value, which is what lets refresh
read them correctly after the change.

## Checks worth repeating

- `t3 environment list` still shows supervised, not full.
- `stat -c '%a' ~/.roostr/t3-mcp-token` is `600`.
- search a worker log for the token value and find nothing. The bearer only ever
  lives in the header.

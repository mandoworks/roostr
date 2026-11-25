# Runbook: link a Mac environment behind the MCP transport

Purpose: attach one Mac to the OVH T3 environment as a supervised linked
environment, prove a mac-marked docs task end to end over MCP, and keep the SSH
shim as the fallback. Read `docs/orchestration/t3-topology-design.md` first.

The MCP transport is opt-in. A machine keeps using SSH until
`config.t3Remote.transport` says `mcp`, so nothing flips by itself.

Confirmed against T3 0.1.12 on both ends. Where a command here differs from the
first draft, the difference is noted: `--access` is **not** `supervised`, there
is no `t3 mcp` subcommand, and the MCP endpoint refuses a plain session token.

## Terms and names

- **OVH**: the box that runs the T3 environment, Roostr and the queue.
- **Mac**: the linked laptop.
- **pairing code**: the short-lived 12-character code the Mac mints for one
  client approval.
- **environment id**: the T3 handle for the linked Mac, carried on every MCP
  tool call.
- **token**: the 0600 bearer file at `~/.roostr/t3-mcp-token` on OVH. It is an
  **OAuth client session** (`sub: mcp-client`), not the `auth session issue`
  token, which `/mcp` rejects with `invalid_mcp_credential`.
- **access level**: what OVH agents may do on the Mac. The real values are
  `read-only`, `approval-required`, `auto-accept-edits`, `auto`, `full-access`.
  `approval-required` is the supervised mode.

## 1. Preconditions

Both machines must satisfy all of these before pairing:

1. Tailscale is up on both, and OVH resolves the Mac by its MagicDNS name
   (`tailscale status` shows it).
2. `ssh <mac> -- true` from OVH succeeds without a passphrase prompt. SSH stays
   the fallback, so it is not optional.
3. `t3` is reachable on the Mac over **non-interactive** ssh: `ssh <mac> --
   t3 --version` must print a version. A launcher only on an interactive PATH
   is not enough; put a shim in a directory the login shell already exposes.
4. T3 is at least the supported version on both (0.1.12). Run `t3 update` on
   either side if not, and restart that side's service so the launcher and the
   manifest move with it.
5. Labs is enabled on both machines. Without a desktop app, write the flag and
   restart the service on that machine:

   ```sh
   node -e 'const fs=require("fs");const f=process.env.HOME+"/.t3/userdata/settings.json";const d=JSON.parse(fs.readFileSync(f,"utf8"));d.linkedEnvironmentsEnabled=true;fs.writeFileSync(f,JSON.stringify(d,null,2))'
   t3 service restart
   ```

   `t3 environment link` says `Linked environments is off on this machine` (or
   `... on that machine`) until this is done on both.
6. On OVH, `jq` and `curl` exist. Neither is a Roostr dependency, they are only
   for the checks below.

Do the first link while someone is at both machines. A wrong access level is
the largest first risk.

## 2. Prepare the Mac checkout

`cwdMap` must point at a real checkout on the Mac, and a link wants an
https or Tailscale address, not a plain IP:

```sh
# on the Mac
git clone https://github.com/mandoworks/roostr.git ~/workspace/roostr
cd ~/workspace/roostr && t3 project add ~/workspace/roostr
```

The clone is what a mapped worktree path must land inside. Registering the
project up front avoids the first run needing project-create, which an
`approval-required` MCP client is not allowed to do.

## 3. Mint the code on the Mac

On the Mac, in a terminal:

```sh
t3 pair
```

Record the pairing token. The URL it prints is the LAN address; OVH uses the
MagicDNS name instead. The code is short lived and is a secret.

## 4. Link from OVH, supervised

On OVH:

```sh
t3 environment link http://<mac-host>:3773 \
  --pairing-code <code> --access approval-required
```

`<mac-host>` is the full MagicDNS name of the Mac, not the IP: a link refuses
a plain `http://<ip>` address. `approval-required` is the default for a first
link. Raise to `auto` or
`full-access` only after watching a supervised run behave. The link is capped by
both the access level and the agent's own mode, so a broad agent under an
`approval-required` link still stops.

`supervised` is not a valid value; `--access supervised` fails.

## 5. Verify the link

```sh
t3 environment list
```

The Mac must appear `reachable` with `access approval-required` and an expiry.
Then confirm the endpoint answers before trusting it:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST "http://<mac-host>:3773/mcp" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"roostr"}}}'
```

**401 with `invalid_mcp_credential` is the good answer**: the transport is up and
it wants an MCP client session. A connection error means the Mac or its T3
service is down, see Offline cases. Once step 6 is done, repeat the call with
`-H "authorization: Bearer $(cat ~/.roostr/t3-mcp-token)"` and expect a
`protocolVersion` result.

## 6. Mint and install the MCP token on OVH

The supported path is one command. It mints a pairing credential, registers an
OAuth client, has that credential approve the requested access, exchanges the
code for a bearer and writes only the bearer to the 0600 file:

```sh
node bin/roostr t3 mcp-token --url http://127.0.0.1:3773 \
  --access approval-required --ttl 30d
```

`--access` here must match or be narrower than the link's access, and the
default pairing scopes are the ones MCP accepts. Using `--scope` overrides on
`t3 auth pairing create` can drop scopes and the decision then fails with
`That pairing code cannot grant this access`.

Check the file is non-empty and `0600`:

```sh
stat -c '%a %s %n' ~/.roostr/t3-mcp-token
```

`600` and a non-zero size is what Roostr expects. A looser mode still works but
is reported in the selection reason, so fix it.

The token is read on every call and never written to argv, the registry row, or
the log. Nothing needs restarting after a rotation.

## 7. Configure the transport

Edit `~/.roostr/config.json`:

```json
{
  "t3Remote": {
    "sshHost": "<user>@<mac>",
    "cwdMap": { "~/workspace": "<mac-home>/workspace" },
    "transport": "mcp",
    "mcpUrl": "http://<mac-host>:3773",
    "environmentId": "<environment-id>"
  }
}
```

One-shot overrides for a shell:

```sh
export ROOSTR_T3_TRANSPORT=mcp
export ROOSTR_T3_MCP_URL="http://<mac-host>:3773"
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

## 8. Prove a mac-marked docs task end to end

From the repo on OVH:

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
- the row records `transport: "mcp"`, the environment id and the mapped Mac path,
- the thread is visible in the T3 app, marked as coming from OVH,
- `refresh` moves the row to `done` with usage when T3 reports it.

Confirm the row explicitly:

```sh
node -e "const r=require(process.env.HOME+'/.roostr/registry.json');console.log(r.workers.find(w=>w.id==='<task-id>'))"
```

### The pending prompt

Under `approval-required`, a capable agent asks before it acts and the thread
sits at `Waiting for 1 answer(s)`. Those are permission prompts, so Roostr's
mirror approval records the wait and the url, but a text answer alone is queued
behind the prompt: `t3_pending_request` lists questions only, not approvals.
The prompt is answered in the T3 app (or by widening the link). The mirror
expires by itself as soon as the thread unblocks, whichever way it was answered.

Check the fallback path once, while the link is still supervised:

```sh
mv ~/.roostr/t3-mcp-token ~/.roostr/t3-mcp-token.off
node bin/roostr run --kind t3 --task 'fallback check' --t3-provider <provider> \
  --placement mac --mac-reason 'fallback check'
```

That run must come out over SSH, with no MCP attempt, and a second run with the
token restored must not fall back.

## 9. Revoke

Revoking has three parts. Do them in this order.

1. Close the agent window: revoke the MCP client session so the bearer stops
   working even if the file survives.

   ```sh
   t3 auth session list          # find the roostr label
   t3 auth session revoke <id>
   ```

2. Drop the token, which alone flips selection back to SSH (`token file
   missing`) and is the expected state after a revoke:

   ```sh
   rm -f ~/.roostr/t3-mcp-token
   ```

3. Unlink the environment and set `t3Remote.transport` back to `ssh`:

   ```sh
   t3 environment unlink <environment-id>
   ```

Revoke the Mac desktop app pairing separately if it is still open. Unlinking the
environment does not close an app pairing by itself. Rows already written keep
their `transport` value, which is what lets refresh read them correctly after
the change.

## Offline cases

Both cases queue. Nothing is rerouted to OVH.

### The Mac is asleep or off the Tailscale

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
- Opening T3 on the Mac (`t3 up --yes --lan`) and re-running is enough. No
  config change is needed.

### The token is gone but the link is fine

Selection falls back to SSH with `token file missing`. Mint a new token (step 6)
and the next run uses MCP again.

### OVH cannot reach the Mac at all

Observed outward from OVH: the row stays `pending` with `mac offline`, and
`t3 environment list` shows the link as not reachable. Nothing on the Mac is
touched, and the queue drains on the next dispatch once the link answers.

## Rollback

1. Set `t3Remote.transport` to `ssh`.
2. Delete `~/.roostr/t3-mcp-token`.
3. `t3 environment unlink <environment-id>`.

Rows already written keep their `transport` value, which is what lets refresh
read them correctly after the change.

## Checks worth repeating

- `t3 environment list` still shows the expected access level, not a wider one.
- `stat -c '%a' ~/.roostr/t3-mcp-token` is `600`.
- search a worker log for the token value and find nothing. The bearer only ever
  lives in the header.
- `node bin/roostr t3 capabilities` still prints the `Settings > Providers`
  prerequisite and the provider text.
- The Mac's `t3 --version` over plain `ssh` still answers.

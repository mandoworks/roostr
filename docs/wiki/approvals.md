# Approvals

As of 2026-12-05 (`f137853`), authority and worker marker updated 2026-12-07 (task
`ru-authority`), plan approval and push added 2026-12-08 (task `ru-plan-approval`).
Read before changing `src/approvals.js`, `src/approve-policy.js`,
`src/approval-suggestions.js`, `src/notify.js`, or anything that lets a worker act
without a human.

## The object

An approval is durable state, not a chat message. It lives in `~/.roostr/approvals.json`
(active plus recent), and every decision or timeout is appended to
`~/.roostr/decisions.jsonl` as the audit trail (`src/approvals.js`).

Status values are `pending`, `approved`, `denied`, `denied-timeout` and `answered`.
Risk classes are `routine` and `big-decision`. The two risk classes have different
authority rules; do not collapse them.

## Lifecycle

1. **request**: the worker files the approval and the registry row moves to
   `waiting-approval`.
2. **wait**: a 60 second long poll. If nothing decides, the worker hibernates
   (`state: waiting-approval`, `hibernated: true`, `rssKb: 0`) and exits 0, so the
   process releases RAM.
3. **decide**: the decision is written, and a hibernated worker resumes from its stored
   session id with the signed decision in the prompt. A decision that arrives while the
   row is `failed` but still carries the approval id revives it.

The daemon expires stale approvals on its tick. This is why the approval file is not safe
to hand-edit while `roostrd` runs; use the CLI.

Updated 2026-12-05 (`5ee5814`, task `wu-flaky-approval`): the wait deadline is now
`process.hrtime.bigint()` based, so a wall-clock step (NTP, a container clock jump) cannot
end the wait early and return `pending` while a decision is in flight. A non-finite
`timeoutMs` falls back to the default instead of silently disabling the deadline.
`waitForApprovalFile` also accepts an observability-only `onPoll(current)` callback, which
a caller uses as a readiness handshake instead of sleeping.

## Authority

- `routine`: a human passkey on any host, or the resident-operator token on the primary
  host only. A routine approval on a remote Mac still needs a human passkey session.
- `big-decision`: a human passkey session only. A token is rejected with 403.

Updated 2026-12-07 (task `ru-authority`): "human passkey session" now means exactly
`actorAuth: 'passkey-session'`, which only the dashboard sets after its WebAuthn check
(`dashboard/src/app.js`). A CLI claim (`--auth passkey --actor <name>`, recorded as
`cli-passkey`), the local TUI (also `cli-passkey`) and an in-process call that names no
`actorAuth` (recorded as `passkey-unverified`) are refused with 403 wherever a session is
required: every `big-decision`, every routine approval off the primary host, and any risk
class the engine does not know. They still decide a routine approval on the primary host.
This replaced "any `authType: 'passkey'` passes", under which any CLI caller could approve
a big decision by typing `--auth passkey --actor <name>`. The check lives in
`assertAuthority` (`src/approvals.js`); no CLI flag reaches `actorAuth`.

## Worker marker

As of 2026-12-07 (task `ru-authority`), `runner.spawnHeadless` gives every child it starts
`ROOSTR_WORKER=1` and `ROOSTR_RUN_ID` (the ledger run id, or the worker id when the caller
has none). Every headless path goes through it: `roostr run`, `tasks dispatch`, the daemon
executor, an approval resume (which keeps the row's `runId`) and a mac run's local ssh or
MCP poller process. The daemon's legacy Herdr pane path (`options.herdr`) does not, and is
not marked. A marked process gets exit 4 and a "refused inside a worker" line from:

- `roostr approval decide`, `roostr approval policy add` and `policy enable`
- `roostr tasks approve`, `tasks accept`, `tasks reject`, `tasks dispatch --force`
- `roostr outcome` (and `roostr ledger outcome`)
- `roostr skills verify|trust`, `skills sync --trust|--from-repo`, `workflows verify|trust`
- `roostr registry token`

As of 2026-12-08 `tasks accept` also needs the latest `tasks verify` of the task's current
run to have passed. Later on 2026-12-08 (gf-gate) that verify row must also carry the same
task id and a `verifiedSha` equal to the current tip of `crew/<id>`; this replaced "latest
verify of the run", which a transplanted run id or a post-verify commit could satisfy.
`tasks verify` itself is now refused inside a worker too, since its pass is what accept
stacks on.

`tasks dispatch --force` outside a worker also needs an interactive terminal and a typed
`y` before it launches an unapproved wave (a dry run asks nothing).

`approval request`, `approval wait`, `approval list` and `policy list|remove|disable` stay
allowed: a worker may ask, wait and narrow, never decide.

**What this does not stop.** It is a guardrail against a worker deciding for itself by
accident, not a sandbox. A worker runs as the same OS user as the operator, so it can unset
`ROOSTR_WORKER`, call the engine functions directly, or edit `approvals.json`, `tasks.json`
or the ledger by hand. A T3 thread's agent is started by the T3 server, not by Roostr, so
it does not inherit the marker (local or on the Mac); only the Roostr-side poller is
marked. The real boundary for a big decision is the dashboard's WebAuthn session.

The wider control-center split comes from grill `grl_04b526058cdb`: orchestrators approve
their own workers, and the human approves orchestrators. That split is recorded in
[decisions.md](decisions.md) and the design lives in the muse-chat repo, not here.

## Plan approval from the dashboard

Added 2026-12-08 (task `ru-plan-approval`). Before this, approving a plan needed a
terminal (`roostr tasks approve` answering `y`); that prompt is unchanged.

1. **Request.** `roostr tasks approve` with no interactive terminal, or with
   `--request`, files one `big-decision` approval with `context.kind: "plan"`, the
   absolute `tasksFile`, the `planHash` and a `tasks` summary (id, title, tool, model,
   effort, owns, absolute brief path, depends_on), prints the id and
   `roostr approval wait <id>`, and exits 0 having approved nothing.
   `createPlanApproval` dedupes under the approvals lock: the same file and hash return
   the pending request. A plan request is always `big-decision` and never expires in
   under 24 hours, whatever the caller asks. Refused inside a worker.
2. **Notify.** Creating any `big-decision` approval starts one push through
   `src/notify.js` when config `notify` is set (see [reference](../reference.md)). The
   CLI awaits its own send (5 s at most) so exiting does not cut it off. A failed send
   never changes the approval.
3. **Decide.** The Approvals view renders a plan request as a card: plan, file, short
   hash, and a task table with each task's tool, model, effort, dependencies, brief and
   the files it may change, stacking into one block per task below 640 px. It is built
   from DOM text nodes only. The bridge adds `planCheck` to a pending plan request, so
   the card warns when the file no longer matches.
4. **Apply.** `decideApproval` calls `applyPlanDecision` inside the decision lock,
   before saving. It writes the `approval` block (`covers: "briefs"`, `via:
   "dashboard"`, `approvalId`) only when the item is an approved `big-decision` with
   `authType: 'passkey'` and `actorAuth: 'passkey-session'`, and only when
   `tasks.checkPlanRequest` finds the file's current hash equal to the requested one
   and the summary rebuilt from the file equal to the one in the request. Otherwise it
   leaves the file alone. As of 2026-12-08 (gf-writer) the check is repeated and the block
   written under the task file lock (`state.updateTaskFile`). Either way the outcome is stored as `planApply` (`applied`,
   `reason`) on the approval and in the decision log. A denial, a timeout, a token, a
   CLI or TUI passkey claim never writes: they are refused before the decision (403)
   or are not approvals. A plan request has no worker, so nothing resumes.
5. **Wait.** `roostr approval wait <id>` on a plan request polls instead of
   hibernating: exit 0 when approved and written, 2 when denied, expired or not
   written, 3 while still pending.

The plan hash covers each brief's text (sha256, `null` for a missing file), so editing
or deleting a brief after approval blocks dispatch. An approval block written before
this change has no `covers` marker, is still honoured on the plan fields alone, and
dispatch warns until it is approved again; the strict check would have stopped every
in-flight plan. A terminal approval of a plan whose brief is missing only warns; a
dashboard request refuses it.

The dashboard needs a restart to load the apply step and the plan card: `src/` is
loaded once at start, and the control page is cached by the browser until reloaded.

## Routine policy

`src/approve-policy.js` clears only routine commands inside a git worktree, and only when
a matching rule exists. The hard denylist keeps `git push`, `git reset --hard`, recursive
delete, shell invocations and service restarts manual unless a rule explicitly opts in.
The policy decides the argv that actually runs; a request without proof of argv is
matched as text and recorded as text.

`src/approval-suggestions.js` reads the decision log and suggests a rule after three
approvals with no recent denial. A suggestion is never applied automatically; the operator
accepts it through `roostr approval policy add`.

## T3 questions

A T3 native "waiting for an answer" is mirrored into exactly one Roostr approval per
blocked thread. The decision text is sent back with `thread send`, and the mirror closes as
`answered` if the thread unblocks in T3 first. See [t3.md](t3.md).

## Commands

```sh
roostr approval request --agent <id> --action "<text>" --risk routine
roostr approval wait <id> --json
roostr approval decide <id> --decision approved --auth passkey --actor <you>   # routine, primary host only
roostr approval policy list
roostr approval policy add "npm test"
roostr tasks approve --request                 # file a plan for the dashboard
```

## Design records

- [P2 orchestration plan](../orchestration-plan.md): hybrid wait, hibernation, web
  approvals and escalation.
- [P2 rollout design](../orchestration/p2-rollout-design.md): finish and deploy rules for
  the approval engine.
- [T3 topology design](../orchestration/t3-topology-design.md): why Roostr stays the queue
  of record for approvals even when T3 owns the thread.

## Updating this page

Change the code and this page together. If an authority rule changes, add the new rule with
its date and one line saying what it replaced.

A plan request can be filed by anything holding a token, so the apply step trusts nothing in
it: the file must be named like a task list and validate as one, its briefs must resolve inside
its repo, and the plan name and every row on the card must match the file, including the check
command that `tasks verify` runs in a shell. As of 2026-12-08 `tasks verify` runs that
command only while the approval is current (same check as dispatch), and with the
allow-listed worker environment plus `ROOSTR_WORKER=1`.

The terminal prompt can sit open for hours, so after the `y` it reads the file again: a plan or
brief edited meanwhile is not approved, and the file is never overwritten with the older copy.


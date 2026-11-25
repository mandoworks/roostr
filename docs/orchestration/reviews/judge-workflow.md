# Judge: orchestration workflow — approvals, policy, hibernation, dispatch, T3 link, skill library, board

Read-only pass at `HEAD` (`097fb8d` ancestry) plus the working tree. No code
changed, nothing restarted. Baseline: `node --test` on `approvals`,
`approval-policy`, `approval-suggestions`, `daemon`, `tasks`, `t3`,
`t3-questions` is green. The defects below are therefore not regressions; they
are invariants the suite never asserts.

Scope: the crew runbook (`docs/orchestration.md`), plan approval and dispatch,
the approval object and its hibernation/wake path, auto-approval policy,
`roostrd` reconciliation, the T3 question mirror, the managed skill library and
its web/TUI authority, and the TUI approval surface.

Verdict: **the runbook's safety claim ("no worker starts before approval") is
true of no dispatch path, and the TUI cannot see or clear an approval on a
default install.**

## Score

| Dimension | Weight | Score | Anchor reason |
|---|---|---|---|
| Data correctness | 25% | 1 | Hibernated rows claim 0 RSS while the process lives; task status never leaves `working`; duplicate T3 approvals. P0 with only a Web workaround. |
| Security and privacy | 20% | 1 | Denylist bypass and self-declared approval commands; `/skills/trust` skips the passkey step-up. Three P1. |
| Reliability and ops | 20% | 1 | Hibernation never stops the agent, resume forks a second one, failed resumes are swallowed, expired approvals orphan workers. P0. |
| UX and accessibility | 15% | 1 | `[A approvals]` is always empty by default; no approve or dispatch key in the orchestration hub; hibernation is invisible. P0. |
| Verification quality | 10% | 1 | Tests inject `spawnHeadless` and never check the old process; the TUI test sets an env var production does not; `executePlan` is unit-tested but unwired. |
| Clarity and docs | 10% | 1 | Docs assert the agent exits and frees 100% of RAM, that the daemon never spawns unapproved work, and that `runner.resumeAfterApproval` exists. None hold. |

Aggregate: **1.00** (failed; threshold 2.5).

## Findings, worst first

### P0

**ORC-01. Plan approval gates nothing; the only gated executor has no caller.**
`src/tasks.js:374-375` selects ready work with `status === 'pending'` and
`depends_on` satisfied only. `load`/`validate` (`src/tasks.js:44-155`) never read
an `approved` field, and `docs/orchestration/tasks.json` has none. The one code
path that does gate is `src/daemon.js:440-457` (`plan.approved !== true`), but no
runtime module requires `src/daemon.js` for execution; `src/board/views.js:23`
imports it only to render the daemon tab. The approval signal that does exist
lives in the plan *markdown* (`src/grill.js:118-150`), while dispatch reads a
different file and format; `isPlanApproved` has no caller. So
`roostr tasks dispatch` starts every ready worker unapproved, and the runbook
(`docs/orchestration.md:12`, `:112`; `docs/roostr-standalone.md:38-40`) claims the
opposite. The TUI also has no key to approve a plan (`src/board/views.js:2242-2305`
handles tools, effort, model, copy — no approve, no dispatch).

Consequence: the plan/allocation review is advisory. A typo in a brief or a
wrong model reaches live workers before a human sees it.

Fix: make `tasks dispatch` require `plan.approved === true` (or an `approval`
block in `tasks.json` with `by`, `at`, `planHash`), refuse and print the reason
otherwise; read the approval from `docs/orchestration-plan.md` via
`grill.parsePlan`, bind it to a hash of `tasks.json`, and add `A approve` /
`d dispatch` keys to the orchestration tab. Wire `executePlan` or delete it.

Check: on a `tasks.json` with no approval, `roostr tasks dispatch --dry-run`
prints a `blocked` row and exits non-zero; after setting `Approved: true`, it
prints `would dispatch` for each ready task. A unit test injects
`spawnHeadless` and asserts zero calls before approval, one after.

**ORC-02. Hibernation marks the row asleep but never stops the agent, so a
decision forks a second process and the board lies about RAM.**
`src/approvals.js:824-833` sets `hibernated: true` and `rssKb: 0` on the registry
row, prints `HIBERNATED_FOR_APPROVAL`, and returns 0. It never signals the agent.
`roostr run` starts the agent detached (`src/runner.js:285-314`); the agent calls
`roostr approval wait` as a tool, and when that command exits the agent loop
continues, so its process is still resident. On decide, `maybeResumeAfterDecision`
(`src/approvals.js:418`) sees `hibernated === true` and
`resumeHibernatedWorker` spawns a fresh process on the same session
(`src/approvals.js:553-579`), overwriting `pid` (`:608`) without checking or
killing the old one. `roostrd` then skips hibernated rows in dead-pid reconcile
(`src/roostrd.js:176`), so nothing notices a process that really did die or one
that is still running. This contradicts `src/approvals.js:11-15`,
`docs/roostr-standalone.md:39` ("The heavy coding agent process exits
completely, freeing 100% of its RAM") and `docs/spawn-policy.md:14`. The worker
template (`templates/agents/worker.md:38-44`) never tells the agent to exit after
the wait, and the SKILL (`skills/roostr/SKILL.md:74`) only says to request and
wait.

Consequence: zero-RAM hibernation is unproven and usually false; the resumed run
can be a second client on one session, and the RAM the architecture exists to
save is still held.

Fix: in the hibernate path, record the pid and have `roostrd` (or the wait
command) verify the session handle and SIGTERM that pid, then wait for the exit
before writing `hibernated: true` and `rssKb: 0`. On decide, if the recorded pid
is still alive, either answer through it or terminate it first. Add the exit
instruction to the worker template and the SKILL.

Check: start a fake long-lived agent that runs `approval wait`, hibernate, and
assert `kill -0 <oldpid>` fails; then decide and assert exactly one live process
carries the worker id and the session.

**ORC-03. The TUI approvals queue reads and decides a different file than the
engine, so it is empty on a default install and decisions fail.**
`src/board/views.js:2354-2356` resolves the file as
`ROOSTR_APPROVALS_FILE || <state.stateDir()>/approvals.json`, and
`state.stateDir()` is `~/.roostr/state` (`src/state.js:18-20`). The engine uses
`~/.roostr/approvals.json` via `resolveFile` (`src/approvals.js:80-82`); the
decisions log is `~/.roostr/decisions.jsonl` (`:84-86`) while the suggestions
reader is pointed at the state dir too (`src/board/views.js:2373-2374`).
`approvalAction` then decides with `{ dir: path.dirname(file) }`
(`src/board/views.js:2457-2460`), which also moves registry, decisions and
policy to `~/.roostr/state/`. Nothing sets `ROOSTR_APPROVALS_FILE` in
production; the only users are tests (`test/board.test.js:2872-2874`,
`test/approval-suggestions.test.js:190-191`), which is why this is invisible to
CI. Reproduced:

```
approvals engine: /tmp/rv-home/.roostr/approvals.json
board approvals  : /tmp/rv-home/.roostr/state/approvals.json
```

Consequence: `[A approvals]` always says "no approvals waiting", suggestions
never appear, and even with a file copied across, `getApproval` returns not found
so `a`/`x` cannot decide. Big decisions are decidable only in the browser.

Fix: call `require('../approvals').approvalsFile()` / `decisionsFile()` from the
views module (or honor the real `ROOSTR_APPROVALS` name) and pass the engine's
own options through `approvalAction`. Add a board test that does not set the env
var and asserts a pending approval rendered from the default path decides.

Check: on an untouched `HOME`, `roostr approval request ...` then open the board;
the row appears and `a` changes it to `approved` in `~/.roostr/approvals.json`.

### P1

**ORC-04. Resume drops the run's model, effort and placement, and a failed
resume is swallowed.**
`src/approvals.js:567-577` builds `spawnOpts` from `kind`, `session`, `task`,
`cwd`, `host`, `owner` only. `model`, `effort`, `placement`,
`placementReason` and `remoteHost` are on the row (`src/registry.js:33-39`) and
are not copied. `spawnHeadless` defaults `placement` to `ovh`
(`src/runner.js:226-228`), so a Mac worker resumes on OVH with the Mac path from
`w.cwd`; a custom-model run resumes on the CLI default. On failure the function
returns `{ ok: false }` (`src/approvals.js:581-583`), `decideApproval`
(`:377-378`) ignores it, and `cmdDecide` (`.catch(() => {})`, `:869-870`) still
prints success. The row stays `hibernated: true` with a decided
`pendingApprovalId` and no retry.

Consequence: the approval was granted for one model/placement and executes on
another; a transient resume error parks the worker forever with a clean audit
log.

Fix: copy the missing fields into `spawnOpts`; rebuild `opts.remote` for a Mac
row; on resume failure write `state: 'failed'`, a `resumeError`, and append a
decision-log event, then retry once with backoff or escalate.

Check: hibernate a worker with `model`, `effort`, `placement: 'mac'`; decide and
assert the spawn opts carry all three and the remote settings, and that an
injected `spawnHeadless` error leaves `state !== 'working'` plus a logged
`resume.failed`.

**ORC-05. A TTL expiry never reaches the worker it denied.**
`expireStaleApprovals` flips pending rows to `denied-timeout` and logs
(`src/approvals.js:185-204`). Only `decideApproval` calls
`maybeResumeAfterDecision` (`:377-378`); the expiry path does not. `roostrd`'s
sweep only collects ids (`src/roostrd.js:503-517`), and the idle reaper only
looks at `idle`/`done` (`:470-475`), so a `waiting-approval` row is never reaped
or woken. For T3 the next sweep files a new question approval, but a direct
worker never hears the denial.

Consequence: after 24h the approval says denied while the worker is still parked
and the board still shows it waiting; its context is stranded until a human
finds it.

Fix: treat expiry as a decision for resume purposes (send the denial text and
un-hibernate) and add `waiting-approval` to the rows that escalate on age; mark
`state: 'failed'` when the resume fails.

Check: freeze `now` past `expiresAt`, run one `roostrd` cycle, and assert the
worker got a resume/deny task or moved to `failed`, and that the board shows a
non-pending row.

**ORC-06. The auto-approval denylist misses common spellings of the commands it
is meant to hold.**
`src/approve-policy.js:39-44` tests raw substrings: `cmd.includes('git push')`
and `cmd.includes('rm -rf')`. Reproduced:

```
"git -C . push"      []
"git --no-pager push" []
"rm -fr build"       []
```

`git -C repo push` and `rm -fr` are routine spellings, so a rule can auto-approve
a push or a recursive delete the docs promise stays manual
(`docs/spawn-policy.md:17`; module header `src/approve-policy.js:4-9`).

Consequence: auto-approval silently widens from read/test to remote publishing
and deletion.

Fix: match on tokenised argv (`git` + `-C <dir>` + `push`; `rm` with any of
`-rf/-fr/-r -f`), not on the joined string, and keep `allowDenylisted` opt-in.

Check: table-driven unit cases for `git push`, `git -C x push`,
`git --no-pager push`, `rm -fr`, `rm -r -f`, `systemctl --user restart` and a
non-denied `npm test`; each denylisted case must block without an opt-in rule.

**ORC-07. Policy approves a command string the client supplies, not the argv
that runs.**
`createApproval` stores `normalizeCommand(input.command)`
(`src/approvals.js:240-241`) and `evaluate` matches that
(`src/approve-policy.js:215-231`). Nothing ties it to the process that executes.
An agent can request `--command "npm test"` and run anything, and `cwd` is
self-declared too, so `isInsideWorktree` (`src/approve-policy.js:214`) is checked
on a claim.

Consequence: policy is a declaration check, not an execution check; a confused
or compromised worker gets routine auto-approval for arbitrary work.

Fix: document the trust boundary in the approval `context`, and require the
worker to run the approved argv through a Roostr wrapper that re-checks
`process.argv`/`cwd` before exec; at minimum reject a missing `command` for a
policy match and record the requested-by id.

Check: request with `--command "npm test"` and execute `npm test -- --bail` on
one path, plus a mismatched command on another; assert the wrapper refuses the
second.

**ORC-08. Mac T3 rows are reconciled and resumed as if local.**
`roostrd` calls `statusFn(w.session)` with no options in both sweeps
(`src/roostrd.js:212-225`, `:288-305`), while `runner.refreshHeadless` correctly
builds remote options from `w.remoteHost` (`src/runner.js:513-527`). Resume has
the same gap (ORC-04). A Mac thread's `t3 thread show` therefore runs against
local T3 state: it either errors (aborting the tick, see ORC-23) or reports
nothing, and the row never transitions.

Consequence: a Mac worker that blocks, finishes or dies is invisible to the
control plane; approvals for it are missing or wrong, and a decision sends to
the wrong host.

Fix: resolve remote options from `w.remoteHost` once per row and pass them to
`statusFn`, `findThreadByTitle`, archive and resume; skip local pid reconcile for
`remoteHost` rows.

Check: a Mac row with a fake `threadStatus` spy asserts the remote `sshHost` is
in the options on every call site.

**ORC-09. Dispatch has no concurrency, budget or breaker gate.**
`src/tasks.js:374-378` takes every ready task and spawns in one loop; nothing
consults live worker count, the governor budget or `evaluateCircuitBreakers`.
The nearest thing, `daemon.js:492-505`, throttles to `maxDispatches = 1` but
always starts at index 0 of the same list, so under throttle the first task is
re-dispatched every call and later tasks never run.

Consequence: a 10-task wave starts 10 agents at once on a 16 GB box; in
throttled mode work ordering is frozen on task one.

Fix: compute a slot budget (config cap, live rows, breaker) and take that many
ready tasks in dependency order; persist a dispatch cursor or skip tasks already
`working`. Reuse `evaluateCircuitBreakers` in `tasks.dispatch`.

Check: 8 ready tasks with `maxConcurrent: 3` dispatch 3 and leave 5 pending; a
second call fills the free slots without touching dispatched ids.

**ORC-10. Nothing ever marks a task done or failed, so a `depends_on` DAG stops
at the first finished or crashed task.**
`verifyTask` writes to the ledger only (`src/tasks.js:536`, `:542`) and never
changes `status`; `dispatch` writes `working` (`:454`) and that is the last
transition. `ready` only accepts `pending` with `done` deps (`:374-375`), so
dependants never become ready after a pass, and a crashed worker leaves
`working` with no retry. `markTaskStatus` exists (`:325-331`) and is only used
for `working`.

Consequence: every multi-wave plan stalls after wave one, and a crash needs a
hand edit of `tasks.json`.

Fix: add `roostr tasks complete <id> --run <id>` (and call it from `verify`
behind `--apply`) writing `done` under the file lock; let `verify` failure and a
dead pid from `roostrd` set `blocked`/`pending` with a reason.

Check: run dispatch, verify and complete on a two-task chain; the dependant moves
from `pending` to dispatched; a killed worker returns its task to `pending` with
a `lastError`.

**ORC-11. Web `/skills/trust` bypasses the fresh-passkey step-up.**
The step-up token is only read for `/skills/verify`
(`dashboard/src/app.js:875-879`). `/skills/trust` (`:106-110` of
`dashboard/src/skills-bridge.js`) is a plain session POST, and `trust` promotes
the latest unverified revision to `verified` for that source
(`src/skill-library.js:617-636`). A stolen session can therefore import from an
arbitrary https repo and immediately bless it, which is exactly what
`docs/orchestration/skill-library-design.md:47-51` says a session alone cannot
do.

Consequence: the passkey moment protecting prompt-injection content is optional
in practice.

Fix: require `steppedUp` for `/trust` (and for `/import` when the source is
already trusted), or run trust through the same step-up as verify.

Check: POST `/skills/trust` with a session cookie and no step-up token → 403;
repeat with a fresh token → 200 and the revision flips to `verified`.

**ORC-12. `executePlan` spawns into a worktree it never creates and
re-dispatches finished tasks.**
`assignedWorktree` is computed (`src/daemon.js:527`) and handed to
`spawnHeadless` (`:596`) but no `git worktree add` runs; reproduced, the path
does not exist. The loop (`:493-495`) never checks `t.status`, so every call
re-spawns `done` and `working` tasks; reproduced, `t0 (done),t1` both dispatch.

Consequence: even after ORC-01 is fixed, the executor cannot run a real worker
and fans out duplicates on every tick.

Fix: create the worktree (and branch) through `execFile` before spawn, mirroring
`tasks.dispatch:409`, and skip any task whose status is `working`, `done` or
`blocked`.

Check: with a temp git repo, one call creates `.worktrees/<id>` and spawns; a
second call with the process still `working` spawns nothing.

**ORC-13. A T3 question re-files an approval while the thread is still blocked.**
On a decision, `resumeHibernatedWorker` clears `pendingApprovalId` and sets
`working` (`src/approvals.js:602-612`), while `thread send` is queued behind the
current turn. If `blockedOnThreadWait` is still true on the next 10s tick,
`findPendingApprovalFor` finds no pending row and `sweepT3Questions` creates a
new approval (`src/roostrd.js:323-347`). The reuse test cannot see this because
it passes a stale in-memory `workers` array (`test/t3-questions.test.js:100-118`).

Consequence: the queue can grow one duplicate per tick on a slow thread, each
with its own audit entry and thread send.

Fix: store the T3 pending-request id/fingerprint on the row when answering and
suppress a new mirror until the status or fingerprint changes; test with a fresh
registry read each sweep.

Check: decide once, then run three sweeps returning `blocked: true`; exactly one
approval exists.

### P2

**ORC-14. The runbook starts by pressing a key that is gated off by default.**
`docs/orchestration.md:9` says "Press `O`". `orchestration` defaults to false
(`src/config.js:71`), so the board only flashes "gated for v0.3.0" unless
`ROOSTR_EXPERIMENTAL=1`, `--orchestration` or config is set
(`src/board/index.js:90-99`, `:917-919`). Fix: default it on for the standalone
build or name the gate in step 1. Check: fresh `HOME`, launch the board, `O`
opens the hub with no env var.

**ORC-15. The daemon's ladder, wake queue and plan executor have no runtime
caller.** `checkTimers` (`src/daemon.js:286`), `deliverWakes` (`:742`),
`evaluatePane`, `handleHygiene` and `executePlan` (`:440`) are exercised only by
tests; the Herdr hook calls `processEvent` and saves state
(`scripts/status-event.js:87-101`) and stops there. Fix: run the tick from
`roostrd` (or a plugin timer) or delete the dead half. Check: a `blocked` pane
crosses the nudge rung and produces one queued wake in a real run.

**ORC-16. A normal checkout counts as a "worktree".** `isInsideWorktree`
(`src/approve-policy.js:187-205`) returns true for any `.git` directory;
reproduced on a plain `git init`. Docs say worktree
(`docs/spawn-policy.md:16`). Fix: require `.git` to be a file (linked worktree),
or rename the check and the doc. Check: a main checkout vs a linked worktree
returns false/true.

**ORC-17. `denied` policy stats are never written.** `bumpStat` has a denied
branch (`src/approve-policy.js:139`) but `cmdRequest` only calls it with the
default `approved` (`src/approvals.js:793`). Fix: bump `denied` in the decision
path when the winning rule came from policy. Check: a rule with one auto-approve
and one manual denial shows `denied=1` in `policy list`.

**ORC-18. A decision racing the policy leaves a decided worker parked.**
`cmdRequest` creates, then evaluates policy, then marks the worker
(`src/approvals.js:765-800`). If a human decides in between, `decideApproval`
throws 409, the catch clears `auto`, and the worker is marked
`waiting-approval` on an already-decided approval with no resume. Fix: after a
409, re-read the approval; if it is not pending, do not park. Check: inject a
decide between create and evaluate and assert the row is not `waiting-approval`.

**ORC-19. The TUI never expires stale approvals and never shows the decision
log.** `approvalState` just loads the file (`src/board/views.js:2365-2372`);
there is no `expireStaleApprovals`, so pending rows past TTL stay pending while
`roostrd` is down. Fix: call the engine's expiry on refresh and render the last
decisions. Check: write an expired pending row, open the tab, assert
`denied-timeout`.

**ORC-20. Accepting a policy suggestion is not audited.** `approvalSuggestionAction`
writes the rule (`src/board/views.js:2385-2393`) with no decisions-log entry or
actor. Fix: append a `policy.rule-added` event with the suggestion evidence.
Check: accept one suggestion and assert the decision log has the rule id.

**ORC-21. Three writers mutate `tasks.json` without the lock.** `tasks.dispatch`
(`src/tasks.js:474-480`), the TUI override (`src/board/views.js:1291-1303`) and
skill attach (`src/skill-library.js:706`) each read/modify/write the whole file
with no `withFileLock`. Fix: route all three through one locked mutator. Check:
parallel attach + override keeps both keys.

**ORC-22. Re-dispatch fails once the branch or directory exists.**
`src/tasks.js:409-411` runs `git worktree add <dir> -b crew/<id>` with no reuse
path. A retry after a crash reports "branch already exists". Fix: reuse an
existing worktree, or `-B`/detached checkout and prune stale ones. Check:
dispatch the same task twice after a crash and assert the second starts.

**ORC-23. Board T3 spawn skips the preflight the CLI enforces.** The `[S]` launch
calls `spawnHeadless` directly (`src/board/views.js:2829-2852`); `roostr run`
probes the host, preflights and version-checks first (`src/runner.js:757-798`).
Fix: share a preflight helper and show its failure in the drawer before launch.
Check: an unreachable Mac fails in the drawer, not in the worker log.

**ORC-24. Board T3 capabilities run a 1.5 s synchronous child on every render.**
`t3ProviderChoices` calls `capabilities` (`src/board/views.js:2530-2553`), which
`execFileSync('opencode models')` with a 1500 ms timeout for each
(`src/t3.js:136-154`). Fix: cache the provider list with the existing TTL. Check:
time 20 redraws with `opencode` delayed 1 s; the first is slow, the rest fast.

**ORC-25. Skill import has no total size or file-count cap.** Only `SKILL.md` is
limited to 8 KB (`src/skill-library.js:24`, `:380`); `collectTree`/`applyImport`
copy every file under the root (`:252-292`, `:394-403`). Fix: cap files and total
bytes (e.g. 200 files / 5 MB) and record the total at import. Check: a fixture
with 5,000 files is refused with a clear reason.

**ORC-26. The index is a snapshot; the hash and path are not revalidated at
spawn.** `loadIndex` trusts stored `dir`/hash (`src/skills-index.js:204-227`) and
dispatch reads the path straight from it (`src/tasks.js:200-204`). An edited or
deleted verified revision is used silently (or dies at read time). Fix: stat the
file and optionally re-hash against the index before attaching. Check: mutate an
active `SKILL.md`, dispatch a task, assert a mismatch warning.

**ORC-27. Bulk verify verifies the newest unverified revision, not the selected
one.** The bridge maps items to names (`dashboard/src/skills-bridge.js:90-96`)
and `verifyBulk` picks the last unverified (`src/skill-library.js:565-580`). Fix:
accept `{name, hash}` pairs and verify those. Check: two unverified revisions,
select the older, bulk verify, assert the older hash is verified.

**ORC-28. Hibernation is invisible on the board.** `grep -rn hibernat src/board`
returns one comment (`src/board/views.js:2454`); the RAM column renders `rssKb: 0`
like a real measurement (`src/board/model.js:352-354`). Fix: show an `asleep`
badge and "0 (asleep)" instead of `0`. Check: a hibernated row renders the badge
and no active RAM figure.

**ORC-29. Re-registering without `state` resurrects a terminal worker.**
`normalizeRecord` defaults a missing state to `working` (`src/registry.js:194`).
Fix: keep the existing state when the payload omits it. Check: register `done`,
re-register with only an id, assert `done`.

**ORC-30. `processEvent` accepts an out-of-order event.** It compares status only
and stamps `since` from the event (`src/daemon.js:126-138`); an older event with a
different status overwrites a newer one. `reconcileFromTransitions` guards this
(`:194-201`) but direct calls do not. Fix: compare `at` with `prev.lastEventAt`
before applying. Check: feed `working@t2` then `blocked@t1` and assert `working`.

**ORC-31. Status events still write to the legacy directory.**
`scripts/status-event.js:15-17` hardcodes `~/.crew-board/transitions.jsonl` while
everything else moved to `~/.roostr` (`src/state-dir.js:9-32` copies it once but
new writes keep splitting). Analytics reads that same legacy path
(`src/analytics.js:390`). Fix: resolve through `state-dir`. Check: one event lands
in `~/.roostr/transitions.jsonl` and analytics finds it.

**ORC-32. The worker template is pane-era for headless dispatch.**
`templates/agents/worker.md:24` and `:26` call
`crew-board report --pane "$HERDR_PANE_ID"`, which is unset for a worker started
by `tasks dispatch` (no pane, and the prompt does not supply the run id). Fix:
give `buildTaskPrompt` the run id and have the template use it, falling back to
the pane id. Check: a headless worker's report call resolves without
`HERDR_PANE_ID`.

## Strengths (do not regress)

- Approvals are durable objects with atomic 0600 writes, an append-only decision
  log, TTL expiry to denial (never silent approval) and authority that rejects
  token decisions for `big-decision` (`src/approvals.js:287-322`).
- The Web path derives `authType` from the actual credential rather than a body
  field (`dashboard/src/app.js:400-411`), so the TUI's `--auth passkey` shortcut
  is the only trust gap, not the server.
- The state and registry modules use a real advisory lock with dead-pid reclaim
  (`src/state.js:106-165`), and the registry re-reads under the lock before
  writing, so the CLI and daemon do not drop each other's rows.
- Skill imports hash content, reject escaping symlinks and submodules, and keep
  unverified revisions out of the index (`src/skill-library.js:250-292`,
  `src/skills-index.js:97-134`).

## Unknowns

- Whether a real agent exits after `approval wait` on each harness (the protocol
  here depends on it) is not asserted anywhere; only a live run on opencode,
  claude and agy settles it.
- Whether `thread send` clears `blockedOnThreadWait` promptly or queues behind
  the turn (ORC-13) depends on T3 0.1.12 behaviour not covered by its docs.
- No live `roostrd` or dashboard was running, so socket, timer and passkey
  behaviour were read, not exercised.
- The working tree has a modified `docs/orchestration/tasks.json`; line numbers
  there are the one-line file as it stands.

## The single worst thing

The approval gate is decorative. `docs/orchestration.md:12` and `:112` promise
that no worker starts before the plan is approved, but `roostr tasks dispatch`
never reads an approval (`src/tasks.js:374-375`), the gate in
`src/daemon.js:442` is unreachable, the approval lives in a different file than
dispatch reads, and neither the TUI nor the CLI has an approve step. Every other
orchestration defect matters less, because they all assume the plan was reviewed
before work started.

## The one check that proves a fix

On a `tasks.json` with `status: pending` tasks and no approval field,
`roostr tasks dispatch --dry-run` must print one `blocked` row per task and exit
non-zero. Add `Approved: true` to the bound plan (or the approval block), rerun,
and it must print `would dispatch` per ready task, with the approver and
timestamp recorded. A unit test with an injected `spawnHeadless` asserts zero
spawn calls in the first state and one in the second.

# Judge: orchestration workflow, scored

Scope: orchestration and dispatch, the approval object and its authority/hibernation
path, auto-approval policy and suggestions, `roostrd` reconciliation, the T3 question
mirror and remote link, the managed skill library and its Web/TUI authority, and the
board approvals/skills surfaces.

Read-only pass over `HEAD` (`0b4fb74`) plus the working tree. No code changed, nothing
restarted.

Inputs read: `docs/orchestration/reviews/RUBRIC.md`,
`docs/orchestration/reviews/analysis-2026-11-25.md`,
`docs/orchestration/reviews/judge-workflow.md`, `docs/orchestration.md`,
`docs/roostr-standalone.md`, `docs/spawn-policy.md`,
`docs/orchestration/skill-library-design.md`,
`docs/orchestration/reports/pkg-p2-approvals-engine-and-web.md`, `src/approvals.js`,
`src/approve-policy.js`, `src/approval-suggestions.js`, `src/state.js`,
`src/state-dir.js`, `src/registry.js`, `src/runner.js`, `src/supervise.js`,
`src/roostrd.js`, `src/t3.js`, `src/t3remote.js`, `src/tasks.js`,
`src/skill-library.js`, `src/skills-index.js`, `src/board/{views,model,index}.js`,
`dashboard/src/{app,approvals-bridge,skills-bridge}.js`, `verify.sh`,
`.github/workflows/verify.yml`, templates and tests named below.

`docs/orchestration/reviews/judge-workflow.md` was present when the pass started, so
this is a score of that report's subject **and** of the report, not a fresh
independent review. Every one of its 32 findings that appears below was re-reasoned
from the code; nothing it raised was dropped without a reason, one finding is
corrected, and eight are added. The suite was re-run:
`node --test test/approvals.test.js test/t3remote.test.js test/skill-library.test.js`
→ 50 pass, 0 fail, so none of this is a red test.

## Verdict

**Fails at 1.00.** The approval gate is decorative in every path that matters: the
plan gate has no caller, the TUI reads the wrong file, the CLI lets the agent approve
itself, and hibernation never frees the RAM it exists to free.

## Aggregate

| Dimension | Weight | Score | Anchor reason | Evidence |
|---|---|---|---|---|
| Data correctness | 25% | 1 | Two or more P1: task status never leaves `working` so a DAG cannot advance, hibernated rows carry `rssKb: 0` that renders as a measurement once the pid is gone, T3 answers can file duplicate approvals. | `src/tasks.js:454`, `:536-542`, `:374-375`; `src/approvals.js:483-484`; `src/roostrd.js:323-347` |
| Security and privacy | 20% | 1 | Two or more P1: CLI `decide` defaults to `passkey` so any local agent self-approves a `big-decision` and the log records `operator-passkey`; `/skills/trust` verifies without the passkey step-up; authority also keys off a mutable `hermita` label. P0-class, so capped at 1. | `src/approvals.js:861`, `:305-306`; `src/approvals.js:296-322`; `dashboard/src/skills-bridge.js:106-110`; `dashboard/src/app.js:875-879` |
| Reliability and ops | 20% | 1 | Two or more P1: hibernation does not stop the agent, a decision can fork a second client on one session, a failed resume is swallowed and never retried, a TTL denial never reaches the worker, and the daemon skips hibernated rows so a real death is unnoticed. | `src/approvals.js:824-833`, `:377-378`, `:553-583`, `:869-870`; `src/roostrd.js:176`, `:505-517` |
| UX and accessibility | 15% | 1 | A P0 with only a Web workaround: `[A approvals]` resolves a different file than the engine, so it is empty on a default install and `a`/`x` cannot decide; the orchestration hub has no approve or dispatch key. | `src/board/views.js:2354-2356`, `:2457-2460`, `:2242-2305` |
| Verification quality | 10% | 1 | Two P1: the TUI approval test sets an env var production never sets, so the empty-queue P0 passes CI; resume tests assert the injected `spawnHeadless` call, never the old process or the dropped fields. | `test/board.test.js:2872-2874`; `test/approvals.test.js:275-286`; `src/board/views.js:2355` |
| Clarity and docs | 10% | 1 | Three or more P1: the runbook promises no worker starts before approval, standalone promises the agent "exits completely, freeing 100% of its RAM", the package report promises `runner.resumeAfterApproval`, the root cause of the wrong-path bug is a documented `ROOSTR_APPROVALS` name the board never reads. All are false. | `docs/orchestration.md:12`; `docs/roostr-standalone.md:39`; `docs/orchestration/reports/pkg-p2-approvals-engine-and-web.md:33` vs `src/board/views.js:2355` |

Aggregate = 1(0.25) + 1(0.20) + 1(0.20) + 1(0.15) + 1(0.10) + 1(0.10) = **1.00**.
Pass mark 2.5. Failed review.

Score notes, so the uniform figures are not read as laziness:

- **Data 1 is the least obvious.** The report scores this on a self-described P0; I
  read the P0 as a P1 ("wrong number, misleading") and score 1 on the strictly
  stronger pair: a finished task never becomes `done`, so `depends_on` chains stall
  by construction; and a T3 answer can be mirrored twice. Both are reproduced code
  paths, not frequency guesses.
- **Security could be 1 on either anchor.** A P0 caps the dimension at 1, so the
  self-approval finding cannot push it to 0.
- **Clarity 1 is earned, not stylistic.** Each contradiction is a claim an operator
  acts on, and each is cited.
- Where the report assigned 1 to a dimension on a claim I judge P1 rather than P0, I
  kept the score and say so above; there is no dimension where I score higher than
  the report.

## Findings

Confirmed items keep the report's id in a `[confirmed ORC-nn]` tag; untagged items are
new in this pass, and the one `[corrected from ORC-nn]` tag marks a claim this pass
narrows. Severity is consequence, per the rubric.

### P0

**WF-01. `roostr approval decide` defaults to `passkey`, so a worker approves its own big-decision, and the audit log says a human did.**
Severity P0. `src/approvals.js:861` is `authType: flags.auth || 'passkey'`.
`assertAuthority` returns immediately for a passkey (`:294`), and `big-decision`
rejects only `authType !== 'passkey'` (`:296-300`). Nothing on the CLI path proves a
passkey, a session, or a token. Reproduced:

```
apr_… approved by operator-passkey   (exit 0, no flags, riskClass big-decision)
```

The SKILL teaches exactly this (`skills/roostr/SKILL.md:74`), so every worker is told
to claim a passkey it does not have. `decidedBy` is written as
`operator-passkey` (`src/approvals.js:362-364`).
Consequence: the whole `big-decision` gate — publishing, credentials, money — is
satisfiable by the agent under review. Provenance in `decisions.jsonl` is wrong, which
also misleads the suggestion engine's future rules.
Fix: default the CLI to `token` (deny unless a role/scope clears it), or require
`--auth` explicitly, and record `decidedBy` as the actor plus an
`authority: 'cli-asserted'` field. Long term, verify a real web session.
Check: file a `big-decision` over HTTP, then `roostr approval decide <id> --decision approved`
with no flags; assert it succeeds, `decidedBy` names the actor, and a new
`authority` field is not `passkey-session`. The inverse test must fail: a
`big-decision` decided with `--auth token` stays 403.

**WF-02. The TUI approvals queue reads and decides a different file than the engine, so it is empty by default. `[confirmed ORC-03]` **
Severity P0. `src/board/views.js:2355` is
`ROOSTR_APPROVALS_FILE || path.join(state.stateDir(), 'approvals.json')`, and
`state.stateDir()` is `~/.roostr/state` (`src/state.js:18-20`). The engine writes
`~/.roostr/approvals.json` (`src/approvals.js:80-82`). Reproduced:

```
engine: /tmp/h/.roostr/approvals.json
board : /tmp/h/.roostr/state/approvals.json
```

`approvalAction` then decides with `{ dir: path.dirname(file) }`
(`src/board/views.js:2457-2460`), moving registry, decisions and policy under `state/`
as well. The only writers of `ROOSTR_APPROVALS_FILE` are tests
(`test/board.test.js:2872-2874`), which is why CI cannot see it; the documented name is
`ROOSTR_APPROVALS` (`docs/orchestration/reports/pkg-p2-approvals-engine-and-web.md:33`),
which the board never reads.
Consequence: `[A approvals]` always says "no approvals waiting", suggestions never
render, and a row copied across still fails `getApproval`. Approving needs a browser.
Fix: call `require('../approvals').approvalsFile()` / `decisionsFile()` and pass the
engine's own options through `approvalAction`, as the report specifies.
Check: untouched `HOME`, file an approval from the CLI, open the board, press `a`;
assert the file at `~/.roostr/approvals.json` changes to `approved` and no
`~/.roostr/state/` directory is created.

**WF-03. Plan approval gates nothing; the only gated executor has no caller. `[confirmed ORC-01]` **
Severity P0. `src/tasks.js:374-375` selects ready work on `status === 'pending'` and
satisfied `depends_on` only; `grep -n approved src/tasks.js` returns nothing and
`docs/orchestration/tasks.json` has no approval field. The gate exists at
`src/daemon.js:441-457` (`plan.approved !== true`), but `executePlan` has no runtime
caller: `grep -rn executePlan` finds only the declaration and the export
(`src/daemon.js:892`). `isPlanApproved` (`src/grill.js:144`) also has no caller.
Consequence: the plan review the runbook describes (`docs/orchestration.md:12`,
`:112`) is advisory for every real dispatch.
Fix: as the report specifies — require an `approval` block bound to a `tasks.json`
hash, and wire `executePlan` or delete it.
Check: `roostr tasks dispatch --dry-run` on an unapproved file prints one `blocked`
row per task and exits non-zero; after approval it prints `would dispatch`, with a
unit test asserting zero `spawnHeadless` calls before and one after.

### P1

**WF-04. `--auth token` authority keys off a display label, and the label only counts when the role is absent.**
Severity P1. `src/approvals.js:305-306`:
`actorRole === 'resident-operator' || (actorRole == null && normalizedActor === 'hermita')`.
The registry always stores a role (`src/registry.js:382`), and the dashboard always
passes one (`dashboard/src/app.js:448`), so the label branch is nearly dead — but the
CLI does not, so the label becomes authority whenever `--role` is omitted. Reproduced
in both directions:

```
--auth token --actor hermita --role worker   → 403 (label ignored)
--auth token --actor hermita                 → approved as hermita
```

The documented rule is "the actor is `hermita` **or** `actorRole === 'resident-operator'`"
(`docs/orchestration/reports/pkg-p2-approvals-engine-and-web.md:47-48`), i.e. identity
by label. A re-issued token keeps the label and gets a new role, so behaviour silently
changes with issuance rather than with intent.
Consequence: authority is decided by a mutable human-facing string, and re-labelling a
token silently removes or grants approval rights.
Fix: make `--role` required with `--auth token` (the analysis's own fix) and resolve
the token, so the role is looked up rather than typed; keep an explicit
`label`↔`role` check with a deprecation note on the legacy branch.
Check: `--auth token --actor hermita --role worker` stays 403, and an unlabelled
resident token still decides; a token with no role set in `tokens.json` is refused
rather than promoted by its name.

**WF-05. Hibernation is a flag, not a stop: the agent keeps running, and a decision forks a second client on the same session. `[confirmed ORC-02]` **
Severity P1. `cmdWait` writes `hibernated: true` and `rssKb: 0`, prints
`HIBERNATED_FOR_APPROVAL`, and returns (`src/approvals.js:824-833`); it signals
nothing, and `grep -n "SIGTERM\|kill(" src/approvals.js` returns only the resume side.
`resumeHibernatedWorker` spawns a fresh process and overwrites `pid`
(`src/approvals.js:567-617`) without checking the old one, and `roostrd` skips
`hibernated` rows in dead-pid reconcile (`src/roostrd.js:176`), so neither a live
duplicate nor a genuinely dead process is ever noticed. No template or SKILL tells the
agent to exit after `wait` (`templates/agents/worker.md:38-44`,
`skills/roostr/SKILL.md:74`).
Consequence: the zero-RAM claim is usually false, and two clients can append to one
session.
Fix: record the pid and have the wait path or `roostrd` verify and terminate it before
writing `hibernated: true`; add the exit instruction to the template and SKILL.
Check: hibernate a long-lived fake agent that has run `approval wait`; assert
`kill -0 <oldpid>` fails, then decide and assert exactly one live process carries the
worker id.

**WF-06. Resume drops the model, effort and placement the approval was granted for, and a failed resume is swallowed. `[confirmed ORC-04]` **
Severity P1. `spawnOpts` is built from `kind`, `session`, `task`, `cwd`, `host`,
`owner` only (`src/approvals.js:567-577`); `model`, `effort`, `placement`,
`placementReason` and `remoteHost` sit on the row and are not copied.
`spawnHeadless` defaults `placement` to `ovh` (`src/runner.js:226-228`), so a Mac
worker resumes on OVH with a Mac path. On failure the function returns `{ ok: false }`
(`src/approvals.js:581-583`), `decideApproval` ignores the return (`:377-378`) and
`cmdDecide` swallows it with `.catch(() => {})` (`:869-870`) while still printing
success. Nothing retries.
Consequence: the approved shape of the run is not the executed one, and a transient
error parks the worker forever with a clean audit line.
Fix: copy the fields, rebuild `opts.remote`, and on failure write `state: 'failed'` plus
a `resume.failed` decision-log entry, then retry once.
Check: hibernate a Mac row with `model`/`effort` set, decide, and assert the spawn opts
carry all three plus the remote settings; inject a `spawnHeadless` error and assert
`state !== 'working'` and a logged `resume.failed`.

**WF-07. Over SSH the task text is split into separate remote words; only the local argv is tested.**
Severity P1. `sshInvocation` returns
`{ bin: 'ssh', args: [...sshBase, host, '--', ...remoteArgs.map(String)] }`
(`src/t3remote.js:136`), and ssh joins everything after the host into one shell-parsed
command string with no quoting. `buildStartArgs` puts the task in one argv slot
(`src/t3.js:222`), and a resume sends a multi-line message
(`src/approvals.js:521-541`). Reproduced:

```
ARGV:  [..., "mac", "--", "thread", "start", "/mnt/mac/repo/pkg", "fix the login bug", "--title", ...]
SSH:   thread start /mnt/mac/repo/pkg fix the login bug --title mac-1 --provider p --wait --json
```

The test that looks like it covers this asserts only
`built.args.join(' ')` contains `--wait --json` (`test/t3remote.test.js:118-132`), so the
split is invisible. Every mac dispatch and every mac approval answer routes through
this path. The resume case is worse: the decision message contains newlines and
`**`/quotes.
Consequence: multi-word tasks on the Mac link are handed to `t3 thread start` as extra
positionals; approval answers arrive truncated to the first word.
Fix: quote each mapped argument for the remote shell (single-quote with `'\''`
escaping, or `shlex`-style), and assert the rendered command string, not the argv array,
in the test.
Check: a fake `ssh` on `PATH` that records `"$@"` and runs the rest locally; dispatch
`--task "fix the login bug"` to a mac placement and assert `t3` receives one task
argument, then resume an approval with a multi-word note and assert the whole note
arrives.

**WF-08. The Mac dispatch prompt carries unmapped local paths for the worktree and every attached skill.**
Severity P1. `buildTaskPrompt(t, worktree, attached)` is called with the local worktree
(`src/tasks.js:416`) and emits `Skills: read ${s.path}` from the index
(`src/tasks.js:218`), while only `cwd` is mapped, at spawn time (`src/tasks.js:419`,
`src/runner.js:251`). So the Mac receives
`You are in /home/ubuntu/workspace/roostr/.worktrees/t1` and
`Skills: read /home/ubuntu/.roostr/skills/<name>/<hash>/SKILL.md`, neither of which
exists there, while `t3 thread start` itself is given the mapped path.
Consequence: mac workers `cd`-fail or read a stale local copy, and the skill
compliance detector (`src/runner.js:454-467`) marks every attached skill unread.
Fix: map `worktree` and each skill `path` through `t3remote.mapCwd`, and require a
skills map entry for mac placement (or refuse to attach skills without one).
Check: a mac task with one attached skill, assert the rendered prompt contains only
`/mnt/mac/...` paths and no `/home/ubuntu/...`; `dryRun` on a mac task should print the
mapped pointer.

**WF-09. A changed supporting file is invisible: the hash covers only `SKILL.md`, and a re-import short-circuits to the verified revision.**
Severity P1. `stageImport` hashes only the bytes of `SKILL.md` (`src/skill-library.js:374`,
`:381`) and returns early when that hash already exists:
`existing.revisions.some((r) => r.hash === hash)` (`:385-387`). `applyImport` copies
the whole tree (`:394-403`), so the copy is immutable per hash — but a tree is identified
by one file. Reproduced: import a skill with `run.sh`, verify it, change only `run.sh`,
re-import:

```
existing? true  revisions: 1  state: verified
active copy of run.sh: echo one        (the old one)
queue length: 0
```

This also contradicts the acceptance proof in the analysis (`analysis-2026-11-25.md:19`,
"a changed file drops to unverified and blocks attach").
Consequence: a malicious or fixed helper script ships under an unchanged, still-verified
`SKILL.md`; nothing enters the review queue.
Fix: hash a canonical manifest of every file (path + content hash), or hash the tree and
store the digest beside the per-file hashes; make the dedupe key the tree digest.
Check: the reproduction above must yield `existing: false`, a second revision,
`queue().length === 1`, `state: 'unverified'`, and a dispatch that serves the new
`run.sh` only after verify.

**WF-10. A TTL denial never reaches the worker it denied. `[confirmed ORC-05]` **
Severity P1. `expireStaleApprovals` flips and logs (`src/approvals.js:185-204`) but only
`decideApproval` calls `maybeResumeAfterDecision` (`:377-378`); `roostrd`'s
`expireApprovals` returns ids and drops them (`src/roostrd.js:505-517`), and the idle
reaper only looks at `idle`/`done` (`:470-475`).
Consequence: after 24h the audit says denied, the worker is still parked and the board
still says waiting until a human finds it.
Fix: treat expiry as a decision for resume purposes (send the denial, un-hibernate), and
mark `failed` plus a log event when that resume fails.
Check: freeze `now` past `expiresAt`, run one cycle, assert a resume/deny task or
`failed`, and that no row is left `pending` or `waiting-approval`.

**WF-11. The auto-approval denylist misses routine spellings of the commands it exists to hold. `[confirmed ORC-06]` **
Severity P1. `src/approve-policy.js:39-44` tests the joined string
(`cmd.includes('git push')`, `cmd.includes('rm -rf')`). Reproduced against the module:
`git -C . push`, `git --no-pager push`, `rm -fr build` all return `[]` from
`denylisted()`. A prefix rule for `git` or `rm` therefore auto-approves a publish or a
recursive delete, which `docs/spawn-policy.md:17` says stays manual.
Fix: match tokenised argv (`git` with any `-C <dir>`/`--no-pager` prefix, then `push`;
`rm` with `-rf`/`-fr`/`-r` + `-f`), keeping `allowDenylisted` opt-in.
Check: table-driven cases for the three strings above plus `rm -r -f` and
`systemctl --user restart`, each blocking without an opt-in rule, and `npm test` not
blocking.

**WF-12. Web `/skills/trust` promotes a revision to verified without the passkey step-up. `[confirmed ORC-11]` **
Severity P1. The step-up token is read only for `/skills/verify`
(`dashboard/src/app.js:875-879`); `/skills/trust` is a plain session POST
(`dashboard/src/skills-bridge.js:106-110`) that calls `trust`, which verifies the latest
unverified revision for the whole source (`src/skill-library.js:620-635`). The design
says a session alone cannot bless content
(`docs/orchestration/skill-library-design.md:47-51`).
Consequence: import from any https repo, press trust, and prompt-injection content is
live; a stolen session is enough. The TUI's `u` key compounds it by trusting the whole
source while the cursor sits on one skill (`src/board/views.js:3006-3011`).
Fix: require `steppedUp` on `/trust` too, or route it through the verify step-up.
Check: `POST /skills/trust` with a cookie and no token → 403; with a fresh token → 200
and an unverified revision flips to `verified`.

**WF-13. Nothing ever marks a task `done` or `failed`, so a dependency chain stops at the first task. `[confirmed ORC-10]` **
Severity P1. `verifyTask` appends to the ledger only (`src/tasks.js:536`, `:542`);
`dispatch` writes `working` (`:454`) and nothing transitions after. `ready` accepts
`pending` with `done` deps (`:374-375`), so dependants never unlock and a crash leaves
`working` with no retry. `markTaskStatus` exists (`:325-331`) and is used for `working`
only.
Consequence: every multi-wave plan stalls after wave one and needs a hand edit.
Fix: add `rostr tasks complete <id>` (called by `verify --apply`), write under the file
lock, and let a dead pid return the task to `pending` with `lastError`.
Check: dispatch, verify, complete a two-task chain; the dependant moves to dispatched,
and a killed worker returns to `pending` with a reason.

**WF-14. The dispatch loop has no concurrency or breaker gate, and ignores status. `[confirmed ORC-09]` **
Severity P1. `src/tasks.js:374-378` takes every ready task and spawns in one loop; the
only throttle is in the unwired `executePlan` (`src/daemon.js:492`), where
`maxDispatches` is 1 but the loop always starts at index 0 (`:493-495`), so throttled
mode re-dispatches task one forever.
Consequence: a 10-task wave starts 10 agents on a 16 GB box; under throttle, nine tasks
never run.
Fix: compute a slot budget (config cap, live rows, `evaluateCircuitBreakers`) and take
that many in dependency order; skip `working`/`done`.
Check: 8 ready tasks with `maxConcurrent: 3` dispatch 3 and leave 5 pending; a second
call fills free slots without re-touching dispatched ids.

**WF-15. Policy approves a command string the client supplies, never the argv that runs. `[confirmed ORC-07]` **
Severity P1. `createApproval` stores `normalizeCommand(input.command)`
(`src/approvals.js:240-241`) and `evaluate` matches that string
(`src/approve-policy.js:215-231`). Nothing links it to the executed process, and `cwd`
— the input to `isInsideWorktree` (`src/approve-policy.js:214`) — is self-declared too.
A worker can request `--command "npm test"` and run anything.
Consequence: the policy is a declaration check; a confused or compromised worker gets
routine auto-approval for arbitrary work, and the approval record is the only evidence.
Fix: state the trust boundary in the approval `context`, and require the worker to run
the approved argv through a wrapper that re-checks `process.argv`/`cwd`; at minimum
reject a policy match with no `command`.
Check: request `--command "npm test"`, execute `npm test -- --bail` (accepted) and a
mismatched command through the wrapper (refused with a reason recorded on the row).

**WF-16. Mac T3 rows are reconciled as local: both `roostrd` sweeps call `statusFn` with no remote options. `[confirmed ORC-08]` **
Severity P1. `sweepT3Workers` calls `statusFn(w.session)` (`src/roostrd.js:225`) and
`sweepT3Questions` does the same (`:300`), while `runner.refreshHeadless` correctly
builds `{ remote: t3remote.settings({ t3Remote: { sshHost: w.remoteHost } }) }` from the
row (`src/runner.js:513-527`). A Mac thread's `t3 thread show` therefore runs against
local T3 state; it either reports nothing or errors and aborts the tick.
Consequence: a Mac worker that blocks, finishes or dies is invisible to the control
plane, so its approvals are missing and its row never transitions.
Fix: resolve remote options once per row from `w.remoteHost` and pass them to
`statusFn`, `findThreadByTitle`, archive and resume; skip local pid reconcile for remote
rows.
Check: a Mac row with a `statusFn` spy asserts the remote `sshHost` is present in the
options at every call site.

**WF-17. A T3 question re-files an approval while the thread is still blocked. `[confirmed ORC-13]` **
Severity P1. On a decision, `resumeHibernatedWorker` clears `pendingApprovalId` and sets
`working` (`src/approvals.js:603-612`) while the `thread send` is only queued behind the
current turn. If `blockedOnThreadWait` is still true on the next tick,
`findPendingApprovalFor` finds nothing and `sweepT3Questions` files a new approval
(`src/roostrd.js:309-347`). The reuse test cannot see it because it passes a stale
in-memory `workers` array (`test/t3-questions.test.js:100-118`).
Consequence: one duplicate approval and one extra thread send per tick on a slow thread.
Fix: store the pending-request id or a fingerprint on the row when answering and
suppress a new mirror until it changes; test with a fresh registry read per sweep.
Check: decide once, then run three sweeps returning `blocked: true`; exactly one
approval exists.

### P2

**WF-18. `executePlan` spawns into a worktree it never creates and skips no finished task. `[confirmed ORC-12]` **
`assignedWorktree` is computed (`src/daemon.js:527`) and passed to `spawnHeadless`
(`:596`), but no `git worktree add` and no `mkdir` runs (`grep -n "mkdir\|existsSync"
src/daemon.js` is empty). The loop never checks `t.status`. Fix: create the worktree as
`tasks.dispatch:409` does and skip `working`/`done`/`blocked`. Check: one call creates
`.worktrees/<id>`; a second call while `working` spawns nothing.

**WF-19. Three writers mutate `tasks.json` with no lock; skill attach uses a plain in-place write. `[confirmed ORC-21]` **
`src/tasks.js:474-480`, `src/board/views.js:1291-1303` and
`src/skill-library.js:706` each read/modify/write the whole queue with
`fs.writeFileSync`. A crash mid-write truncates the dispatch input. Fix: one locked
mutator for all three. Check: parallel attach + override keeps both edits.

**WF-20. Bulk verify verifies the newest unverified revision, not the one selected. `[confirmed ORC-27]` **
The TUI computes `{name, hash}` targets (`src/board/views.js:2927-2940`) and then passes
only names (`:2956`); the bridge does the same (`dashboard/src/skills-bridge.js:90-96`)
and `verifyBulk` picks the last unverified (`src/skill-library.js:570`). With two
pending revisions the human verifies a body they did not read. Fix: verify the supplied
hash. Check: two pending revisions, select the older, bulk verify, assert the older hash
is the verified one.

**WF-21. One unverified skill revision halts the whole task list, not one task. **
`dispatch` validates first and returns 2 on any error (`src/tasks.js:368-372`), and an
unknown/unverified skill name is a validation error (`:112`) because the index only
serves verified revisions (`src/skills-index.js:110-112`). There is no override flag on
either `validate` or `resolveSkills`. Fix: validate per ready task, or add
`--allow-unverified` that resolves the latest revision. Check: two tasks, one naming a
skill with a pending revision; the other still dispatches and the blocked one reports a
reason.

**WF-22. Approvals and decisions grow without bound while every read parses both files. **
`loadApprovals` parses the whole JSON and `saveApprovals` rewrites it
(`src/approvals.js:125-139`); `readDecisionLog` splits the whole file before slicing
(`:153-174`); the dashboard long-poll calls `expireStaleApprovals` every ≤1 s
(`dashboard/src/approvals-bridge.js:297`). Nothing prunes decided rows. Fix: retire
decided approvals past a window, keep appends bounded by rotation. Check: with 5,000
rows, one `approval list --json` and one long-poll stay under 100 ms and the file stops
growing.

**WF-23. A policy decision racing the create path leaves a decided worker parked. `[confirmed ORC-18]` **
`cmdRequest` creates, then evaluates policy, then parks the worker
(`src/approvals.js:765-800`). If a human decides in between, the policy's
`decideApproval` throws 409, the catch clears `auto`, and
`markWorkerWaitingApproval` still runs (`:800`). Fix: on 409 re-read; park only when the
row is still pending. Check: inject a decide between create and evaluate; the row must
not be `waiting-approval`.

**WF-24. `denied` policy stats are never written. `[confirmed ORC-17]` **
`bumpStat` has a denied branch (`src/approve-policy.js:139`) and `cmdRequest` only ever
calls the default (`src/approvals.js:793`), so `policy list` always shows `denied=0`.
Fix: bump on denial when the winning rule came from policy. Check: one auto-approve and
one manual denial shows `approved=1 denied=1`.

**WF-25. Policy rule mutation is unlocked read-modify-write. **
`addRule`, `removeRule` and `setEnabled` each `loadPolicy` then `savePolicy`
(`src/approve-policy.js:253-267`, `:275-285`, `:288-298`); only `bumpStat` uses
`updateJson`. Two operators adding rules concurrently lose one. Fix: wrap in
`state.withFileLock`. Check: 20 parallel `policy add` calls leave 20 rules.

**WF-26. The TUI never expires stale approvals and never shows the decision log. `[confirmed ORC-19]` **
`approvalState` just loads the file (`src/board/views.js:2365-2372`), so a pending row
past TTL renders as actionable and then fails with 409 on `a`. Fix: call
`expireStaleApprovals` on refresh and render recent decisions. Check: write an expired
pending row, open the tab, assert `denied-timeout` and a 409-free `a`.

**WF-27. Hibernation has no badge, and `0` reads as a measurement. `[corrected from ORC-28]` **
`grep -rn hibernat src/board` returns one comment (`src/board/views.js:2454`).
Correction to the report: the RAM column does prefer a live `ps` hit
(`src/board/model.js:348-353`), so a hibernated row with a running pid shows real RSS —
the stale `rssKb: 0` is only what renders once the pid is gone, i.e. exactly when the
row is genuinely dead. Either way the state itself is invisible. Fix: an `asleep` badge
and `0 (asleep)`. Check: a hibernated row renders the badge and never a bare `0`.

**WF-28. Accepting a policy suggestion is not audited and carries no actor. `[confirmed ORC-20]` **
`approvalSuggestionAction` writes the rule (`src/board/views.js:2385-2393`) with no
decision-log entry; the web path records an audit line but no actor on the rule
(`dashboard/src/app.js:761-766`). Fix: append `policy.rule-added` with the evidence and
actor. Check: accept one suggestion; the decision log has the rule id.

**WF-29. Re-dispatch fails once the branch or directory exists. `[confirmed ORC-22]` **
`src/tasks.js:409-411` runs `git worktree add <dir> -b crew/<id>` with no reuse path, so
a retry after a crash reports "branch already exists". Fix: reuse the worktree, or
prune and recreate deliberately. Check: dispatch, kill, dispatch again; the second
starts.

**WF-30. Board T3 launch skips the preflight and version check the CLI enforces. `[confirmed ORC-23]` **
`spawnLaunch` calls `spawnHeadless` directly (`src/board/views.js:2829-2852`); `roostr
run` probes, preflights and version-checks first (`src/runner.js:757-798`). Fix: share
one preflight and surface its failure in the drawer. Check: an unreachable Mac fails in
the drawer, not in the worker log.

**WF-31. Board T3 capabilities run a synchronous 1.5 s child on every render. `[confirmed ORC-24]` **
`t3ProviderChoices` (`src/board/views.js:2530-2553`) calls `capabilities`, which
`execFileSync('opencode models', { timeout: 1500 })` per driver
(`src/t3.js:136-154`), uncached. Fix: reuse the `CACHE_TTL_MS` cache. Check: 20 redraws
with `opencode` delayed 1 s; only the first is slow.

**WF-32. Skill import caps `SKILL.md` but not the tree. `[confirmed ORC-25]` **
Only `SKILL.md` is limited to 8 KB (`src/skill-library.js:24`, `:380`);
`collectTree`/`applyImport` copy everything (`:252-292`, `:394-403`). Fix: cap files and
total bytes, record the total. Check: a 5,000-file fixture is refused with a reason.

**WF-33. The index is a snapshot; hash and path are trusted at spawn. `[confirmed ORC-26]` **
`loadIndex` trusts stored `dir`/hash (`src/skills-index.js:204-227`) and dispatch reads
the path straight out (`src/tasks.js:200-203`). An edited or deleted active revision is
used silently. Fix: stat and re-hash before attaching. Check: mutate an active
`SKILL.md`, dispatch, assert a mismatch warning.

**WF-34. Out-of-order status events are accepted on the direct path. `[confirmed ORC-30]` **
`processEvent` compares status only and stamps `since` from the event
(`src/daemon.js:126-138`); `reconcileFromTransitions` guards with `at`
(`:194-201`) but direct callers do not. Fix: compare `at` with `prev.lastEventAt`.
Check: feed `working@t2` then `blocked@t1`; status stays `working`.

**WF-35. Status events still write the legacy directory. `[confirmed ORC-31]` **
`scripts/status-event.js:15-17` hardcodes `~/.crew-board/transitions.jsonl`;
`state-dir` copies once (`src/state-dir.js:9-32`) and new writes keep splitting;
`src/analytics.js:390` reads the legacy path. Fix: resolve through `state-dir`. Check:
one event lands in `~/.roostr/transitions.jsonl` and analytics finds it.

**WF-36. Re-registering without `state` resurrects a terminal worker. `[confirmed ORC-29]` **
`normalizeRecord` defaults a missing state to `working` (`src/registry.js:194`). Fix:
keep the existing state when omitted. Check: register `done`, re-register with only an
id, assert `done`.

**WF-37. The runbook's first instruction is behind a default-off flag. `[confirmed ORC-14]` **
`docs/orchestration.md:9` says "Press `O`"; orchestration defaults to false
(`src/config.js:71`) and the board only flashes "gated for v0.3.0"
(`src/board/index.js:90-99`, `:917-919`). Fix: default it on for standalone, or name the
gate. Check: fresh `HOME`, launch, `O` opens the hub with no env var.

**WF-38. The daemon's ladder, wake queue and plan executor have no runtime caller. `[confirmed ORC-15]` **
`checkTimers`, `deliverWakes`, `evaluatePane`, `handleHygiene` and `executePlan` are
exported and exercised only by tests (`src/daemon.js:890-900`);
`scripts/status-event.js:87-101` calls `processEvent` and saves state, then stops.
Fix: run the tick from `roostrd` (or a plugin timer), or delete the dead half. Check: a
`blocked` pane crosses the nudge rung and produces one queued wake in a real run.

**WF-39. The worker template is pane-era, so a headless worker's report call has no id. `[confirmed ORC-32]` **
`templates/agents/worker.md:24` and `:26` call
`crew-board report --pane "$HERDR_PANE_ID"`, which is unset for a `tasks dispatch`
worker (no pane, and the prompt does not pass the run id). Fix: pass the run id into
`buildTaskPrompt` and have the template fall back from it to the pane id. Check: a
headless worker's report call resolves with `HERDR_PANE_ID` unset.

**WF-40. A plain checkout counts as a "worktree", which widens every cwd-scoped gate. `[confirmed ORC-16]` **
`isInsideWorktree` returns true for any `.git` directory or file
(`src/approve-policy.js:187-206`); reproduced on a plain `git init`. Both the policy
cwd scope (`:214`) and the suggestion source filter (`src/approval-suggestions.js:151`)
use it, and the docs say "worktree" (`docs/spawn-policy.md:16`). Fix: require `.git`
to be a file (a linked worktree), or rename the check and the doc. Check: a main
checkout and a linked worktree return false/true.

## Strengths that must not regress

1. **The approval object itself is sound.** Atomic 0600 writes, an append-only decision
   log, TTL expiry that becomes a denial rather than a silent yes, and a `403` for a
   token on `big-decision` (`src/approvals.js:112-149`, `:185-204`, `:296-300`). The
   Web path derives `authType` from the real credential rather than a body field
   (`dashboard/src/app.js:400-411`).
2. **The lock is real where it is used.** `withFileLock` is O_EXCL with pid liveness and
   staleness reclaim, and it is reentrant inside a process (`src/state.js:106-165`);
   `refreshHeadless` re-reads under the lock before merging instead of holding it across
   network calls (`src/runner.js:581-592`).
3. **Skill import is defensive.** Escaping symlinks, submodules, non-https URLs,
   traversal in the front-matter name and an over-8 KB body are all rejected, and only
   verified active revisions reach the index (`src/skill-library.js:250-292`,
   `:317-356`; `src/skills-index.js:97-134`).

## The single worst thing

**The approval gate is decorative, and three independent paths each break it on their
own.** WF-01 lets the agent under review approve itself; WF-03 means the plan was never
approved before dispatch anyway; WF-02 means the local operator cannot even see the
queue. Every other defect here is downstream of a gate that does not hold, and the
runbook's "no worker starts before approval" is true of none of them.

## The one check that proves a fix

On a fresh `HOME`, with a `tasks.json` that has two pending tasks and no approval field:
`roostr tasks dispatch --dry-run` must print two `blocked` rows and exit non-zero. Then
file a `big-decision` approval over the HTTP bridge, run `roostr approval decide <id>
--decision approved` **with no `--auth` flag**, and assert (a) the exit code is 0,
(b) the decision log records a non-`operator-passkey` authority, and (c) the board
`[A approvals]` shows the row from `~/.roostr/approvals.json` and `a` can decide a
second one. Write that as one test with an injected `spawnHeadless` asserting zero calls
before the approval and one after.

## Unknowns

- Whether real agents exit after `approval wait` on each harness is asserted nowhere;
  WF-05's fix and its "zero RAM" justification depend on a live run on opencode,
  claude and agy.
- Whether `t3 thread send` queues behind the current turn or clears
  `blockedOnThreadWait` promptly — and therefore whether the duplicate-approval path (WF-17)
  is real duplication or only a slow-path artefact —
  depends on T3 0.1.12 behaviour not in its docs.
- Whether `t3 thread start` tolerates extra positionals on the Mac. WF-07 is proven at
  the ssh layer; the observable failure is inferred from the CLI's single-task argv
  contract, not run.
- No live `roostrd`, dashboard or Mac link was running: socket, timer, passkey and
  remote behaviour were read and partly reproduced in-process, not exercised end to end.
- `docs/orchestration/tasks.json` is modified in the working tree; line numbers refer to
  it as it stands (single line).

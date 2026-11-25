# Roostr P2 rollout: finish, deploy, push policy, and token budget

Summary: Wave 2 of Roostr Standalone P2 is written and green but uncommitted. This grilling settles how it is finished, verified, deployed and kept off the public repo, and records that t3 becomes the first P3 package rather than joining P2. The final state is a verified local `main` with a live `roostrd` on OVH, a clean `verify.sh --public` gate, a smoke-tested approval round-trip, and no push until the operator says so.

## Terms

- **Wave 2**: the final two P2 work packages, the spawn drawer/advisor and the roostrd/herdr-demotion orchestrator. Avoid: phase 2, second batch.
- **roostrd**: the unified local control-plane daemon that owns the registry, RSS sampling, idle reaping and approval expiry. Avoid: the daemon, server.
- **public hygiene**: the `verify.sh --public` checks for machine paths and private project names in shipped files. Avoid: lint, formatting.
- **t3**: T3 Code, the local harness manager that runs provider threads with explicit model, option and worktree selection. Avoid: harness manager UI, t3 code app.
- **backend adapter**: a runner module that launches one execution harness behind the common spawn contract. Avoid: plugin, driver.
- **recommended effort**: the advisor effort pick from the task archetype and ledger evidence, shown with pass rate and cost so the operator can accept or override it. Avoid: auto effort, default effort.

## Why

Roostr started life as a Herdr plugin. The operator wants it to become a standalone TUI plus Web GUI orchestrating board: it must run headless workers, pick their tool, model and effort, and never depend on Herdr or its panes. P2 removes the pane path, gives approvals a first-class home, and puts a single control daemon in charge. The remaining risk is not design, it is finishing cleanly: two complete branches are sitting uncommitted, the public gate still warns on internal strings, and a merged daemon that is never deployed proves nothing.

## Locked decisions

### L1. The finished P2 commit stays local on OVH

Decision: keep P2 local like P1 and push only when the operator says so.

Rejected: pushing `main` immediately would make a large internal architecture change public before the operator sees the final diff. A separate review branch would add a second history line to maintain before the final diff has even been read. Pushing later is one command, so nothing is lost by waiting.

### L2. P2 is deployed on OVH once it verifies

Decision: after verification, install and enable the `roostrd` systemd unit, switch `roostr-publish.service` to the new path, and restart the dashboard service.

Rejected: code-only would leave a merged but dormant daemon, proving nothing in production even though P2 exists to replace the pane path. Installing the unit but leaving publish and the dashboard alone would leave a half migration. The deploy is confined to OVH and a unit plus one timer swap is easy to roll back, so verification-first is enough control.

### L3. The t3 harness-manager integration is P3, not P2

Decision: finish and merge P2 as written. The t3 backend adapter is the first P3 package, designed against the stable spawn contract.

Rejected: folding t3 into P2 would delay the merge, mix two scopes, and introduce a provider/model/option mapping plus a new server dependency before the current work is ever verified together. A throwaway spike would still be thrown away and would not carry the ledger plumbing. The runner contract already abstracts backends, so t3 slots in later without reshaping P2.

### L4. The public gate must be genuinely clean

Decision: clean every `verify.sh --public` WARN, then require both 0 failures and 0 warnings for the final commit.

Rejected: accepting WARNs satisfies the letter of "0 failures" but leaves private-path noise in the first public push. Cleaning shipped code only looks cheaper but leaves half the noise visible, which is exactly what the gate exists to catch. The warnings are also the to-do list for the standalone transition: strings that assume Herdr, a plugin install or a private host are the same assumptions being removed.

## Routine choices

- **Finish Wave 2 end-to-end**: commit both branches, merge to `main`, run the full suites and `verify.sh`, record outcomes, clean up, and make the final commit. The work is green and reported; the real remaining risk is drift in uncommitted worktrees.
- **Relay waits until after deploy**: read the inbox, handle nova's webhook task and report P2 to roman only once P2 is fully deployed and smoke-tested, so the report carries real evidence. Reopen if mail becomes urgent or the deploy slips.
- **Token and model policy**: any further helper runs on `deepseek-v4.1-flash-uncensored-fast:free` at low effort, with `deepseek-v4.1-flash` at low as the 429 fallback. The recommendation, not a hard floor, decides when higher effort is worth it: effort comes from the task archetype plus the ledger, with rationale, first-try pass rate and average cost shown next to the pick. The free fallback covers a 429 only, not a quality miss.
- **Deploy proof**: after deploy, run a live end-to-end smoke where one headless worker registers, heartbeats, requests an approval, is approved, resumes and finishes, then is cleaned up. The operator tests it in t3 afterwards, so the automatic smoke stays OVH-only and never depends on t3.
- **Identity swap**: rename this pane and session to `roosty-seek` and close the idle old lead pane `wW:p1` once the handoff is recorded, instead of leaving a stale agent looking live.

## Verified facts

- Both Wave 2 packages are complete in their worktrees with reports (`pkg-p2-spawn-drawer-and-advisor.md`, `pkg-p2-herdr-demotion-and-orchestrator.md`) and uncommitted changes.
- Targeted suites pass: `148 + 35` dashboard tests on martin, `56 + 35` dashboard tests on enrique, 0 failures.
- `main` is at `0dc532b`, local only, 12 commits ahead of `origin/main` (`5f157c7`). Nothing from P1/P2 has been pushed.
- `HELP-ARGON.md`, `AGENT-PROMPT.md` and `roostr-p2-standalone-bundle/` are already removed; `docs/orchestration/reference-code/` still exists and must go before the final commit.
- The `deepseek-v4.1-flash-uncensored-fast` endpoint returns 429 with no credits and 200 with the `:free` suffix, and the free alias is now registered in the OpenCode config.
- t3 0.1.12 is installed and serving on OVH. `t3 thread start` accepts `--provider`, `--model`, `--option`, `--worktree`, `--branch`, `--wait` and `--json`; `--wait` exits 2 when the agent waits for an answer, which matches the approval handoff.
- P2's locked architecture is already written in `docs/orchestration-plan.md`: `src/roostrd.js` socket, optional Herdr viewer adapter, web approvals, and the `src/board/*` split.

## Risks

- The two Wave 2 branches are uncommitted; a crash or a careless worktree removal loses both.
- Both branches touch `dashboard/src/app.js`; the merge must be tested together, not just per branch.
- Pushing before the WARN cleanup publishes machine paths and private project names.
- `roostrd` is a single writer; a second instance or a wrong socket mode can corrupt state or block clients.
- The free alias can rate-limit, which is why the paid low fallback exists.
- Switching `roostr-publish.service` can break the timer if the unit or its paths are wrong; the dashboard restart must be health-checked.
- Approvals hibernate and resume sessions; a failed resume could strand a real worker, so the smoke has to prove the full round-trip.

## Deferred

- **t3 backend adapter design** (provider/model/option mapping, cost and outcome attribution, server-dependency handling) is deferred to P3; reopen when P2 is deployed and the first P3 brief is written.
- **Relay work** is deferred until after deploy and smoke; reopen if nova or roman needs an answer sooner.
- **Visual artifact** was never requested during the grill, so none was drawn or exported.

## Open threads

None. Every thread ended in a decision: the t3 question became L3, the standalone-transition answer became L4, and the effort answer became the recommendation policy above.

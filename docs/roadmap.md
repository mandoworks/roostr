# Roadmap

As of 2026-12-05 (`f137853`). This page states what ships now, what is in the unreleased
train, and what is still open. It replaces the 2026-11-07 matrix, which still called the
web dashboard, empirical routing, reviewer dispatch and the T3 backend future work after
all four had shipped. Evidence is the code named on each line and `CHANGELOG.md`.

Wiki pages with the detail: [routing](wiki/routing.md), [approvals](wiki/approvals.md),
[T3 integration](wiki/t3.md), [managed library](wiki/managed-library.md),
[architecture](wiki/architecture.md).

## Shipped

The released tag is `v0.2.0` (`herdr-plugin.toml`). Everything below is in the tree and
has tests; the unreleased P1 to P3 train is described in `CHANGELOG.md`.

| Capability | State | Where |
|---|---|---|
| Headless worker runner, detached with captured logs | shipped | `src/runner.js`, `roostr run` |
| Persistent registry, heartbeats, token auth, closed-session log | shipped | `src/registry.js` |
| `roostrd` control plane: memory sampling, reconcile, approval expiry, idle reap | shipped | `src/roostrd.js`, `roostr daemon` |
| Git-worktree task dispatch with `owns` and `verify.sh` gates | shipped | `src/tasks.js` |
| Empirical routing (`roostr route`, recommendation, Beta posteriors) | shipped | `src/router.js`, `src/model-stats.js`, `src/advisor.js` |
| Per-tool capability matrix and effort validation | shipped | `src/tools/capabilities.js` |
| Approvals, routine policy, allowlist suggestions, hibernation and resume | shipped | `src/approvals.js`, `src/approve-policy.js`, `src/approval-suggestions.js` |
| Reviewer dispatch and the review label | shipped as the accept/reject stage and a reviewer role template | `src/tasks.js:913`, `src/templates.js:10` |
| T3 backend: one thread per task, detach, send-resume, native questions | shipped | `src/t3.js`, `src/board` T3 rows in `src/t3board.js` |
| T3 remote Mac over SSH, MCP transport next | shipped | `src/t3remote.js`, `src/t3mcp.js` |
| Private passkey control dashboard and public leaderboard | shipped | `dashboard/`, `web/` |
| Managed skill and workflow library with hash and trust states | shipped | `src/managed-library.js`, `src/skill-library.js`, `src/workflow-library.js` |
| Signed lifecycle webhooks | shipped | `src/webhooks.js` |
| Wiki scaffolding and lint gate | shipped | `src/wiki.js`, `roostr wiki`, `verify.sh` step 3 |
| Optional Herdr viewer | shipped | `src/viewers/herdr.js`, `roostr attach --herdr` |

The 2026-11-07 roadmap listed four "future" items that are now in the table above:
the web dashboard, adaptive model routing, automated reviewer dispatch, and the T3
backend. Cross-host Herdr federation is the only old roadmap item with no shipped
equivalent, and it is not planned; see below.

## Unreleased train

`CHANGELOG.md` records three unreleased batches already in the tree:

- P1: standalone and headless by default, registry, runner, governor, state directory,
  multi-tab board.
- P2: `roostrd`, Herdr demotion, self-driving dispatch, spawn drawer and empirical
  recommendations, web approvals.
- P3: T3 backend, T3 picker and questions, thread retention, signed lifecycle webhooks.

Treat the top of `CHANGELOG.md` as the release note to write when the next tag is cut.

## Open

These are still open in the code or in the audit, not shipped claims.

- **Route application in dispatch.** `roostr route` ships as a decision engine, but
  `roostr tasks dispatch` and `roostr run` still take explicit pins or flags and do not
  call it. The recommendation column is display only. See [routing](wiki/routing.md).
- **Provider fallback per task.** A single provider drop killed all four workers on
  2026-12-05. The `fallbacks` field exists but dispatch does not use it
  (audit finding 16).
- **Reconcile correctness.** `ram.processTable()` can resolve empty under load, after
  which reconcile marks live workers `failed`; `roostr wait --any` also scoped too
  broadly (audit findings 14 and 15, task `wu-reconcile-ps`).
- **Two-axis reviewer skill.** The review label ships; the adapted `code-review` skill
  that runs Standards and Spec axes in separate fresh workers is still pending
  (audit finding 7).
- **Memory wiring.** Dispatch does not recall MuseSight memories or retain an outcome
  (audit finding 4, task `wu-memory-wiring`).
- **Wiki keeper.** `roostr wiki init` and `roostr wiki lint` ship; the post-merge keeper
  worker does not (task `wu-wiki-keeper`).
- **Retro loop.** Ledger and evidence record failures, but nothing turns them into a
  steering or check change (audit finding 11).
- **Skill tag precision.** Auto-attach has given a CLI task an irrelevant UI skill
  (audit finding 18).
- **Ledger label coverage.** Outcome recording is still partly manual, so the router
  learns from a subset of runs (see `docs/history/OPUS-SAYS.md` for the original
  diagnosis).

## Not planned

- **Cross-host Herdr federation.** Herdr is an optional viewer, not the runtime. Cross-host
  work runs through T3 and the remote Mac adapter instead. Reopen only if a viewer-level
  fleet view is asked for again.

## Updating this page

Move an item out of "Open" only when the code and a test both exist. Date the change and
cite the commit or task id. `CHANGELOG.md` owns release-level history; this page owns the
short current picture.

# Lessons

As of 2026-12-05 (`f137853`). Recurring problems pulled from
`docs/orchestration/reports/`, newest evidence first. Read this before repeating a repair;
each line cites the report it came from.

Only problems that appeared more than once are here. A one-off belongs in its report.

## A fresh worktree is not a finished checkout

The dashboard and web dependency folders (`node_modules` under each) do not exist in a new
worktree. Unit tests that import a dashboard dependency then fail, and the failure looks
like a regression in the package under test.

Do: link or install the two `node_modules` before judging a test run, or run the suite in a
checkout that has them. Say "environment gap" only after proving it.

Seen in [pkg-ledger-hygiene](../orchestration/reports/pkg-ledger-hygiene.md),
[pkg-orchestrator-model](../orchestration/reports/pkg-orchestrator-model.md),
[pkg-roostr-wait](../orchestration/reports/pkg-roostr-wait.md) and
wu-wiki-cli.

## Load-sensitive flakes train agents to ignore red

A cross-process or timing assertion passes alone and fails under a full suite on a loaded
machine. Retrying hides it and teaches the next agent that red is noise.

Do: remove the wall-clock race or measure on a monotonic clock, then run the full suite
several times. Never call a flake "pre-existing" as a reason to ship.

Seen in wu-flaky-approval,
wu-wiki-cli and
[pkg-orchestrator-model](../orchestration/reports/pkg-orchestrator-model.md).

## Mocks can make a dead integration look green

The approval-to-grill bridge had mocked tests that passed while every live call returned
401 or 422, the fallback URL did not exist and the return path was missing. Four breaks hid
behind a green dashboard suite.

Do: one live round-trip per external contract, or a contract test that asserts the real
request shape and auth. Mock the transport, not the contract.

Seen in [roostr-chicken-grill-analysis](../orchestration/reports/roostr-chicken-grill-analysis.md)
and its fix in [pkg-p3-grill-contract-fix](../orchestration/reports/pkg-p3-grill-contract-fix.md).

## Tests can write to real state

Dispatch tests wrote 655 fixture rows to the real orchestration ledger on every verify run.
The evidence file became mostly test pollution, so every pass rate the board showed was
noise.

Do: a test bootstrap that moves `HOME` and every state path into a temp dir, plus a hard
guard on the default path under `node:test`. Prove the guard trips.

Seen in [pkg-ledger-hygiene](../orchestration/reports/pkg-ledger-hygiene.md).

## Herdr assumptions survive the move to standalone

After the runtime moved to detached headless workers, UI code still called Herdr to rename
panes, edit tasks and read backups. On a headless row that either errored or silently did
nothing. Language stayed pane-first long after the row was a worker.

Do: gate every viewer call behind a capability probe, never require `HERDR_ENV`, and use
worker language on worker surfaces. Herdr is an optional viewer.

Seen in [pkg-tui-audit](../orchestration/reports/pkg-tui-audit.md),
[pkg-tui-minimal](../orchestration/reports/pkg-tui-minimal.md) and
[pkg-p5-worker-first-tui](../orchestration/reports/pkg-p5-worker-first-tui.md).

## Docs and skill text drift silently

The roadmap kept calling shipped features future work. The skill kept examples for kinds
that no longer existed. Two copies of the same `SKILL.md` were edited by hand in different
places.

Do: one home per fact, dated claims, and a lint or sync step that fails on drift. If a
page disagrees with the code, fix the page and say when.

Seen in [pkg-skill-docs](../orchestration/reports/pkg-skill-docs.md),
[pkg-skill-sync](../orchestration/reports/pkg-skill-sync.md) and the 2026-11-07 roadmap
replaced by [../roadmap.md](../roadmap.md).

## Two writers or two copies produce disagreement

Lockless read-modify-write lost fields in `registry.json`. A retention count and its fold
rows were computed by two statements and could diverge. A skill existed in two repos and
each claimed to be canonical.

Do: one writer per file, one statement or transaction per invariant, and one source of
truth per concept. Every other copy is derived and says so.

Seen in [pkg-p2-state-lock-and-hygiene](../orchestration/reports/pkg-p2-state-lock-and-hygiene.md),
[pkg-p5-fold-race](../orchestration/reports/pkg-p5-fold-race.md),
wu-flaky-approval and
[pkg-skill-sync](../orchestration/reports/pkg-skill-sync.md).

## Destructive or authorizing actions need an explicit target

A restore button on a backup row restored the newest version instead of that row, with
`--yes` and no confirmation. An approval panel let one click decide a big decision and
another one widen the auto-approval policy.

Do: name the exact target in the action, confirm before the write, and keep authorizing
actions distinct from browsing actions. A default must not grant authority.

Seen in [pkg-ui-dash-audit](../orchestration/reports/pkg-ui-dash-audit.md) and
[pkg-p6-approval-integrity](../orchestration/reports/pkg-p6-approval-integrity.md).

## Adding a lesson

Add a lesson only when the same failure appears in at least two reports. Cite every report
it came from, keep it to one screen, and delete it when the check that prevents it lands.

# Routing and empirical model selection

As of 2026-12-05 (`f137853`). Read this before changing `src/router.js`,
`src/model-stats.js`, `src/advisor.js` or the routing fields in a task file.

The decision engine ships. Applying its answer automatically at dispatch does not; see
[What is not wired](#what-is-not-wired). That gap is why a task row or a CLI flag still
wins over the router.

## What ships

- `roostr route "<task>" [--kind <kind>] [--owns <p1,p2>] [--explain] [--json]` returns
  one decision: tool, model, effort, ranked skills, confidence, reasons, candidates,
  exploration flags and policy version (`src/router.js`).
- `roostr recommend` is the older entry point and a thin wrapper over the same evidence
  (`src/advisor.js:207`). `roostr tasks` shows the recommendation per row but does not
  apply it (`src/tasks.js:346`).
- `src/evidence.js` yields canonical run rows. `src/model-stats.js` reads and writes
  per tuple stats, tier and kind pins, the disabled list and provider health.
- `src/tools/capabilities.js` filters arms to what a tool can actually pass. An arm whose
  tool cannot take an effort is recorded as `n/a`, not as the requested level.
- `src/pricing.js` supplies the cost used in the score. `src/summary.js` and
  `src/analytics.js` are read views over the same evidence.

## How a decision is made

1. **Kind detection** scores the task text against the archetypes and breaks ties by
   severity: `complex > tests > feature > tooling > review > docs` (`src/router.js:28`).
   Exact kind matches are required when reading stats.
2. **Arm space** is `(tool, model, effort)`, filtered by installed tools, the disabled
   list, the capability matrix and explicit pins.
3. **Score** is a Thompson sample from a Beta posterior on first-try pass, minus a cost
   term and a duration term. First-try pass means pass with `rework === 0`.
4. **Backoff** is hierarchical: `(kind, tool, model, effort)` then `(tool, model, effort)`
   then `(kind, effort)` then the configured default arm, which carries a small
   pseudo-count prior.
5. **Exploration guardrails** cap exploration at 10 percent, block it on `complex` unless
   asked, never exceed the cost ceiling, and never drop more than one effort step below
   the default. The decision records `explored` and `propensity`.
6. **Skills** are ranked separately by `src/skills-recommend.js` and attached as prompt
   pointers, not copied into the prompt. See [managed-library.md](managed-library.md).

## Where the evidence comes from

The ledger is the primary source: spawn rows joined to outcome rows by `runId`
(`src/ledger.js`, `src/evidence.js`). `summary.json` is a pre-aggregated fallback for an
empty ledger. Task text and prompts never enter the stats; only kind, tool, model,
effort, result, rework, cost, tokens and duration.

As of 2026-12-08 each outcome row has a level: L0 the worker exited, L1 verify ran, L2 a
reviewer accepted or rejected, L3 the merged work survived (nothing writes L3 yet). The
highest level decides a run; rows without a label are read from their stage. Each dispatch
is one attempt with its own run, and rework is scored on the rejected attempt only (it
replaces a task-wide count that landed on the last model).
An L2 pass stacks only on an L1 pass of the same run and task id at the exact commit now
at the branch tip, so a model is never credited for work verify did not see.
As of 2026-12-08 (gf-writer) a successful exit leaves the task in `review`; only that L2
accept makes it `done` (`src/roostrd.js`).

A model id must be canonical. The same model under two names splits its evidence, so
`provider/model[:variant]` is the key and aliases belong in config.

## What is not wired

- `roostr tasks dispatch` does not call `route()`. It uses the task row's `tool`,
  `model` and `effort`, or defaults the tool through
  `capabilities.preferToolForModel('opencode', model)` (`src/tasks.js:632`). The
  recommendation column is display only.
- `roostr run` does not route either. It runs the flags it was given.
- The `fallbacks` field exists on task rows but dispatch does not use it. A provider drop
  still fails the whole wave (audit finding 16).
- Outcome labels are still partly manual, so the posterior sees a subset of runs.

## Design records

- [Public routing contract](../orchestration/public-routing-contract.md): what may leave a
  machine for the public leaderboard.
- [Model policy](../orchestration/model-policy.md): tiers, effort and disable rules.
- [Routing v2 tasks](../orchestration/routing-v2-tasks.json): the executable package list.
- [Historical routing audit](../history/OPUS-SAYS.md): the 2026-11-26 diagnosis, including
  the target design and the reason dispatch truth mattered.

## Updating this page

If dispatch starts applying the route, remove the matching lines from
[What is not wired](#what-is-not-wired), date the change and cite the commit.

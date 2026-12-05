# Workflow upgrade: per-repo wikis, one skills source, memory wired into dispatch

Design settled via Chicken-Grill session `grl_063e517edb55` (rounds 1–2, 6 decisions, 2026-12-05).
Companion grill: `grl_04b526058cdb` (roostr ↔ PioRelay ↔ muse-chat control center).

## Summary

roostr is the one thing every coding worker passes through, so it becomes the place that
makes knowledge use structural instead of voluntary:

1. **Every repo gets a wiki** at `docs/wiki/` (index + one page per subsystem, decision,
   runbook or recurring problem). `roostr wiki init` scaffolds it and an `AGENTS.md`
   pointer in any repo; `roostr wiki lint` is a deterministic gate in `verify.sh`; after a
   task batch merges, the orchestrator dispatches one cheap **wiki keeper** worker scoped to
   the merged diff.
2. **`mandoworks/skills` is the single source of truth for skills.** roostr's managed
   library stays the hash/verify/trust layer over it, never a second editor. The other five
   skill locations get migrated and archived.
3. **Four or five mattpocock/skills ideas are adapted as roostr-native skills**
   (writing-for-agents, two-axis code review, retro, wiki keeper, domain modeling), routed
   through roostr dispatch instead of Claude-only subagents and GitHub issues.
4. **Memory has three tiers**: wiki (per-repo, code-cited), MuseSight (cross-repo episodic
   and preferences; roostr recalls into each worker brief and retains a short outcome at
   completion, fail-soft), `~/memory` (user-level facts only).

The audit that motivated this lives at [`docs/wiki/audit-2026-12-05.md`](wiki/audit-2026-12-05.md);
the executable plan is [`docs/orchestration/workflow-upgrade-tasks.json`](orchestration/workflow-upgrade-tasks.json).

## Terms

- **wiki**: a folder of interlinked, dated markdown pages with an `index.md`, written for
  the next agent session. One page per thing. *Avoid:* docs dump, notes folder.
- **wiki keeper**: a roostr worker dispatched after a merge to update one repo's wiki
  pages from the merged diff, scoped to the touched paths. *Avoid:* doc bot.
- **skills SSOT**: the one git repo whose `SKILL.md` files are the edited originals
  (`mandoworks/skills`). Harness folders and managed-library revisions are derived.
  *Avoid:* "the skills folder".
- **trust layer**: roostr's managed library (`src/managed-library.js`): import, hash,
  diff, verify, trust. It never edits skill text. *Avoid:* skill store.
- **MuseSight**: the private-network, Hindsight-based memory service (`mandoworks/musesight`) with
  retain/recall/reflect over banks. *Avoid:* memory db.
- **audit finding**: one gap or polish item with severity, evidence path and a disposition
  (task id or won't-fix). *Avoid:* todo.
- **steering file**: always-loaded guidance (AGENTS.md, CLAUDE.md, a skill description).
  Every word costs context on every turn.

## Why (in the user's words)

> "every repo should use the wiki, can it be integrated to roostr instructions for the
> orchestrator to send a worker and maybe have a script to keep the wiki updated? we need a
> wiki for roostr and for each other repo we work on right?"

> "we have a Mando-skills or something along those lines, we really need to consolidate and
> improve how we use skills also we use musesight for memory maybe it can be integrated as
> well"

The workflow is moving from Herdr panes to T3 threads. The code moved; the steering layer
(skills, docs, memory habits) did not. Agents re-derive context every session because
nothing tells them where it lives, and MuseSight's own `FABLE.md` §E names the same
problem: memory use is voluntary, so it is inconsistent.

## Settled decisions

| # | Decision | Ruling | Rejected, and why it lost |
|---|---|---|---|
| wiki_home | Where the wiki lives | `docs/wiki/` in each repo, starting with roostr; roostr scaffolds and maintains it everywhere it dispatches | **Separate knowledge repo**: pages drift from code when commits live elsewhere. **Repo + private ops wiki**: two indexes; deferred (see Deferred) |
| mp_adoption | How to adopt mattpocock/skills | Adapt 4–5 as roostr-native skills, MIT credit | **Vendor raw**: skills assume a GitHub tracker and sibling skills, and their subagents bypass roostr routing/cost. **Conventions only**: loses code-review and retro, the real gains |
| audit_scope | Audit reach | roostr + the skills layer + MuseSight integration (user's free text) | **roostr only**: misses the Herdr-era skills. **Whole ecosystem**: too long to act on in one pass |
| skills_ssot | Skills source of truth | `mandoworks/skills` + roostr trust layer | **pio-skills**: claims SSOT but unwired and stale since 2026-11-14; rewiring 5 machines. **roostr library as SSOT**: makes roostr a hard dependency for editing a skill and for non-roostr harnesses |
| wiki_upkeep | How wikis stay current | `roostr wiki init/lint` + post-merge keeper | **Nightly sweep**: up to a day stale, keeper reverse-engineers intent from git log. **Every worker edits the wiki**: parallel collisions on `index.md`, briefs bloat |
| memory_split | Wiki vs MuseSight vs ~/memory | Three tiers; roostr recalls at dispatch, retains at completion, fail-soft | **Wiki only**: leaves the adoption problem open. **MuseSight indexes the wiki**: two copies of each fact that can disagree |

Companion rulings from `grl_04b526058cdb` that constrain this design: orchestrators approve
their workers, the human approves orchestrators; tasks reach orchestrators over PioRelay and
orchestrators spawn roostr workers.

## Routine choices (made by the agent, reopen if wrong)

- Wiki page shape: `index.md` grouped by category with one-line summaries; every claim
  dated and citing a path or commit ("write history, not the present", from chief-of-staff).
- Wiki style guide = adapted `writing-for-agents` (context pointers, two loads, one home per
  fact).
- Keeper model: whatever `roostr recommend --kind docs` ranks cheapest passing; start at a
  free/low tier, effort low.
- Keeper is skipped when the merged diff touches only tests, lockfiles or `docs/wiki/`.
- Recall budget in briefs: at most 5 memories, ≤ 1,200 chars total; retain summary ≤ 600
  chars, only on `done` or `blocked`, bank = repo name.
- Skill description budget: ≤ 300 chars each, enforced by `scripts/skill-checker.js`; total
  always-loaded budget reported.
- The adapted skills are: `writing-for-agents`, `code-review` (two-axis, replaces the Herdr
  one), `retro`, `wiki-keeper` (chief-of-staff's wiki half), `domain-modeling`.
- roostr's in-repo `skills/roostr/SKILL.md` becomes a copy synced *from* `mandoworks/skills`,
  not edited in place.

## Verified facts from code (2026-12-05, HEAD `0044f39`)

- `src/tasks.js:320-328` builds the worker prompt from brief/report pointers plus one
  skills pointer line per recommended skill. This is where the wiki pointer and recall
  block go.
- `src/tasks.js:444-464` computes touched paths from merge-base: the keeper's scope input.
- Task rows carry `id, title, kind, status, tool, model, effort, brief, report, owns,
  depends_on` (`docs/orchestration/routing-v2-tasks.json`).
- `~/.claude/skills` is 44 symlinks into `~/workspace/skills-repo` (`mandoworks/skills`,
  54 skills). Descriptions total 18,029 chars (~4.5k tokens every session). 9 skills
  mention Herdr; `code-review`, `model-routing`, `ram-cleanup` still dispatch to Herdr panes.
- Skill copies also in `~/pio-skills`, `~/workspace/custom-skills`, `~/workspace/skills`,
  `~/musesight-skill-dist`; `skills/roostr/SKILL.md` differs from `skills-repo/roostr/SKILL.md`.
- No `AGENTS.md`/`CLAUDE.md` in roostr. Test suite: 1,133/1,134 pass; the failure is a
  load-dependent flake (passes 3/3 alone).
- MuseSight exposes retain/recall/reflect (`musesight/README.md`), with a helper skill at
  `musesight/skills/musesight/`.

## Systemic risks

- **MuseSight in the dispatch path.** A MuseSight outage must never block a worker: recall has
  a 2 s timeout and degrades to "no memories"; retain is fire-and-forget to a local spool.
- **Memory pollution.** Auto-retain at every completion can flood banks. Mitigation: short
  summaries, only `done`/`blocked`, and a retain-rate metric per model in analytics.
- **Two writers on the skills repo.** `skills_manager.py` (Python) and roostr (Node) must
  not both edit files; roostr only reads and imports.
- **Keeper cost creep.** One worker per merged batch. Mitigation: skip rules above and a
  per-day cap in config.
- **Public hygiene.** roostr's wiki is subject to `verify.sh --public`; machine names and
  private runbooks cannot live there.

## Deferred (with reopen conditions)

- **Private ops wiki** for machine names and cross-repo runbooks: reopen when the first
  page is refused by `verify.sh --public`.
- **Wiki search across repos via MuseSight**: reopen if agents repeatedly miss a fact that
  lives in another repo's wiki.
- **Upstream re-sync of adapted mattpocock skills**: reopen at the next upstream release
  touching writing-for-agents or code-review.

## Open threads

- Whether `skills_manager.py sync` should also push into roostr's managed library, or roostr
  pulls via the existing auto-pull timer (`scripts/auto-pull.sh`).
- Bank naming in MuseSight per repo vs per orchestrator.
- Exact retirement date for `mandoworks/pio-skills`; needs a check that no Mac or OVH job
  still reads it.

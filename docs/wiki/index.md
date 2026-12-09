# roostr wiki

Start here. One page per thing; every claim is dated and cites a path or commit. If a page
disagrees with the code, the code wins: fix the page and say when you did.

As of 2026-12-05 (`823f84d`). Rules for writing pages: [conventions.md](conventions.md).

## Orientation

- [architecture.md](architecture.md): every `src/` module grouped by subsystem, what it
  owns, and which daemon is canonical. Read before touching a module you have not touched
  before.
- [decisions.md](decisions.md): the design docs and grill sessions that settled how roostr
  works, newest first. Check before proposing a change of direction.
- [../roadmap.md](../roadmap.md): what ships now, what is in the unreleased train, and what
  is still open. Read before promising a feature.
- [conventions.md](conventions.md): how to write and maintain a page here.

## Subsystems

- [routing.md](routing.md): kind detection, the arm space, Beta posteriors, pins and what
  dispatch still does not apply. Read before changing a routing field.
- [approvals.md](approvals.md): the approval object, hibernation and resume, routine policy
  and the authority split. Read before letting a worker act alone.
- [t3.md](t3.md): one thread per task, detach, native questions, retention and the remote
  Mac transports. Read before dispatching `kind: "t3"`.
- [managed-library.md](managed-library.md): the hash, review and trust layer over skills and
  workflows, and why roostr is not the editor. Read before importing or verifying.
- [memory.md](memory.md): optional MuseSight recall and retain in dispatch, the repo wiki
  pointer, and why an unreachable server changes nothing. Read before touching dispatch
  memory.
- [workers.md](workers.md): worker liveness, the failed-`ps` guard, the host capacity gate, dispatch owner
  resolution, `wait --any` scoping and the daemon single-instance lock. Read before
  changing reconcile.
- [wiki.md](wiki.md): `roostr wiki init` and `roostr wiki lint`, and the post-merge keeper
  that maintains these pages. Read before changing wiki tooling or the keeper.

## Health


## Recurring problems

- [lessons.md](lessons.md): failures that happened more than once, each citing the report
  it came from. Read before repeating a repair.

## Runbooks

- Worker workflow: `skills/roostr/SKILL.md` (canonical runbook, synced from the skills repo).
- Mac T3 link: `docs/orchestration/t3-mac-link-runbook.md`.
- Full CLI reference: `docs/reference.md`.

## History

Point-in-time records, kept for context, never current instructions.

- [PLAN](../history/PLAN.md): 2026-11-18 leaderboard implementation plan, superseded by
  `web/server.js`.
- [FABLE](../history/FABLE.md): 2026-11 review brief from the Herdr-plugin era.
- [OPUS-SAYS](../history/OPUS-SAYS.md): 2026-11-26 routing audit and target design.

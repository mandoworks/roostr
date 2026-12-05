# roostr wiki

Start here. One page per thing; every claim is dated and cites a path or commit. If a page
disagrees with the code, the code wins: fix the page and say when you did.

Rules for writing pages: [conventions.md](conventions.md).

## Orientation

- [architecture.md](architecture.md): every `src/` module grouped by subsystem, with what it
  owns. Read before touching anything you have not touched before.
- [decisions.md](decisions.md): the design docs and grill sessions that settled how roostr
  works, newest first. Check before proposing a change of direction.

## Health

- [audit-2026-12-05.md](audit-2026-12-05.md): what is missing or needs polish, ranked, each
  finding mapped to a task in `docs/orchestration/workflow-upgrade-tasks.json`.

## Runbooks

- Worker workflow: `skills/roostr/SKILL.md` (canonical runbook, synced from the skills repo).
- Mac T3 link: `docs/orchestration/t3-mac-link-runbook.md`.
- Full CLI reference: `docs/reference.md`.

## Not yet written (wiki keeper fills these as work lands)

- Routing and empirical model selection (`src/router.js`, `src/model-stats.js`, `src/advisor.js`).
- Approvals and the orchestrator/worker approval split.
- T3 integration (`src/t3*.js`), now the primary orchestration surface.
- Managed library: skills and workflows trust model.

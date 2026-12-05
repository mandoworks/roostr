# Wiki conventions

Adapted from mattpocock/skills `writing-for-agents` and `chief-of-staff` (MIT). Written
2026-12-05, design: [../workflow-upgrade-design.md](../workflow-upgrade-design.md).

## Shape

- `index.md` lists every page with a link and one line saying **when to read it**, grouped
  by category. A page missing from the index does not exist for the next agent.
- One page covers one thing: a subsystem, a decision, a runbook, a recurring problem.
  Split a page when it covers two.
- Link related pages to each other. Link to code by path (`src/tasks.js:320`), not by
  pasting it.

## Writing history, not the present

- Date every claim that can go stale: "As of 2026-12-05 (`0044f39`), dispatch builds the
  prompt in `src/tasks.js:320`." A dated claim tells the reader how far to trust it.
- When something changes, add the new state with its date and keep one line saying what it
  replaced. Do not silently overwrite.
- One home per fact. Everywhere else links to it.

## Pointers (the one line that decides if a page gets read)

- Front-load the trigger: "Read before changing approvals" beats "Approvals overview".
- One trigger per distinct case; do not list synonyms.
- Anything always loaded (AGENTS.md, skill descriptions) costs context every turn. Keep it
  to pointers; depth goes in pages.

## What does not belong here

- Machine names, private hosts, personal names, secrets: this repo is checked by
  `./verify.sh --public`. Those go in the private ops notes.
- Task-by-task progress logs: those are `docs/orchestration/reports/`.
- Anything the code or `git log` already states plainly.

## Upkeep

- `roostr wiki lint` (planned, task `wu-wiki-cli`) checks dead links, pages citing deleted
  paths and pages missing from the index.
- After a task batch merges, the orchestrator dispatches a wiki keeper scoped to the merged
  diff (planned, task `wu-wiki-keeper`).

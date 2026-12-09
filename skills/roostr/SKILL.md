---
name: roostr
description: Use whenever planning, dispatching, supervising, approving, verifying, or merging coding workers with roostr, routing tasks, or checking metrics.
tags: [orchestration, workers, routing, worktrees, tasks]
---

# Roostr Orchestration Runbook

Headless worker orchestration. `roostr` supersedes `crew-board`; state lives in `~/.roostr/`. No Herdr is needed (`roostr attach --herdr` is an optional viewer). Read `references/schemas-and-config.md` for `.roostr.toml`, `tasks.json`, brief and report templates, every command, T3 and sharing.

## Traps

1. **Who holds which gate**: plan approval and `big-decision` approvals belong to the human; an agent only files the request. After approval the orchestrator runs `tasks verify`, `accept`, `reject` and `merge` itself, without asking again. Workers (`ROOSTR_WORKER`) are refused all of these.
2. **One writer**: `roostrd` owns the registry and approvals. Never hand-edit `~/.roostr/*.json`.
3. **No forged outcomes**: never run `roostr outcome` for a dispatched task; the gate commands record it. Unreported metrics stay `?`.
4. **Token discipline**: keep the orchestrator under 20% of batch tokens and 30% context. Do not spawn for a single-file fix under 30 lines. Dispatch brief paths, not pasted briefs.
5. **Worktrees**: workers stay in `.worktrees/<id>` (branch `crew/<id>`) and never push or merge. List `node_modules`, `.venv` or `.env` in `[worktree].symlink`.
6. **T3**: a T3 worker's truth is its thread, not the CLI pid.

## Preconditions

- Register once with a unique name: `roostr registry register --id <name> --role orchestrator --cwd "$PWD"`.
- `roostr daemon status` (start with `roostr daemon ensure`). Dashboard: `/agents/control/`.

## 1. Plan

1. When scope is open, interview first (`chicken-grill` or `grill-with-ui`).
2. Evidence, advisory only: `roostr summary`, `roostr recommend "<task>" --kind <kind>`, `roostr route "<task>" --kind <kind>`.
3. Write the plan, `docs/orchestration/tasks.json` (or `<name>-tasks.json`) and one brief per task. Each task needs `owns`, `depends_on`, and a `verify` command unless the repo has `./verify.sh`. Put every file a change can break in `owns`, tests included.
4. Check with `roostr tasks`.
5. **The human approves.** `roostr tasks approve --request` files a dashboard approval and a push; wait with `roostr approval wait <id>`. A person may instead run `roostr tasks approve` in a terminal. Never approve for them. Editing a plan field or brief voids approval.

## 2. Dispatch

- `roostr tasks dispatch --dry-run`, then `roostr tasks dispatch --owner "<orchestrator>"`.
- `roostr run --kind <tool> --task "<text>"` is for one-off probes, never planned tasks.
- Board label: `roostr report --pane <id> --role worker --task "<task>"`.

## 3. Wait and approvals

- `roostr wait --owner "<orchestrator>" --any --json` in the background.
- Inspect: `roostr board`, `roostr --json --all`, `roostr run logs <id>`, `roostr attach <id>`.
- Routine decisions are cleared by the human's policy. Run `roostr approval decide ... --auth token --role resident-operator` only if the human issued you that token; otherwise surface the request.
- Big decisions, plans and non-`ovh` hosts: only the human, in the dashboard.

## 4. Gate

1. A worker that exits cleanly leaves its task in `review`, not `done`; dependants wait for `accept`. Run `roostr tasks verify <id>`: the work must be committed, the diff must stay inside `owns`, then the check must pass.
2. Read the report and the full diff (`git diff <base>...crew/<id>`). Passing tests are not enough: check that the tests prove what the brief asked.
3. Changes to authority, approvals, secrets, merging or deletion get a second-model review from another model family.
4. `roostr tasks accept <id> [--rework N] [--note "<text>"]` needs a passing verify of the current run at the branch's current commit.
5. Or `roostr tasks reject <id> --note "<why>"`, then dispatch again; the worktree is reused and the note is sent to the worker. One rework on the same model, then one step up, then the human.

## 5. Merge and archive

1. From the base branch checkout: `roostr tasks merge <id>`. It rebases, fast-forwards, removes the worktree and branch, and never pushes. Commits added after `accept` need a new verify and accept.
2. `roostr tasks archive` when the batch is done.

## Skills

- Add with `roostr skills import <path|url>` or `roostr skills sync <dir>`.
- A human verifies revisions (`roostr skills verify <name> <hash>`); only verified, enabled skills are indexed.
- Refresh with `roostr skills index`.
- A task names up to 3 in `"skills"`, or leaves it unset for auto-selection.
- Dispatch gives the worker pointers to them.
- Preview with `roostr skills dry-run <task-id>`.

---
name: roostr
description: Orchestrate headless coding workers with the roostr control plane (`roostr` / `crew-board`). Use whenever planning, dispatching, supervising, approving or reviewing workers, routing tasks by empirical pass-rate data (`roostr recommend`, `roostr tasks`, `roostr summary`, `roostr analytics`), driving T3 threads, using the worker board or Web dashboard, or sharing run metrics to the public model leaderboard.
---

# Roostr Orchestration Skill

Canonical runbook for the headless worker workflow. `roostr` supersedes `crew-board`; `~/.roostr/` is the canonical state directory. Herdr is optional now: workers run detached and the board, daemon, approvals and dashboard never require `HERDR_ENV`.

## Critical Traps (Read First)

0. **Headless by default**: Every worker runs through `roostr run` or `roostr tasks dispatch` and is detached with a log under `~/.roostr/logs/`. No terminal pane, no `HERDR_ENV`. `herdr` only appears if the human opens a viewer with `roostr attach --herdr`.
1. **One writer**: `roostrd` owns registry, RSS, reaping and approval expiry. Never hand-edit `~/.roostr/registry.json` or `~/.roostr/approvals.json` while it runs. Mutations go through the CLI.
2. **Never guess models**: Unreported fields stay `?`. Route with `roostr summary` and `roostr recommend`; pins live on the Models screens and are evidence, not vibes.
3. **Token discipline**: Orchestrator stays under 20% of batch tokens and below 30% context. Do not spawn for a single-file or under-30-line fix. Do not paste briefs into prompts; dispatch the brief path.
4. **Worktree boundary**: dispatch creates the worktree and branch. A worker must not `cd` to the main repo. Gitignored assets (`.env`, `node_modules`) still need a link or copy in the worktree.
5. **Approvals are real**: routine work can be auto-approved by policy, big decisions need a passkey. Never mark a decision without the engine (`roostr approval decide`), or the log, hibernation and resume are skipped.
6. **T3 threads are remote state**: a t3 worker's truth is the thread, not the CLI pid. Never treat a dead CLI as failure. Kill detaches; resume is `thread send`.

## Preconditions

```bash
roostr --version
roostr daemon status          # roostrd should be active; start with `roostr daemon ensure`
roostr board                  # or the Web dashboard at /agents/control/
```

- Dashboard: `/agents/control/` behind the passkey session; Sessions tab for resume handles, Approvals tab for the queue, Models tab for routing evidence.
- T3 optional: `roostr t3 capabilities` shows whether it is installed and which providers respond. A provider must be enabled once in T3 Settings > Providers; opencode works through the explabs key.
- Sharing to the public leaderboard is on by default; `roostr share disable` opts out.

## Phase 1: Grill and Empirical Summary

1. **Interview before building**. Use `chicken-grill` for a long decision record (`POST /api/v1/sessions` with a `GrillRequest`) or `grill-with-ui` for a local page. Keep the resulting doc under `docs/orchestration/`.
2. **Warm the evidence**:
   ```bash
   roostr summary
   roostr recommend --task "<task>" --json
   ```
3. **Lock the plan** in `docs/orchestration-plan.md` with goal, non-goals, done check, touched areas, constraints, parallelism and verification. The human approves before any spawn.

## Phase 2: Task List and Routing

1. Write `docs/orchestration/tasks.json` plus one brief per package under `docs/orchestration/tasks/<id>.md`. See `references/schemas-and-config.md`.
2. Every task declares `id`, `title`, `kind`, `status`, `brief`, `report`, `owns`, `depends_on`, and optionally `tool`, `effort`, `model`, `fallbacks`.
3. Validate and enrich:
   ```bash
   roostr tasks
   roostr tasks --json
   ```
4. Choose `tool` deliberately:
   - `opencode`, `agy`, `claude`, `kilo` are direct kinds and work without T3.
   - `t3` requires a provider and model: `opencode` through the explabs key, `antigravity` after a Google sign-in, `claudeAgent` after `claude auth login`.
   - Mac work needs `host: "mac"`, a reason, a configured `t3Remote.sshHost`, and a supervised link. A sleeping Mac queues; it never reruns on OVH.
5. Present the table and get sign-off. TUI `[O orchestrate]` and the Web Models screen can override tool, model and effort.

## Phase 3: Dispatch

```bash
roostr tasks dispatch --owner "<orchestrator>"          # all ready pending tasks
roostr tasks dispatch --dry-run
roostr run --kind opencode --task "<task>" --model <model> --effort low --json
```

- Dispatch creates the worktree, spawns detached, records the ledger spawn and marks the task working.
- Report display metadata when useful: `roostr report --pane <worker-id> --role worker --about "<scope>" --task "<task>"`.
- A t3 dispatch starts a thread titled with the worker id, stores the thread id and link, and exposes them in Sessions.
- Keep the dispatch prompt to the brief path and report path. No prompt body in the ledger.

## Phase 4: Supervision, Approvals and Failsafes

- **Board**: `roostr board`, or `roostr --json --all` for every workspace as JSON. Only two terminal panes matter: the board and the orchestrator. The board lists orchestrators; expand one to see its background workers with task and state. Tabs: `[A approvals]`, `[L log]`, `[M models]`. The board is registry-first and works with Herdr stopped.
- **Daemon**: `roostr daemon status`; a failed tick never stops the loop. Reaping kills only the CLI and marks the row detached; sessions stay resumable.
- **Approvals**: workers file with `roostr approval request` then `roostr approval wait`. You decide with `roostr approval decide <id> --decision approved --auth passkey --actor <you>`, or let policy do it:
  ```bash
  roostr approval policy list
  roostr approval policy add "npm test"
  ```
  Policy covers routine, OVH, worktree commands only; `git push`, `git reset --hard`, `rm -rf` and `systemctl` stay manual unless overridden.
- **Suggestions**: `[A approvals]` and the Web Approvals panel offer allow rules after three approvals with no recent denial. Accept with `roostr approval policy add` or the button.
- **Fail-safe**: the Sessions tab and `roostr attach <id>` print the resume command from the stored session or thread id. A crashed row stays resumable 24h. Copy the command before touching anything else. Backups are now viewer layouts only; Sessions is the real recovery.
- **T3 questions** appear as routine approvals; the decision text is sent into the thread and the mirror closes if the human answers in T3.

## Phase 5: Review, Outcome, Warm Reuse

1. Read the report and `git -C .worktrees/<id> diff --stat`. Run the package tests and `env -u HERDR_ENV ./verify.sh`.
2. Check `owns`: a diff outside it is a blocked task, not a pass.
3. Record the outcome:
   ```bash
   roostr outcome --run "$RUN_ID" --result pass --rework 0 --cost 0.04
   roostr summary
   ```
4. Merge, then remove the worktree and branch. Close only sessions that are done.
5. Reuse only evidence: `roostr recommend` for the next task; do not hand-carry a lucky model.

## T3 specifics

- Local: `roostr run --kind t3 --t3-provider opencode --model <explabs/model> --t3-option <id=value>`.
- Resume: `t3 thread send <threadId> "<decision>"`, exposed as `roostr attach <id>` plus the thread link.
- Remote Mac: a supervised link from OVH to the Mac (`t3 environment link … --access supervised`, code minted on the Mac), then `host: "mac"`. SSH is the v1 transport; MCP replaces it later.
- Provider errors are terminal for that task; surface the log line and leave it pending.

## Sharing and the leaderboard

- `roostr share status`, `roostr share private <run>`, `roostr share export`. Metrics only, never prompts.
- Task labels are the title prefix; `roostr share disable-labels` stops them.
- Token data comes from T3 usage or tokscale per session; cost is computed from the offline pricing catalog, and both stay null when absent.
- The public board is `/leaderboard`; a personal board is `/user/`; per-model pages are `/m/<tool>/<model>`.

## Typography and data rules

- Metrics: first-try pass, rework, cost, duration. Rank uses the Wilson lower bound, never the raw rate.
- Provisional under 20 runs, always after sufficient rows and unranked.
- Blocked is not failed; a provider outage is not model quality.

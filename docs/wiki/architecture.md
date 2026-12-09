# Architecture

As of 2026-12-05 (`823f84d`). Zero npm dependencies, Node ≥ 22, ~25k lines in `src/`,
92 test files under `test/`. Line counts are approximate and only there to show weight.

Read this before touching a module for the first time. Each line says what the module
**owns**; if you are about to put logic somewhere else, check here first.

## Control plane

- `roostrd.js` (1k): the canonical control-plane daemon. `daemon.js` (900): the older
  deterministic plugin daemon; still used for the legacy lifecycle event path, not the
  control plane. See [Which daemon is canonical](#which-daemon-is-canonical) below.
- `registry.js` (720): standalone worker registry, heartbeats, token auth, closed-session log.
- `governor.js`: placement policy, pane budget, host capacity gate for every local spawn, idle reaper.
- `state-dir.js`, `state.js`: the `~/.roostr/` state directory and migration from
  `~/.crew-board/`.
- `ledger.js`, `rotate.js`, `evidence.js`: append-only orchestration ledger, JSONL rotation,
  and joining ledger rows into evidence.
- `webhooks.js`: signed lifecycle webhooks.

## Which daemon is canonical

As of 2026-12-05 (`f137853`), `src/roostrd.js` is canonical. `roostr daemon
<serve|ensure|status|stop>` dispatches to it (`bin/roostr:162`). It owns the 10 second tick:
host and per-worker RSS sampling, dead-worker reconciliation, approval expiry, idle
reaping, T3 thread reconciliation and T3 question mirroring (`src/roostrd.js:1`).

`src/daemon.js` is the older deterministic plugin daemon. It still owns the lifecycle event
path that predates the control plane: `scripts/status-event.js` feeds it `processEvent` and
persists its state (`scripts/status-event.js:89`), and the board's daemon tab reads that
state (`src/board/views.js:1541`). It does not own the registry, approvals, reaping or the
socket, and it is not started by `roostr daemon`.

Rule: put new control-plane behaviour in `roostrd.js`. Only touch `daemon.js` for the
lifecycle ladder and the escalation queue it still serves. Whether `daemon.js` can retire
is open; it needs a replacement for that event path first.

`startServer` takes a pid-file single-instance lock before binding, so a second
`roostr daemon serve` on the same state dir exits non-zero instead of stealing the socket
(`1a4d237`); see [workers.md](workers.md).

## Dispatch and workers

- `tasks.js` (1.1k): tasks DAG files (`docs/orchestration/*tasks.json`), validation,
  dispatch, worker prompt (`:320`), touched-path computation from merge-base (`:444`).
- `runner.js` (1.1k): `roostr run`, launches an agent detached and headless and captures
  everything. `supervise.js`: exit-code supervisor. `wait.js`, `wakeup.js`: 0-token waiting.
- `adapters/` (`claude`, `opencode`, `kilo`, `agy`): per-CLI launch and parse.
  `codex.js`, `experiential.js`, `tokscale.js`: usage-limit readers.
- Worker kinds are `opencode`, `kilo`, `claude`, `agy`, `codex`, `dsh`, `t3`, `custom`
  (`runner.js:27`). `dsh` (DeepSeek Harness) launches inside `runner.js` rather than
  `adapters/`: it takes model and effort from `--patch` overlays, not flags, so the
  per-run YAML is written to `~/.roostr/dsh/runs/<id>.yml` and `EXPLABS_API_KEY` is read
  from a 0600 secrets file at spawn and passed by env only. Settled
  `c0e4110`; see [decisions.md](decisions.md).
- `orchestrator.js`, `onboard.js`, `templates.js`, `handoff.js`: starting and onboarding
  the head orchestrator, role templates, session handoff notes.
- `grill.js`: pre-plan grilling interview.

## Routing and model choice

- `router.js`: unified empirical router (kind detection, capability-filtered arms).
  DeepSeek models add `dsh` to the arm space by default; opencode stays in it.
- `src/tools/capabilities.js`: what each tool can pass, plus a per-model effort table
  (`deepseek-v4.1-flash` low/high/max, `deepseek-v4-pro` high/max, claude sonnet
  low/medium/high/max). `validateEffort` rejects an unsupported level by name and warns
  when a tool cannot pass effort at all, which is what stops opencode/kilo silently
  dropping the flag.
- `model-stats.js`: routing evidence read/write. `advisor.js`: `roostr recommend`.
- `summary.js`, `analytics.js`: pass-rate summaries and analytics.
- `arena.js`, `share.js`: sanitized export/import and opt-in signed sharing for the public
  leaderboard. `pricing.js`, `burn.js`, `surge.js`: cost, burn forecast, surge windows.

## Approvals

- `approvals.js` (1.3k): first-class approvals. `approve-policy.js`: deterministic routine
  auto-approval. `approval-suggestions.js`: allowlist suggestions from history.
  Per `grl_04b526058cdb`: orchestrators approve their workers; the human approves
  orchestrators.

## T3 Code (primary surface since late 2026-11)

- `t3.js`: backend adapter; roostr owns registry, approvals, ledger, T3 owns threads.
- `t3board.js`: T3 threads as board rows. `t3mcp.js`: MCP transport for mac-marked work.
  `t3remote.js`: SSH shim for mac tasks.

## Skills and workflows (managed library)

- `managed-library.js`: shared content-addressed core (hash, revisions, trust states).
- `skill-library.js`, `workflow-library.js`: thin wrappers for the two roots.
- `skills-index.js`, `skills-recommend.js`: index and deterministic recommendation used by
  dispatch to attach skill pointers.
- Design: `docs/centralized-workflow-library.md`.
- `scripts/skill-checker.js`: advisor-facing description and size budget gates. See
  [managed-library.md](managed-library.md).

## Memory and wiki

- `memory.js`: optional MuseSight recall and retain over an HTTP bank, plus the
  `~/.roostr/memory-spool.jsonl` retry spool. Dispatch wiring lives in `tasks.js`; see
  [memory.md](memory.md).
- `wiki.js`: `roostr wiki init` and `roostr wiki lint` templates and lint rules. The
  post-merge keeper queue lives in `tasks.js`; see [wiki.md](wiki.md).

## Board and viewers

- `board/` (`collect`, `model`, `render`, `views`, `viewer`, `state`): the TUI board.
- `board.js`, `ui.js`, `names.js`, `checks.js`, `crewfile.js`, `config.js`.
- `herdr.js` (compat shim), `viewers/herdr.js`: optional Herdr viewer only.
- `sessions.js`, `active-sessions.js`, `session-log.js`, `backup.js`, `restore.js`,
  `respawn.js`, `recover.js`, `ram.js`: saved sessions, backups and pane recovery.

## Web

- `dashboard/`: private passkey-gated control dashboard (`server.js`, `src/*-bridge.js`).
- `web/`: public site and `/skills` telemetry. `web-ui/`, `tui/`: UI experiments.

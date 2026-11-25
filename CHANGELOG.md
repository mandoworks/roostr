# Changelog

All notable changes to `roostr` are documented in this file.

## [Unreleased] - Roostr Standalone P2: Control Plane, Approvals & Decoupling

### Control Plane & Standalone Decoupling
- **`roostrd` control daemon (`src/roostrd.js`, `roostr daemon serve|ensure|status|stop`)**: One 0600 unix-socket owner (`~/.roostr/roostrd.sock`, PID file) runs the 10s tick that samples RSS and swap, reconciles dead workers, reaps 30-minute idle panes through the governor's PID + command check, and expires stale approvals.
- **Herdr demoted to an optional viewer (`src/viewers/herdr.js`, `roostr attach --herdr`)**: All Herdr CLI logic moved behind a cached `isAvailable()` probe with no `HERDR_ENV` requirement; `src/herdr.js` is a non-throwing re-export and `attach` prints the resume command unless a viewer pane is explicitly requested.
- **Self-driving dispatch (`roostr tasks dispatch`, `roostr tasks verify`)**: Creates the worktree and branch, spawns the worker headless, marks the task working, and gates completion on `owns` plus `verify.sh`, recording the outcome in the ledger.

### Spawn Drawer & Empirical Recommendations
- **TUI `[S spawn]` drawer and Web `+ Spawn Headless Worker` modal**: Both are seeded from `advisor.recommend()` with the recommended tool, model, effort and pass rate, allow override, require a reason for Mac placement, pass the governor gate, and launch through `runner.spawnHeadless()`.
- **Recommendation and spawn API (`dashboard/src/registry-bridge.js`)**: `GET /agents/api/recommend` and `POST /agents/api/spawn`, mounted behind the existing passkey or orchestrator token.
- **Key change**: `S` now opens the spawn drawer; setup moved to `G` and remains on orchestrate tab `4`.

### Verification
- `node --test test/*.test.js`: 634 pass.
- `(cd dashboard && npm test)`: 35 pass.
- `env -u HERDR_ENV ./verify.sh --public`: 0 failures, 0 warnings.

## [Unreleased] - Roostr Standalone P1 & Workflow Upgrade

### Architecture Shift: Standalone & Headless by Default
- **Execution decoupled from Herdr panes (`docs/roostr-standalone.md`, `docs/spawn-policy.md`)**: Subagents and workers now default to detached headless background execution instead of holding full interactive terminal panes in RAM. Herdr becomes an optional viewer adapter.
- **Registry & Heartbeat (`src/registry.js`, `roostr registry`)**: Persistent worker registry at `~/.roostr/registry.json` (`working`, `waiting-approval`, `idle`, `done`, `failed`), SHA-256 `X-Roostr-Token` auth in `~/.roostr/tokens.json`, and closed-session audit log in `~/.roostr/closed-sessions.jsonl`.
- **Detached Headless Runner (`src/runner.js`, `roostr run`)**: Launches `opencode`, `kilo`, `claude`, `agy`, or `custom` workers detached (`< /dev/null`, `unref()`) with stdout/stderr captured to `~/.roostr/logs/<id>.log`, samples `VmRSS` / process-tree RSS, enforces OVH-by-default placement (`mac` requires explicit `--mac-reason`), and provides `roostr run logs` and `roostr run refresh`.
- **Resource Governor & Idle Reaper (`src/governor.js`, `roostr governor`)**: Enforces per-host pane budgets (Mac default `maxLivePanes: 3`), swap-pressure thresholds, and 30-minute idle pane reaping (only after verifying a resumable session ID is persisted), logging every reap/kill to `~/.roostr/closed-sessions.jsonl` with Swapy PID + command matching.
- **Section 6 Monitor Board (`src/board.js`)**: Joins `herdr` panes + `~/.roostr/registry.json` headless workers + host memory truth (`/proc/meminfo` + `~/.roostr/swapy-census.json`) into one unified monitor row per worker (`owner`, `task`, `host`, `state`, `heartbeat`, `session`, sortable `RAM RSS`) and works even when `herdr` is stopped (`herdrOnline: false`).

### Multi-Tab, Session Recovery & State Consolidation
- **Canonical State Directory (`src/state-dir.js`)**: Consolidated all runtime state (`sessions.json`, `registry.json`, `daemon-state.json`, `escalations.json`, `names.json`, `orchestration.jsonl`, `backups/`, `logs/`) under `~/.roostr/` with idempotent legacy migration from `~/.crew-board/`.
- **Multi-Tab Board & `opencode.db` v2 (`src/board.js`, `src/herdr.js`, `src/sessions.js`)**: Synthesizes agent rows across all tabs (`t1`, `t2`, `t3`, etc.) with `[tN]` / `[tN:label]` badges, falls back to `herdr pane focus` on jump, restores multi-tab sessions into separate tabs, and queries `opencode.db` (`session_v2` and `session`) alongside `agy` (`~/.gemini/antigravity-cli/brain/`) and `claude` (`~/.claude/projects/`).
- **TUI `[L log]` & `[B backups]` Upgrades (`src/board.js`)**: Multi-agent kind filter (`k`: `all > opencode > claude > agy > kilo`) and backup recovery readiness badges (`[resumable]`, `[handoff]`, `[fresh]`).

### Web Control Dashboard (`/agents/control/` & `/agents/names.html`)
- **Standalone Registry & RAM Monitor (`dashboard/src/registry-bridge.js`, `dashboard/src/app.js`)**: Added `/agents/api/register` and `/agents/api/status` (`X-Roostr-Token` or passkey), `GET /agents/api/registry`, `GET /agents/api/registry/:id/log`, `POST /agents/api/registry/:id/reap` (Swapy PID+command verified), and a sortable RAM monitor table + host `PhysMem free / Swap used` header in `/agents/control/`.
- **1-Click Session & Backup Recovery (`dashboard/src/sessions-bridge.js`)**: Added `/agents/api/sessions`, `/agents/api/backups/capture`, `/agents/api/sessions/restore`, and `/agents/api/pane/:id/split` with model/effort/session resume controls.
- **Muse Agents & Two-Way PioRelay Inbox (`dashboard/src/muse.js`)**: Unified Muse desks (`Roman`, `Engy`, `El Vigia`, `La Critica`, `Buildy 1/2`, `Romy-Car/Ril`, `Archy`, `Historia`, `Fabu`, `Repy`) into `/agents/control/` with inline canonical name/orchestrator controls, collapsible docs (`SOUL.md`, `AGENT.md`, `STATE.md`), and two-way PioRelay messaging (`/agents/api/muse/messages`, `/agents/api/muse/message`).

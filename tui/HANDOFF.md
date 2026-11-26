# TUI Handoff (`dis`)

Repo: `/home/ubuntu/workspace/roostr` on `main` (`68e5092`).

## Context & Prior Work
- Audit report: `/home/ubuntu/workspace/roostr/docs/orchestration/reports/pkg-tui-audit.md`.
- Pending worker branch: check `crew/pkg-orch-rename` (`.worktrees/pkg-orch-rename`), which adds right-click **Rename** on orchestrator rows and fixes `auto-orch-*` test leaks into `~/.roostr/registry.json`. Review/merge it first if finished.

## Root Problem to Fix
Orchestrators (`Maceo`, `testra`, etc.) were registered with `mode: "headless"` and rendered inside the worker table with `working >=18m · hb 18m` and mismatched column headers (`state | worker | model | ram`).

Redesign the TUI model & renderer (`src/board/model.js`, `src/board/render.js`, `src/board/views.js`, `src/board/index.js`) so:
1. Orchestrators are first-class interactive leads (never headless workers), rendered as clean section headers (`🐓 <Name> 🐓`).
2. Workers render in a cleanly aligned table underneath their orchestrator.
3. Dead Herdr controls stay removed, empty `?` fields are omitted, and right-click Rename works on orchestrator rows.
4. Use `roostr skills recommend` so workers get the right skills, and `roostr wait --owner dis --any --json` to wake when workers finish.

# Work Package: pkg-tui-audit · Clean, minimal standalone-first TUI redesign audit

## Scope & Owned Files
- Read-only code audit: **do NOT edit any source files**.
- Write ONLY: `docs/orchestration/reports/pkg-tui-audit.md`

## Inputs
1. Inspect the user's full TUI screenshot at:
   the operator-supplied TUI screenshot
2. Read `src/board/{index,model,render,views,state,collect,viewer}.js` and `src/roostrd.js`.

## Objective
Audit the current `roostr` TUI and produce a concrete, minimal redesign plan in `docs/orchestration/reports/pkg-tui-audit.md` covering:
1. **Dead/legacy Herdr UI to strip or demote**: `[tags: off]`, `[edit task]` (calls `herdr.renamePane` and causes stuck prompts), `[B backups]`, `[X respawn]`, `[f focus]`, random unrelated workspace name in header (`the-memorial-garden`), duplicate summary counts in footer, noisy legend (`23 panes hidden · p show · ? unknown · ≥ since board saw it · tinted = read from screen`).
2. **Table layout & alignment**: fix `owner` duplicating `worker` + `[headless]` clutter, fix `task line` header vs wrapped task line mismatch, fix `worker`/`model` collision, fix synthetic orchestrator row (`head-honcho · head-honch...`, fake `working 0s · hb 0s`, `? ? ?`).
3. **Real headless metrics**: diagnose why `ram` shows `1M` (wrapper PID vs child process tree RSS) and why `ctx`/`tokens`/`cost` show `?` for headless workers; specify whether to wire live collection or omit empty columns cleanly.
4. **Minimal detail drawer**: omit empty/`?` lines instead of rendering 10 lines of `?`.
5. **Actionable implementation plan**: break the fixes into 2 to 4 small disjoint work packages (exact files, changes, and tests) ready for `docs/orchestration/tasks.json`.

End your report with `TUI_AUDIT_DONE`.

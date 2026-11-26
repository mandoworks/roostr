# Work Package: pkg-orch-rename · Right-click Rename for orchestrators & fix test registry leak

## Scope & Owned Files
- Worktree: `.worktrees/pkg-orch-rename` (branch `crew/pkg-orch-rename`)
- Owned files (touch ONLY these):
  - `src/board/render.js`
  - `src/board/index.js`
  - `test/board.test.js`
  - `test/standalone-orchestrator.test.js`
  - `test/orchestrator-shift.test.js`
  - `docs/orchestration/reports/pkg-orch-rename.md`
- Off-limits: all other files.

## Objective
1. **Right-click Rename on orchestrator rows (`src/board/render.js`, `src/board/index.js`)**:
   - Add a `Rename` (`n`) action to `contextMenuLines` (enabled on orchestrator rows, both real and synthetic, and on any named row).
   - When triggered, open an inline rename prompt in the footer (`rename <current>: <text>█  ↵ save · esc cancel`) using the existing `edit` mechanism with `edit.kind = 'rename'`.
   - On Enter: trim the name; if non-empty, for a real registry orchestrator row call `registry.updateStatus(row.paneId, { owner: newName })` (and if `row.mode === 'pane'`, also `herdr.renamePane` best-effort); for a synthetic `head-honcho` row, register/upsert a real orchestrator row via `registry.registerWorker({ id: newName, owner: newName, role: 'orchestrator', mode: 'headless', state: 'working', cwd: process.cwd() })`.
   - Add a unit test in `test/board.test.js` verifying `Rename` appears in `contextMenuLines` for an orchestrator row and saves the new display name cleanly.
2. **Fix `auto-orch-*` test leak**:
   - Inspect `test/standalone-orchestrator.test.js` and `test/orchestrator-shift.test.js` to ensure every test uses an isolated temp `ROOSTR_STATE_DIR` / `ROOSTR_REGISTRY` (never writing `auto-orch-*` rows into the user's real `~/.roostr/registry.json`).
3. **Repo hygiene**: No em-dash characters, no shell execution.

## Acceptance & Verification
1. Run `env -u HERDR_ENV ./verify.sh --public` and confirm `ALL CHECKS PASSED`.
2. Commit your changes on branch `crew/pkg-orch-rename`.
3. Write your completion report to `docs/orchestration/reports/pkg-orch-rename.md` ending with `RENAME_DONE`.

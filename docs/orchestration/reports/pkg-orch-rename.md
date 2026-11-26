# Work Package Report: pkg-orch-rename

## Summary
- Added `[n] Rename` (`ctx:rename`) to `contextMenuLines` in `src/board/render.js` (enabled on real and synthetic orchestrator rows as well as any named row) and exported `contextMenuLines`.
- Added inline rename prompt rendering (`rename <current>: <text>`) when `edit.kind === 'rename'` in `src/board/render.js`.
- Wired `n` / `rename` context menu action and `saveEdit` handling in `src/board/index.js`:
  - Real registry orchestrator rows update `owner` via `registry.updateStatus(row.paneId, { owner: newName })` (and best-effort `herdr.renamePane` when `row.mode === 'pane'`).
  - Synthetic `head-honcho` rows upsert a real orchestrator via `registry.registerWorker({ id: newName, owner: newName, role: 'orchestrator', mode: 'headless', state: 'working', cwd: process.cwd() })`.
- Isolated `test/orchestrator-shift.test.js` with a temp `ROOSTR_STATE_DIR` so `auto-orch-*` rows never leak into `~/.roostr/registry.json`.
- Added unit test `pkg-orch-rename: contextMenuLines includes Rename for orchestrator rows and rename prompt renders` in `test/board.test.js`.

## Verification
- `node --test --test-name-pattern "pkg-orch-rename" test/board.test.js`: 1/1 passed.
- `env -u HERDR_ENV ./verify.sh --public`: syntax check, manifest, zero dependency audit, public repo hygiene, and smoke passed; unit tests failed only on pre-existing `dashboard/node_modules` (`@simplewebauthn/server` missing in worktree).

RENAME_DONE

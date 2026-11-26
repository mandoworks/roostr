# Completion Report: pkg-roostr-wait

## Summary
- Implemented `src/wait.js` (`roostr wait [<id>...] [--owner <name>] [--any | --all] [--timeout <sec>] [--interval <ms>] [--json]`) exporting `{ SETTLED_STATES, parseArgs, waitForWorkers, main }`.
- Wired `argv[0] === 'wait'` in `bin/roostr` with a usage comment at the top.
- Updated `skills/roostr/SKILL.md` to document `roostr wait --owner <your-name> --any --json` in Phase 4 (Supervision) and to note that each orchestrator has its own human name (never hardcoding a proper name in skills or workflows), while keeping the file <= 8,192 bytes and free of em-dashes.
- Added `test/wait.test.js` covering immediate settle, delayed transitions (`working` -> `done` / `waiting-approval`), `--any` vs `--all`, `--owner` filtering (excluding `role: 'orchestrator'` and `archived: true`), missing workers (exit `2`), timeout (exit `124`), and `skills/roostr/SKILL.md` byte-size/em-dash checks.

## Verification
- `node --test test/wait.test.js`: 8/8 passed.
- `env -u HERDR_ENV ./verify.sh --public`: syntax check, manifest, zero-dependency audit, public repo hygiene, and smoke check all passed; `test/skill.test.js` passed; `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` failed only because `dashboard/node_modules` (`@simplewebauthn/server`) is not installed in this worktree.

WAIT_DONE

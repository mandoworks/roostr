# Work Package: pkg-orchestrator-shift · Repo orchestrator default & Step 0 self-registration

## Scope & Owned Files
- Worktree: `.worktrees/pkg-orchestrator-shift` (branch `crew/pkg-orchestrator-shift`)
- Owned files (touch ONLY these):
  - `src/crewfile.js`
  - `src/init.js`
  - `src/tasks.js`
  - `skills/roostr/SKILL.md`
  - `test/orchestrator-shift.test.js`
  - `docs/orchestration/reports/pkg-orchestrator-shift.md`
- Off-limits: all other files.

## Objective
Make orchestrator role handoff and registration automatic without Herdr:
1. **`.roostr.toml` & `roostr init` (`src/crewfile.js`, `src/init.js`)**: Support optional top-level `orchestrator = "<name>"` in `.roostr.toml` and `--orchestrator <name>` in `roostr init`.
2. **Tasks fallback (`src/tasks.js`)**: When `--owner` is not passed to `roostr tasks approve` or `roostr tasks dispatch`, fall back to `crew.orchestrator` from `.roostr.toml` (if set) and auto-register that orchestrator in the registry.
3. **`skills/roostr/SKILL.md`**: Add Step 0 under Preconditions / Phase 1 instructing any agent assuming the orchestrator role to immediately run `roostr registry register --id <name> --role orchestrator --cwd "$PWD"` so the board acknowledges the orchestrator right away. Keep `skills/roostr/SKILL.md` strictly under **8,192 bytes** and zero em-dash characters.
4. **Tests (`test/orchestrator-shift.test.js`)**: Cover `.roostr.toml` `orchestrator` parsing, `tasks approve`/`dispatch` inheriting `crew.orchestrator` and registering it, and `skills/roostr/SKILL.md` staying <= 8,192 bytes.

## Acceptance & Verification
1. Run `node --test test/orchestrator-shift.test.js test/crewfile.test.js test/tasks.test.js` and `env -u HERDR_ENV ./verify.sh --public` and confirm 0 failures.
2. Commit your changes on branch `crew/pkg-orchestrator-shift`.
3. Write your completion report to `docs/orchestration/reports/pkg-orchestrator-shift.md` ending with `SHIFT_DONE`.

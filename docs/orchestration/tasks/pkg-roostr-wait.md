# Work Package: pkg-roostr-wait · Background waiter CLI (`roostr wait`) & human-name orchestrator docs

## Scope & Owned Files
- Worktree: `.worktrees/pkg-roostr-wait` (branch `crew/pkg-roostr-wait`)
- Owned files (touch ONLY these):
  - `src/wait.js`
  - `bin/roostr`
  - `skills/roostr/SKILL.md`
  - `test/wait.test.js`
  - `docs/orchestration/reports/pkg-roostr-wait.md`
- Off-limits: all other files.

## Objective
1. **Create `src/wait.js`** implementing `roostr wait [<id>...] [--owner <name>] [--any | --all] [--timeout <sec>] [--interval <ms>] [--json]`:
   - Reads workers from `registry.listWorkers()` (ignoring `archived === true` and `role === 'orchestrator'`).
   - Selects workers by explicit `<id>` list and/or `--owner <name>` (case-insensitive match on `owner` or `orchestrator`). If no workers match initially, exit `2` with a clear message on stderr.
   - Actionable/settled states: `'done'`, `'failed'`, `'waiting-approval'`.
   - Mode: `--any` wakes as soon as any watched worker reaches a settled state (default when `--owner` is passed without `--all`); `--all` waits until every watched worker reaches a settled state (default when explicit IDs are passed without `--any`).
   - Polls at `--interval` ms (default `2000`, min `50` for tests). If `--timeout <sec>` is set and expires before settling, exit `124` (printing JSON if `--json`).
   - On settle, exit `0`. With `--json`, print `{ status: 'settled', mode, settled: [{ id, state, owner, task, cwd, logFile, session }], pending: [...ids], elapsedMs }`. Without `--json`, print one concise line per settled worker.
   - Export `{ SETTLED_STATES, parseArgs, waitForWorkers, main }`.
2. **Wire `argv[0] === 'wait'` in `bin/roostr`** (with a usage comment line at the top).
3. **Update `skills/roostr/SKILL.md`**:
   - Document `roostr wait --owner <your-name> --any --json` in Phase 4 (Supervision) so orchestrators run it as a background command to wake automatically when workers finish or block (0 tokens while waiting).
   - Explicitly note that **each orchestrator has its own human name** (never hardcode a proper name in skills or workflows) — that human name is used as `--id` / `--owner` and lets humans and relays address each orchestrator individually.
   - Keep `skills/roostr/SKILL.md` strictly **<= 8,192 bytes** (`wc -c`) and **zero em-dash characters**.
4. **Tests (`test/wait.test.js`)**: Cover immediate settle, delayed transition (`working` -> `done` / `waiting-approval`), `--any` vs `--all`, `--owner` filtering (excluding `role: 'orchestrator'` and archived rows), missing workers (exit 2), timeout (exit 124), and `skills/roostr/SKILL.md` byte size <= 8,192.

## Acceptance & Verification
1. Run `node --test test/wait.test.js` and `env -u HERDR_ENV ./verify.sh --public` and confirm `ALL CHECKS PASSED`.
2. Commit your changes on branch `crew/pkg-roostr-wait`.
3. Write your completion report to `docs/orchestration/reports/pkg-roostr-wait.md` ending with `WAIT_DONE`.

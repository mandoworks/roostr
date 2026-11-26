# Work Package: pkg-roostrd-wakeup · Automatic orchestrator wakeup dispatcher in `roostrd`

## Scope & Owned Files
- Worktree: `.worktrees/pkg-roostrd-wakeup` (branch `crew/pkg-roostrd-wakeup`)
- Owned files (touch ONLY these):
  - `src/wakeup.js`
  - `src/roostrd.js`
  - `test/wakeup.test.js`
  - `docs/orchestration/reports/pkg-roostrd-wakeup.md`
- Off-limits: all other files.

## Objective
1. **Create `src/wakeup.js`** implementing `dispatchWakeup(event, worker, options)`:
   - Always appends a durable JSONL drop to `~/.roostr/wakeups/<owner>.jsonl` (`mode 0600`, dir `0700`) with `{ ts, event, workerId, owner, state, task, cwd, logFile }`.
   - Deduplicates by `(workerId, event)` in memory so `roostrd`'s 10s loop never double-nudges the same transition.
   - Best-effort active nudge: looks up the owner orchestrator (matching `owner` against registered orchestrators or live Herdr agents via `src/viewers/herdr.js` when Herdr is available). If a matching live agent/pane is `idle` or `done`, sends a single concise prompt via `herdr agent prompt` (`execFile`, argv array, no shell): `"roostr wakeup: worker <id> is <state> (<task>). Check its report/log and continue."`.
   - Must never throw or stall a `roostrd` tick; degrades silently to the JSONL drop when Herdr is unavailable.
2. **Hook `wakeup.dispatchWakeup` in `src/roostrd.js`** whenever `worker.done`, `worker.failed`, or `worker.blocked` transitions fire (in `reconcileDeadPids`, `sweepT3Workers`, and `sweepT3Questions`).
3. **Tests (`test/wakeup.test.js`)**: Cover JSONL drop creation, deduplication, active nudge when orchestrator is `idle`, skip nudge when orchestrator is `working`, and graceful degradation when Herdr is offline.
4. **Repo hygiene**: No em-dash characters, no shell execution.

## Acceptance & Verification
1. Run `node --test test/wakeup.test.js test/roostrd.test.js` and `env -u HERDR_ENV ./verify.sh --public` and confirm `ALL CHECKS PASSED`.
2. Commit your changes on branch `crew/pkg-roostrd-wakeup`.
3. Write your completion report to `docs/orchestration/reports/pkg-roostrd-wakeup.md` ending with `WAKEUP_DONE`.

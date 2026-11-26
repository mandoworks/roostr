# Completion Report: pkg-roostrd-wakeup

## Summary
Implemented the automatic orchestrator wakeup dispatcher in `roostrd`:
- Created `src/wakeup.js` with `dispatchWakeup(event, worker, options)`, `resetDedupe()`, `sanitizeOwner()`, and `findMatchingAgent()`.
  - Appends a durable JSONL drop to `~/.roostr/wakeups/<owner>.jsonl` (`mode 0600`, dir `0700`) containing `{ ts, event, workerId, owner, state, task, cwd, logFile }`.
  - Deduplicates by `(workerId, event)` in memory so `roostrd`'s 10s loop never double-nudges the same transition.
  - Performs a best-effort active nudge via `src/viewers/herdr.js` (`isAvailable()`, `snapshot()`, `promptAgent()`) when a matching live agent/pane is `idle` or `done`.
  - Degrades silently to the JSONL drop when Herdr is unavailable or throws, without stalling a `roostrd` tick.
- Hooked `wakeup.dispatchWakeup` in `src/roostrd.js` for `worker.done`, `worker.failed`, and `worker.blocked` transitions in `reconcileDeadWorkers`, `sweepT3Workers`, and `sweepT3Questions`.
- Added unit tests in `test/wakeup.test.js` covering JSONL drop creation and permissions, `(workerId, event)` deduplication, active nudge when `idle`, skipping nudge when `working`, and graceful degradation when Herdr is offline.

## Verification
- `node --test test/wakeup.test.js test/roostrd.test.js`: 33 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh --public`:
  - Syntax check, manifest, zero dependency audit, public repo hygiene (no em dashes, no shell execution), and smoke check all passed.
  - Note: `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` failed in this worktree due to missing `dashboard/node_modules` (`@simplewebauthn/server`), unrelated to this package.

WAKEUP_DONE

# Report: pkg-p4-active-sessions

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p4-active-sessions.md`.

## Summary

Added the Active sessions failsafe view. Rows come only from `registry.json`,
never from a live process, so the list still answers after a crash took the
board or dashboard down. Every row carries the session handle or `fresh`, the
log path, a `resumable` flag and, when resumable, the exact resume command. The
Web view and the TUI only copy the command; nothing executes from either.

Only `working`, `waiting-approval`, `idle` and `failed` rows seen in the last
24 hours are returned. Resumable rows sort first, then newest, so the operator
sees what a command can actually rescue before a fresh row.

## Owned files

- `src/active-sessions.js` (new) - registry filter, row builder, session
  validation, command builder, 24 hour window, limit clamp and sort.
- `dashboard/src/active-sessions-bridge.js` (new) - thin read-only adapter
  scoped to `roostrStateDir`.
- `dashboard/src/app.js` - mounts `GET /agents/api/active-sessions` behind the
  existing passkey session gate.
- `dashboard/public/control/index.html` - Sessions tab and card, banner, limit
  input, log preview.
- `dashboard/public/control/app.js` - Sessions view, table, Copy command,
  Copy id, Open T3, Log tail, empty state naming `roostr attach`, 5 second
  refresh only while the view is open.
- `test/active-sessions.test.js` (new) - 15 tests.
- `docs/orchestration/reports/pkg-p4-active-sessions.md` (this file).

## Rows and commands

- Session ids are revalidated with `src/sessions.js validSession`, so a UUID on
  an opencode pane cannot reach `--session` and make the agent refuse to start.
  An invalid or absent id becomes `fresh`, `resumable: false`, no command.
- Commands are exact: `opencode --session <id>`, `claude --resume <id>`,
  `agy --conversation <id>`, `kilo --session <id>`, and
  `t3 thread send <id>`. `antigravity` normalizes to `agy`. The t3 row also
  carries `threadLink` for the Open T3 action.
- Every row carries `logPath`, using the record's `logFile` when set and the
  conventional `<stateDir>/logs/<id>.log` otherwise.
- Commands contain no token and no model, so the copy string is safe to paste
  and safe to show.

## API

`GET /agents/api/active-sessions` -> `{ sessions, total, limit, windowHours,
generatedAt }`.

- Requires the passkey session; without one the existing gate returns `401`.
- `limit` defaults to 100 and clamps to 1..500. Non numeric input falls back to
  100.
- Read-only. No POST route and no state writes.

## Web

`Sessions` sits between Approvals and Models. The card carries a short banner
that says rows survive a crash for 24 hours and the command is the failsafe if
the dashboard is gone, plus the `roostr attach` empty state. Each row has Copy
command, Copy id, Open T3 when a link exists, and Log tail through the existing
`/agents/api/registry/<id>/log` route. Clipboard support uses
`navigator.clipboard` with an `execCommand` fallback.

## TUI

The detail box now shows a `resume` line, `fresh` when there is no session, and
a `[c copy cmd]` header button. `c` copies the command through the existing
clipboard helper and sets the usual 2 second notice. It does not run the agent.

## Verification

- `node --test test/active-sessions.test.js`: 15 passed, 0 failed.
- `node --test test/board.test.js`: 135 passed, 0 failed (TUI detail covered).
- `(cd dashboard && npm test)`: 44 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: ALL CHECKS PASSED, 0 failures.

Recent runs: `npm ci` in `dashboard` installed the lockfile exactly; the
package lock did not change. No new dependency was added.

## Deviations

- `src/board/views.js`, `src/board/index.js` and
  `dashboard/public/control/style.css` are outside `owns`. The brief requires a
  TUI resume line and `c` binding, and the Web view needs the page hide/show
  rule, so they were edited. No other package in flight owns the board files.
- `src/viewers/herdr.js resumeArgs` returns `--session` for agy. The brief
  names `--conversation`, so `active-sessions` normalizes agy to the brief's
  exact command. opencode, claude and kilo follow `resumeArgs` unchanged.

## Follow-ups (not in scope)

- The TUI does not execute a resume; `i` attach and `L` log remain the existing
  actions.
- A row whose `logFile` is a relative registry path is shown as stored. The log
  route already falls back to the conventional `logs/<id>.log` location.

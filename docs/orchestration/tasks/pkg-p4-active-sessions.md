# Package Brief: `pkg-p4-active-sessions`

## Objective
Add an Active sessions failsafe view: every row carries the resume handle and a copyable command so a crash never strands a worker. Read-only; nothing executes from the page.

## Owned Files (`owns`)
- `src/active-sessions.js`
- `dashboard/src/active-sessions-bridge.js`
- `dashboard/src/app.js`
- `dashboard/public/control/app.js`
- `dashboard/public/control/index.html`
- `test/active-sessions.test.js`
- `docs/orchestration/reports/pkg-p4-active-sessions.md`

## Rows
Built from the registry, never from a live process. Include `working`, `waiting-approval`, `idle`, and `failed` rows whose `updatedAt` is within 24h. Each row: id, name/owner, tool, host, state, task label, session handle or `fresh`, t3 `threadLink`, log path, `resumable` boolean.

`resumeCommand` is built by the existing `src/viewers/herdr.js resumeArgs(tool, session)` rule:
- opencode `opencode --session <id>`
- claude `claude --resume <id>`
- agy `agy --conversation <id>`
- kilo `kilo --session <id>`
- t3 `t3 thread send <id>` and the link
- no session: `fresh` and no command

## API
`GET /agents/api/active-sessions` behind the passkey session. Query `limit` (default 100, max 500). Sorted resumable first, then newest.

## Web
A `Sessions` view next to Monitor and Approvals. Table with Copy command, Copy id, Open T3, and Log tail (existing log route). A short banner explains that rows survive a crash for 24h and the command is the failsafe if the dashboard is gone. Empty state names `roostr attach`.

## TUI
`[L log]` detail gains the same `resume` line and `c` copies it (no execution).

## Tests
Command per tool, fresh row with no session, failed row inside 24h included and older excluded, sort order, limit clamp, 401 without session, log path presence, and copy string exactness.

## Verification
- `node --test test/active-sessions.test.js`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Read-only, no new dependency.
- Session ids are not secrets but never log a full command with a token in it.

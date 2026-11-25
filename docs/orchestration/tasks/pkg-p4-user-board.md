# Package Brief: `pkg-p4-user-board`

## Objective
Give a signed-in user their own board at `/user/`: every run they have contributed, aggregate pass and cost, breakdown by tool, model and effort, claim status, and quick private/export actions. The public leaderboard moves to `/leaderboard`, and `/` redirects to `/user/`.

## Owned Files (`owns`)
- `web/lib/user-board.js`
- `web/lib/render-user.js`
- `web/server.js`
- `web/public/user/board.html`
- `web/public/user/board.css`
- `web/public/user/board.js`
- `web/test/user-board.test.js`
- `docs/orchestration/reports/pkg-p4-user-board.md`

## Behaviour
1. `GET /` redirects to `/user/`. `GET /leaderboard` serves the public leaderboard. The sign-in link in its banner points to `/user/settings`.
2. `GET /user/`:
   - Signed out: the email sign-in form in place, with the same POST and rate limit.
   - Signed in: totals for every contribution under the user's claimed keys: runs, first-try pass rate, rework, spend, verified share; a breakdown table by tool, model and effort; the last 50 rows with date, model, effort, outcome, duration, cost, private state.
   - Empty state names the exact commands: `roostr share sync` and the key id from `roostr share status`, linked to settings.
3. `POST /api/user/contribution/:id/private` from the board as the existing route.
4. Links to Export, Delete and Settings.
5. A summary card shows claimed keys and lets the user claim another by id.

## Tests
Signed-out form renders, signed-in totals equal fixtures, only owned keys counted, empty state names both commands, 50-row cap, private toggle, redirect from `/`, `/leaderboard` still public and shows the beta banner, and escaping.

## Verification
- `node --test web/test/user-board.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero new dependencies.
- Every query scoped by `user_keys`.
- The board must render with a failing API as an inline error, never a blank page.

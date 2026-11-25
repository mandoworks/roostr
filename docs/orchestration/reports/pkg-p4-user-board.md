# Report: pkg-p4-user-board

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p4-user-board.md`.
Status: Complete.

## Summary

Added the signed-in personal board at `/user/` and moved the public leaderboard
to `/leaderboard`. `/` now redirects to `/user/`. The board shows a signed-out
user the same email form and rate limit as settings, and a signed-in user their
own totals, a tool/model/effort breakdown, their last 50 runs and the keys they
claimed. Every aggregate query is scoped through `user_keys`, so a session can
never read another account's rows.

The public leaderboard stays read-only, public and script free. Its beta banner
still points its sign-in link at `/user/settings`.

## Owned files

- `web/lib/user-board.js` (new): aggregation shapes for totals, breakdown and
  the recent rows, the 50-row cap, and the parallel loader. Pure, so the rules
  are testable without a database.
- `web/lib/render-user.js` (new): the signed-out, signed-in and error mains, the
  totals card, claimed-key card, breakdown table and recent-runs table. Every
  dynamic value goes through `escapeHtml`.
- `web/public/user/board.html` (new): the server-side shell with `{{state}}`,
  `{{handle}}`, `{{actions}}` and `{{main}}`.
- `web/public/user/board.css` (new): the board styling, reusing the settings
  palette, with a stats grid and a labelled block layout under 52rem.
- `web/public/user/board.js` (new): email sign-in, claim, private toggle, delete
  and logout. Every failure lands in the inline status element.
- `web/test/user-board.test.js` (new): 9 tests.
- `web/server.js`: the board template cache, the two routes, the three board
  store queries, the two asset routes and the known-path table.
- `docs/orchestration/reports/pkg-p4-user-board.md` (this file).

Small touching edits outside the list:

- `web/test/leaderboard.test.js`: the page assertion now fetches `/leaderboard`
  instead of `/user/`; the `/` redirect assertion is unchanged.
- `web/public/user/settings.html`: the masthead "Public leaderboard" link moved
  to `/leaderboard` and a "Your board" link to `/user/` was added.
- `web/README.md`: documents both paths.

## Routing

- `GET /` is `302 /user/`.
- `GET /user/` is the personal board. `/user` redirects to `/user/`.
- `GET /leaderboard` is the public page. `/leaderboard/` redirects to the bare
  path. The filter form and its reset link are rewritten from the old `/user/`
  target to `/leaderboard`, because `renderPage` is shared and unowned here.
- `GET /user/board.css` and `GET /user/board.js` serve the assets with the same
  `asset()` helper and CSP as the settings assets.
- All four paths are in the `known` table, so a wrong method is `405` rather
  than `404`.

## Data and scoping

`user-board.load` runs four queries in parallel. Each one joins `user_keys` on
the session user:

- totals: runs, first-try passes (`outcome = 'pass' and rework = 0`), summed
  rework, summed cost and runs on a verified key.
- breakdown: the same counts grouped by `tool, model, effort`, ordered by runs
  so the busiest group is first.
- recent: `c.*` ordered by `at desc, id`, `limit 50`.
- claimed keys: the handles of the user's keys, oldest claim first.

`totalsFrom` and `breakdownFrom` coerce driver output to bounded numbers and
cap the pass and verified counts at the run count, so a bad driver value cannot
render `120%` or a negative spend. `load` slices the recent array to
`RECENT_LIMIT` as a second guard in case a store ignores the limit.

The empty state, when the owned run count is zero, names `roostr share status`
and `roostr share sync` verbatim and links the key claim to `/user/settings`.

## Render and failure behaviour

Signed out, the page is the email panel with `data-form="email"`, the same
`POST /api/auth/email` and the same server-side five-per-hour limit that already
guards settings. No client change was needed to the limit.

Signed in, the page is: totals card, claimed-key card with a claim-by-id form,
breakdown table, recent table, then Export, Settings and Delete actions in the
masthead. The private toggle posts to the existing
`/api/user/contribution/:id/private` and reloads on success.

A failed totals or breakdown query is caught in the route and rendered as a
`data-tone="bad"` inline error at `200`, with the rest of the shell and its
links intact. A failed session lookup does the same with an `unknown` handle.
The page is never blank and never a bare `500`.

All dynamic values are escaped, including models, tools, efforts, outcome tags,
key handles, the key id in its `title`, the display name and the handle.

## Tests

`web/test/user-board.test.js` covers the required cases:

1. signed out renders the email form, the rate-limit hint and the assets, and
   `/user` redirects.
2. signed-in totals match the fixture exactly, while the other account's claimed
   key, row and spend stay absent.
3. the empty state names both commands and links settings.
4. 55 owned rows render 50, keeping the newest and naming "Last 50 runs".
5. the private toggle works through the board route and is `404` for a foreign
   row.
6. `/` redirects to `/user/`.
7. `/leaderboard` is public, keeps the beta banner and signs in via
   `/user/settings`; its filter form targets `/leaderboard`.
8. escaping holds for a script tag, an ampersand and quotes.
9. a throwing query renders the inline error at `200` with the links intact.

## Verification

- `node --test web/test/user-board.test.js`: 9 tests, 9 pass.
- `(cd web && npm test)`: 64 tests, 64 pass, 0 fail (9 new, 55 existing).
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`.

`web/node_modules` and `dashboard/node_modules` were installed in the worktree
so the core and nested suites can resolve `@simplewebauthn/server`. Both stay
ignored.

## Decisions and notes

- The board is server rendered and keeps its script separate, so the public
  leaderboard remains script free and the CSP needs no change.
- `renderPage` is shared with the unowned public page. Rather than fork it, the
  `/leaderboard` route rewrites only the form action and the reset link, and a
  later package can give it a real base-path argument.
- The signed-in error state keeps the totals card out instead of showing zeroes,
  so a database failure cannot look like an empty account.
- Private runs remain in the personal board and the export, and stay out of the
  public view exactly as before; the board only reuses the existing toggle.
- A signed-out visitor sees only the sign-in panel. A finished sign-in lands on
  settings as before, and the board header links there.

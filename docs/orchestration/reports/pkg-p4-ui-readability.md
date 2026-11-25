# Report: pkg-p4-ui-readability

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p4-ui-readability.md`.
Status: Complete.

## Summary

The broken tables, dead-end cells and missing pages are fixed. Every server
rendered table is wrapped in a scroll container and collapses to labelled cards
under 720px, so no column is clipped and no horizontal scroll is needed on a
phone. Leaderboard model, tool and effort cells link out; user-board task labels
link to their run; model effort and kind rows link to filtered views and the
model header links to the tool's Patterns page. A signed-in, ownership-scoped
run detail page and a public Patterns page replace the two remaining dead ends.

No dependency, no client framework and no inline script were added. The public
pages stay script-free under the existing CSP.

## Owned files

- `web/lib/render.js`: `.table-wrap` wrapper, model/tool/effort links, the
  `filterHref` helper that keeps the other active filters.
- `web/lib/render-user.js`: task-label link to `/user/run/<id>`, `.table-wrap`
  on both tables, the full run detail renderer, the 404 renderer and
  `resumeCommandFor` built from `src/viewers/herdr.js::resumeArgs`.
- `web/lib/render-model.js`: `.table-wrap` on both split tables and the
  `/patterns?tool=<tool>` header link.
- `web/lib/render-patterns.js` (new): escaped, script-free Patterns page with the
  insight list, filter form, full bucket table, provisional tail and links.
- `web/server.js`: `GET /patterns`, `GET /user/run/:id`, the ownership-scoped
  `getContribution` store query, outcome counters in `PATTERN_SQL` and the route
  entries in the known-path list.
- `web/public/style.css`: card mode at 45rem, sticky desktop header, focus ring,
  40px link targets, base link contrast, insight styles.
- `web/public/user/board.css`: same card mode on the board, sticky header, 40px
  targets and the run-detail layout.
- `web/public/model.css`: inherits the shared card mode; no rule conflict.
- `web/test/ui-readability.test.js` (new, 22 tests).
- `docs/orchestration/reports/pkg-p4-ui-readability.md` (this file).

Incidental, outside the list:

- `web/lib/patterns.js`: `buildBucket` and `combineRows` carry the bucket's
  `passed`, `failed` and `blocked` counts so the Patterns table can show the
  full split. Counts are clamped and always add up to `runs`.
- `web/README.md`: the route summary names `/patterns` and `/user/run/<id>`.

## Layout

Every table wrapper is now `<div class="table-wrap">`; the old `.scroll` class
remains only as a CSS alias. `.table-wrap` is `overflow-x: auto` with the surface
and border. At `max-width: 45rem` (720px) the wrapper releases, the `thead` is
visually hidden, each `tr` becomes a bordered card and each `td` becomes a flex
row whose `::before` prints its `data-label`. Zebra striping is cancelled in card
mode and stays on desktop. Numeric cells keep `.num` right alignment, long model
names keep `overflow-wrap: anywhere`, and table links keep a 2.5rem minimum
height with a visible 3px focus ring. The board card also keeps the private-row
tint off so the card border is readable.

## Clickability

- Leaderboard model cell: `/m/<tool>/<model>`. Tool and effort cells:
  `/leaderboard?tool=<tool>&effort=<effort>`, escaped as `&amp;`.
- User-board task label, including `(no label)`: `/user/run/<id>`.
- Model effort rows: `/leaderboard?tool=<tool>&effort=<effort>`; kind rows:
  `/leaderboard?tool=<tool>&kind=<kind>`.
- Model header: `/patterns?tool=<tool>`.
- Every Patterns bucket: its model page plus tool, effort and kind filter links.

## Run detail

`GET /user/run/:id` requires a session. A signed-out request redirects to
`/user/`; a malformed id or a row outside the caller's claimed keys is a 404
page with a back link. `createStore.getContribution` joins through `user_keys`,
so ownership is enforced in SQL and cannot leak another account's row.

The page shows the full row: task label, date, tool, host, model link, effort,
kind, outcome, rework, tokens, cost, duration, anomaly, signed state, private
state, log path, resume command and the t3 thread link when one is present. The
resume command is the tool name plus `resumeArgs(tool, session)` from
`src/viewers/herdr.js`; a row with no session says `not recorded` instead of
guessing. The current envelope and schema do not carry a session, log path or
thread link, so those three render from the row when a later column supplies
them and degrade to `n/a`/`not recorded` today.

## Patterns page

`GET /patterns` is public and takes `kind`, `effort` and `tool`. It reuses
`patterns.parseFilters`, `patterns.rankBuckets` and `patterns.buildInsights`, so
the page and the JSON endpoint agree on ranking, provisional placement and
sentences. It renders the insight sentences, then every bucket with runs,
passed, failed, blocked, pass rate, 95% interval, cost/pass, anomalies and
confidence. Provisional buckets always follow the ranked rows and keep their
badge. The empty state names every active filter, and a fully unfiltered empty
state keeps the first-upload wording.

## Tests

`web/test/ui-readability.test.js` covers:

1. every rendered table uses `.table-wrap` and never `.scroll`.
2. every data cell carries `data-label`.
3. numeric and wrapping classes.
4. leaderboard model, tool and effort link targets.
5. model effort and kind link targets and the patterns header link.
6. board label links, with and without a label.
7. the full run detail row, log path, resume command and t3 link.
8. another account's row is a 404; unknown and malformed ids are 404s; a
   signed-out request redirects.
9. a missing session renders `not recorded`.
10. detail escaping.
11. patterns insights, every bucket column, model and filter links.
12. provisional placement, the named empty state and the served page.
13. `/patterns` trailing slash redirect and non-GET 405.
14. no inline script or handler on any page.
15. escaping of model, kind and label markup.

## Verification

```
node --test web/test/ui-readability.test.js   # 22 pass
(cd web && npm test)                          # 166 pass
env -u HERDR_ENV ./verify.sh                  # ALL CHECKS PASSED
```

`web/node_modules` and `dashboard/node_modules` are symlinks to the main
checkout so the worktree suites resolve `@simplewebauthn/server` and the
dashboard dependency; both stay ignored.

## Decisions and notes

- The layout brief asks for 720px; the CSS breakpoint is `45rem`, which is 720px
  at the default 16px root size and scales with user font settings.
- Model kind rows already linked to `/leaderboard?kind=`. The leaderboard has no
  kind column or filter, so that query is currently ignored by `parseFilters`
  and the link lands on the tool's full table. Wiring kind into the leaderboard
  would also need fold support, because `model_folds` is keyed without kind; the
  Patterns page filters by kind fully today.
- Outcome counts are added to `PATTERN_SQL` rather than recomputed in the
  renderer, so the table numbers come from the same pass as the rate and cannot
  disagree with it.
- The run detail is a standalone document with `board.css` and no `board.js`:
  it has no actions, so the client bundle is unnecessary.

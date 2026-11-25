# Judge review: UX and information architecture

Scope: the public leaderboard (`web/`), the personal board and settings, the control dashboard
(`dashboard/`), the TUI's community read path, and the docs that describe them.
Read-only. Evidence was produced by reading the source and by three local harnesses: a fake-store
HTTP server for routes, a renderer run for the model page, and the renderer for the provisional
table. Nothing was deployed.

The UX is mostly competent: tables have captions and scoped headers, mobile card modes exist on
the public and personal pages, escaping is consistent, and error states keep the page. The faults
below are navigation and truth problems, not cosmetics.

---

## P0

### 1. The community read path that the product prints is 404
`src/arena.js:275`, `src/arena.js:398-399`, `src/arena.js:455`, `src/board/views.js:836-837`

Every share card and the `arena --help`/import-complete output send people to
`https://roostr.mando.works/leaderboards` and `.../arena/global-summary.json`. The server that owns
that hostname serves only `/leaderboard` (singular) and has no arena JSON
(`web/server.js:886-890`; `web/README.md:26-29`). Measured locally:

```
/leaderboards              404
/arena/global-summary.json 404
/leaderboard               200
```

The second one is the worse half: `roostr arena import --from <file>` is documented as the way to
consume community data, and the file to import cannot be downloaded. `test/arena.test.js:86` locks
the dead URL into the test suite, so tests stay green.

**Fix:** add `GET /leaderboards` → 301 `/leaderboard` (so printed copy keeps working), serve
`/arena/global-summary.json` from the same aggregate (a `by_kind_model`-shaped export), and if that
cannot ship now, change all five strings to `/leaderboard` and remove the summary row from the TUI
until the file exists. Update `test/arena.test.js` to assert a route, not a string.

### 2. The model-page kind table has one fewer cell than its header
`web/lib/render-model.js:70-88` (row) vs `web/lib/render-model.js:99-111` (header)

`splitTable` emits a fixed header with `Median duration` for both split tables, but `kindRow` never
emits that cell. Every kind row is 10 cells under 11 headers, so on desktop every value from
`Cost/pass` rightwards sits under the wrong label and the final `Anomalies` header is empty. Measured
on a rendered page:

```
effort table: th 11, cells/row 11
kind  table: th 11, cells/row 10
```

This is a public data-comparison page, so a shifted column means the numbers literally read wrong:
anomaly counts appear as medians. The card mode hides it because `data-label` is per cell.

**Fix:** give `splitTable` a header list (or a `withDuration` flag) and omit `Median duration` for the
kind table; then assert `th count === cells per row` for each table in `web/test/model-page.test.js`.

---

## P1

### 3. A signed-in visitor to the public leaderboard is told to sign in, with no way back to their board
`web/lib/render.js:190-194`; `web/server.js:886-890`

`/leaderboard` never resolves the session, so the banner always ends in the literal
`<a href="/user/settings">Sign in</a>`. There is no link to `/user/` anywhere on the page (measured:
`has /user/ link: false`). The only direction that exists is board → public (`web/public/user/board.html:18`);
public → personal is missing. A user who signed in to make a run private must re-enter settings and
then find "Your board".

**Fix:** read the session on `/leaderboard` and render `Your board` + `Sign out` when signed in,
`Sign in` only when signed out. Put the same three destinations in one shared header partial for both
pages instead of the current one-way links.

### 4. Kind rows link to a filter the leaderboard silently drops
`web/lib/render-model.js:50, 72`; `web/lib/leaderboard.js:144-155`; `web/lib/render.js:118-130`

Each kind row builds `/leaderboard?tool=...&kind=...`, but `parseFilters` reads only `effort`, `tool`
and `minRuns`, and the leaderboard table has no Kind column. Clicking a Kind row returns a 200 page
filtered by tool only, with nothing on screen naming the kind and no indication the filter was lost.
"no kind" is worse: `leaderboardHref` drops null values, so the link is the unfiltered tool list.

**Fix:** accept `kind` in `parseFilters`/`aggregateQuery` and add a Kind column (required by the
UI-readability brief anyway), or point the row at a kind-aware `/patterns` page once it exists.
Show the active filter as a removable chip.

### 5. On mobile the dashboard never reveals the detail pane after a tap
`dashboard/public/control/app.js:824-856`; `dashboard/public/control/style.css:163-178`

Below 920px the layout is one column: the whole pane/agent list first, then the detail card. `selectPane`
swaps content and re-renders the list but never scrolls, moves focus, or otherwise shows the detail.
The only `scrollIntoView` calls are for the recovery panel (`app.js:1440`) and Muse body
(`app.js:1067`). With dozens of panes, tapping one appears to do nothing.

**Fix:** after a successful `selectPane`, scroll the detail card into view on narrow viewports (and
move focus to its heading); on mobile render detail above the list.

### 6. There is no personal run detail page, so the widest table is the only place to see a run
`web/lib/render-user.js:146-179`; `web/server.js` (no `/user/run/:id` route; measured 404)

The board shows 16 columns per run, but no log path, no resume command, no t3 link, and the task
label is static text (`render-user.js:148-150`). `docs/orchestration/tasks/pkg-p4-ui-readability.md:31-32`
specifies this page; it is still `working` and absent. Users cannot get from "this run failed" to
"here is the command that reruns it".

**Fix:** add the ownership-scoped route and make the label/date one link per row (one link, not a
clickable row, per the accessibility brief).

### 7. The provisional threshold shown on the page is not the threshold used to build the page
`web/server.js:672`; `web/lib/leaderboard.js:127-135`; `web/lib/render.js:172, 143-145`

The split follows `filters.minRuns`, but the section heading and footer hardcode `DEFAULT_MIN_RUNS`.
Measured at `/leaderboard?minRuns=5` with a 10-run row and a 2-run row: the 10-run row is ranked
while the page says `Provisional (under 20 runs)` and `Provisional rows are under 20 runs`.

**Fix:** thread `filters.minRuns` into `renderPage`/`footerHtml`; assert a non-default `minRuns` in
`web/test/leaderboard.test.js:136-142`, which currently only covers 20.

### 8. Two docs describe a different product than the one in the repo
`docs/PLAN.md:7, 34-37, 70-71`; `docs/leaderboards-design.md:3, 42, 72, 119`

The docs specify a separate static `roostr-web` repo: `leaderboards.html`, `leaderboards.js`,
`/leaderboards`, a committed JSON seed, a task-kind recommender, an effort sweet-spot view,
`xhigh → max`, default 5 runs, Vercel with robots/sitemap. The shipped app is a Node server at
`/leaderboard`, no recommender, raw `xhigh`, default 20, no robots/sitemap, and no `roostr-web` in the
workspace. A contributor following the docs reproduces the P0 in item 1.

**Fix:** mark both docs superseded and add `docs/orchestration/shipped-routes.md` with the real route
table; keep the design doc only as history.

### 9. The settings run row declares five columns for six children
`web/public/user/settings.css:197-206`; `web/server.js:739-751`

`grid-template-columns: 1.6fr repeating(3, minmax(4rem, 0.7fr)) auto` is five tracks; `runHtml` emits
six children. The private toggle always wraps to an orphan second row, left-aligned under the model,
instead of the intended right-hand action column. The 46rem mobile block (`settings.css:278-290`) has
the same mismatch.

**Fix:** six tracks (`1.6fr repeat(3, minmax(4rem, .7fr)) auto auto`) or move the button into a cell
that spans the action column; add a layout snapshot.

---

## P2

### 10. The Confidence column is always "high" on the ranked table
`web/lib/leaderboard.js:12-16, 110, 127-131`

Ranked rows are exactly those with `runs >= minRuns` (default 20); `confidenceFor` returns `high`
from 10 runs. Rendered six ranked rows: `high,high,high,high,high,high`. The column is informative
only in the provisional table, which is where readers are told to ignore it.

**Fix:** drop the column, or base confidence on something the split does not already encode (sample
size relative to the winner, interval width).

### 11. Contributor handles link to rows that never show handles
`web/lib/render-model.js:128, 217`; `web/server.js:346-353`; `web/lib/render.js:58-69`

The model page lists key handles and links each to `/leaderboard?tool=x`. The leaderboard shows only
GitHub logins, never key handles, so the click lands on a page where that identity does not appear,
next to a different `@name` vocabulary.

**Fix:** label the column "Keys" vs "GitHub", and filter the leaderboard by handle (or add a
`/handle/<id>` page) instead of by tool.

### 12. "Display name" is promised as public but is never rendered publicly
`web/server.js:764`; `web/public/user/settings.js:167`

Copy: "Public only when you set one; otherwise the handle is shown." `display_name` is used only on
the two personal pages and in the WebAuthn prompt (`grep` across `web/`, `dashboard/public/`,
`src/`). No public page renders it, and the leaderboard renders neither display names nor handles.

**Fix:** show `display_name` (falling back to the handle) in the leaderboard and contributor lists,
or rewrite the copy to say it is personal-only.

### 13. The new-user confirmation is a dead query parameter
`web/public/user/settings.js:123`; `web/server.js:832-841`

Registration redirects to `/user/settings?welcome=1`; `settingsShell` never reads the param. A first
sign-in lands on "Your account" with no confirmation and no next step.

**Fix:** render a one-time welcome panel that names `roostr share status`/`share sync` and the claim
form, or drop the parameter.

### 14. The empty board sends you to settings to claim a key that is claimable on the same page
`web/lib/render-user.js:186` vs `web/lib/render-user.js:82-96`

"Open settings to claim that key" sits below the visible `Claimed keys` panel that already contains
the claim form. Two paths, one of them stale.

**Fix:** keep the command hint, change the link text to "claim it below" (or scroll to the form).

### 15. "Verified share" on the board is always 100%
`web/server.js:570-584, 617-623`; `web/lib/render-user.js:66`

The board joins through `user_keys`, and `claimKey` sets `keys.verified = true`, so every row the stat
counts is verified by construction. It renders `100.0%` for any user with a run.

**Fix:** drop the stat, or compute it against all runs on the device (including unclaimed keys).

### 16. The public empty state has no way forward
`web/lib/render.js:151-155`

With no data, the page says "The first signed upload creates its own key" but names no command, no
install link, and the footer only mentions the cap. A first visitor cannot act.

**Fix:** add `roostr share status` / `roostr share sync` and a repo link to the empty state.

### 17. Tool and effort cells are plain text and model links have no affordance
`web/lib/render.js:88-89`; `web/public/style.css:186-189`

The UI-readability brief requires "all addresses are links, never static text" (line 4) and tool/effort
cells to link (line 28). They do not. Model names are links but `color: inherit; text-decoration: none`,
so nothing signals clickability until hover.

**Fix:** link tool/effort to the filtered leaderboard and underline (or add an arrow) on the model link.

### 18. Dashboard views are body classes only, with no URL
`dashboard/public/control/app.js:2365-2390, 3997-3999`

The Monitor/Approvals/Sessions/Models/Skills pills mutate `body.classList` and nothing else. Reload
always returns to Monitor, Back does not return to the previous view, and no view can be linked or
bookmarked.

**Fix:** keep the view in `location.hash`, restore it on load, and listen for `hashchange`.

### 19. The sticky topbar has no compact mode
`dashboard/public/control/style.css:33-66`; `dashboard/public/control/index.html:10-28`

`position: sticky` plus `flex-wrap` over eight controls (Sidebar, brand, five pills, two links, user,
Sign out) means several permanently pinned rows on a phone, eating most of the viewport before content.
The only media queries are at 560/920/1400px and none address the bar.

**Fix:** collapse the pills into a `<select>` or a scrollable single row under 560px and drop the
secondary links into an overflow menu.

### 20. "verified", "signed", "public" and "private" are used for the same axis
`web/lib/render.js:127`; `web/lib/render-user.js:154-156, 173`; `web/server.js:779`; `web/lib/render-model.js:133-135`

One concept appears as "Signed share" (leaderboard), "Verified share"/"verified key" (settings and
dashboard copy), "signed/unsigned" (row badges) and "public/private" (state). `verified` is also just
"claimed": any key id can be claimed, so "verified" overpromises proof.

**Fix:** pick "claimed key" for the status and "claimed share" for the metric; use "public/private"
only for visibility.

### 21. The model tables share a "Group" header and two different card labels
`web/lib/render-model.js:101` vs `:54, 76`

Desktop header says `Group`; the card labels say `Effort` and `Kind`. Screen readers get the label
from `data-label`, so desktop and mobile readers describe the same column differently.

**Fix:** pass the header label per table (`Effort` / `Kind`).

### 22. Provisional rows render an empty Rank cell
`web/lib/render.js:82`

`rank` is unset for provisional rows, so the cell is emitted blank. In card mode that is a bare
`RANK` line above the model on every provisional row (confirmed in rendered output).

**Fix:** emit a muted `-` or `unranked` when `rank` is undefined.

---

## In flight, worth confirming before ship

`pkg-p4-ui-readability` and `pkg-p5-accessibility` are `working` with no report file. Their scopes
already cover items 6, 17 and the missing skip link/`aria-sort` (`web/lib/render.js:179-208` has no
skip link and its `<main>` has no id, while `/user/settings` does). Confirm those land; do not re-file
them.

---

## What is working, for calibration

- Mobile card modes on the leaderboard and board are real, not a clipped scrollbar; headers are
  visually hidden, not lost (`web/public/style.css:297-363`, `web/public/user/board.css:359-399`).
- Every table has a caption and `scope="col"`; escaping is centralised.
- The signed-out board keeps a usable page and the board's load error still renders navigation
  (`web/lib/render-user.js:43-50`), matching its brief.

---

## The single worst thing

**The product prints a dead community URL and a dead import file** (P0-1). Every share card, the
`arena` help, the import completion message and the TUI screens direct people to
`/leaderboards` and `/arena/global-summary.json`; both 404, so the advertised "download then import"
workflow cannot be completed at all.

## The one check that proves the fix

```bash
for u in leaderboards arena/global-summary.json; do
  curl -s -o /dev/null -w "$u %{http_code}\n" "https://roostr.mando.works/$u"
done
```

Both must return `200` or `301` (no `404`), and `curl -s https://roostr.mando.works/arena/global-summary.json | head -c 1`
must be valid JSON that `roostr arena import --from` accepts.

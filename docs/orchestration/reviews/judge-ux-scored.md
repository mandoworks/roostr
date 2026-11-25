# UX and information architecture — scored

Scores `docs/orchestration/reviews/judge-ux.md` against `RUBRIC.md` instead of starting over.
`judge-ux.md` appeared after this pass began; every one of its findings was re-derived from the
source, and new findings from the independent pass were kept and marked. Nothing was dropped
for taste; one item was downgraded on consequence. Read-only; `main` @ `547e1a7`; no deploy.

Method: source read, a fake-store HTTP server for routes, direct renderer calls for the model
and leaderboard pages, and rendered-DOM counts. The dashboard was spot-checked rather than
fully reviewed.

**Verdict: the report is sound and finds two real P0s that the change analysis missed — a
kind table with one cell fewer than its header (numbers sit under the wrong labels) and a
printed community URL plus import file that both 404. Verified aggregate 1.70, a failed
review. The P0s cap data and UX at 1.**

## Aggregate

| Dimension | Weight | Score | Anchor reason |
|---|---:|---:|---|
| Data correctness | 25% | 1 | P0: `kindRow` emits 10 cells under `splitTable`'s 11 headers, so on desktop the anomaly count renders under `Median duration` and the last header is empty (`web/lib/render-model.js:70-88` vs `:99-111`; measured 11 th / 10 td, effort table 11/11). The advertised import file `/arena/global-summary.json` also 404s (`src/arena.js:398-399`, `web/server.js:886-890`). |
| Security and privacy | 20% | 3 | No security finding in either pass. Strict CSP `default-src 'none'` with `form-action 'self'` and `frame-ancestors 'none'` (`web/server.js:29-38`), CSRF header+origin on every browser write (`server.js:880-882`), output escaped, `HttpOnly`/`Secure`/`SameSite=Lax` cookies (`web/lib/session.js:57-64`), timing-safe MAC (`session.js:44-50`). Deep auth review is another judge's. |
| Reliability and ops | 20% | 2 | Graceful `SIGTERM`/`SIGINT` with `pool.end` (`server.js:1371-1376`) and DB-checking health (`server.js:972-984`); but no `Pool` `'error'` listener (`server.js:1344`), and the analysis ops P0s (firewall persistence, secret manager) are not verified here (`web/README.md:26-27`). |
| UX and accessibility | 15% | 1 | P0 with only a narrow workaround: every share card, `arena` help, import completion and TUI screen print `/leaderboards`, which 404s (`src/arena.js:275,398-399,455`; `src/board/views.js:836-837`). Eight P1s follow; anchor 1 also by count. |
| Verification quality | 10% | 1 | The dead URL is locked by a string-equality test rather than a route call (`test/arena.test.js:86`, `:102`), so CI stays green; no test compares header count to cell count (`web/test/model-page.test.js:222-244` asserts content only). Real rendered-HTML tests exist elsewhere, which keeps it off 0. |
| Clarity and docs | 10% | 2 | P1: two docs describe a separate static repo, `/leaderboards`, a committed seed and a recommender, none of which shipped (`docs/PLAN.md:7,34-37,70-71`; `docs/leaderboards-design.md:3,42,72,119`) — following them reproduces P0-1. Also duplicated panel/status helpers (`web/server.js:688-820`, `web/lib/render-user.js:8-289`). |

Weighted: `0.25 + 0.60 + 0.40 + 0.15 + 0.10 + 0.20 = 1.70`.

## Findings

`J` = from `judge-ux.md`; `N` = added by this pass. Severity is about consequence.

### P0

| # | Sev | Evidence | Consequence | Fix | Proving check |
|---|---|---|---|---|---|
| J1 | P0 | `src/arena.js:275`, `:398-399`, `:455`; `src/board/views.js:836-837`; `web/server.js:886-890` | Every printed community URL (`/leaderboards`, `/arena/global-summary.json`) is 404; the documented "download then `arena import`" workflow cannot be completed. | Route `/leaderboards` → 301 `/leaderboard`, serve the summary from the same aggregate, and change the strings if it cannot ship; assert the route. | Both URLs return 200/301 (curl), the summary parses as JSON and `roostr arena import --from` accepts it. Verified today: `/leaderboards` 404, `/arena/global-summary.json` 404, `/leaderboard` 200. |
| J2 | P0 | `web/lib/render-model.js:70-88` (10 cells) vs `:99-111` (11 headers) | Columns after `Cost/pass` shift; anomaly counts present as median durations and the final header is empty. Wrong public number, hidden on mobile only because `data-label` is per cell. | Give `splitTable` a per-table header list, omitting `Median duration` for kinds. | Assert `th count === cells per row` for both tables. Verified: effort 11/11, kind 11/10. |

### P1

| # | Sev | Evidence | Consequence | Fix | Proving check |
|---|---|---|---|---|---|
| J3 | P1 | `web/lib/render.js:190-194`; `web/server.js:886-890` | `/leaderboard` never reads the session; banner always says "Sign in" and no `/user/` link exists, so public → personal is a dead end. | Resolve the session and render Board/Sign out when signed in; share one header partial. | Signed-in `GET /leaderboard` contains `href="/user/"` and not `>Sign in<`. Verified: no `/user/` link on the page. |
| J4 | P1 | `web/lib/render-model.js:50,72`; `web/lib/leaderboard.js:144-155`; `web/lib/render.js:118-130` | A kind row links to `/leaderboard?...&kind=…`; the leaderboard drops `kind`, returns the tool-only list, and nothing names the lost filter. | Accept `kind` in `parseFilters`/`aggregateQuery` and add a Kind control, or link to a kind-aware `/patterns`; show filters as removable chips. | Two-kind fixture: URL with `kind=feature` returns one row, not two. Verified: `tbody` byte-identical to the unfiltered URL. |
| J5 | P1 | `dashboard/public/control/app.js:824-856`; `dashboard/public/control/style.css:163-178` | Under 920px the detail card is below the whole list; `selectPane` renders but never scrolls or focuses, so a tap looks like nothing happened. | Scroll the detail card into view and focus its heading on narrow viewports; put detail above the list on mobile. | A 375px tap on pane 20 moves the detail card into the viewport and focus lands on its heading. Verified: only `scrollIntoView` calls are at `app.js:1067,1440`. |
| J6 | P1 | `web/lib/render-user.js:146-179`; no `/user/run/:id` route | The 16-column board is the only run view; no log path, resume command or t3 link, and the label is static text. | Add the ownership-scoped route and link the label/date per row. | `/user/run/<owned id>` 200s for the owner, 404s for another user's id. Verified: `/user/run/abc` 404. |
| J7 | P1 | `web/server.js:672`; `web/lib/leaderboard.js:127-135`; `web/lib/render.js:172`, `:143-145` | The split honours `filters.minRuns`, the heading and footer hardcode 20. At `minRuns=5` a 10-run row is ranked while the page says "under 20 runs". | Thread `filters.minRuns` into `renderPage`/`footerHtml`. | At `minRuns=5` the heading and footer say 5. Verified: both still say 20. |
| J8 | P1 | `docs/PLAN.md:7,34-37,70-71`; `docs/leaderboards-design.md:3,42,72,119` | Docs specify a static `roostr-web` repo, `/leaderboards`, a seed file, a recommender and default 5 runs; the shipped app is a Node server, no recommender, default 20. Following the docs reproduces P0-1. | Mark both superseded and add a shipped route table. | A new route appears in the table in the same commit as its code; docs no longer name a missing repo. |
| N1 | P1 | `web/server.js:839`, `:1127`; `web/public/user/settings.html:21` | Signed-in `/user/settings` renders the logout button with `hidden` (`signedOut ? '' : ' hidden'` is inverted), so the account page cannot end the session; pending state shows Sign out with no session. | Pass a positive `signed` flag, or always render and hide only with no session. | Signed-in settings has no `hidden` on the logout button and the click clears the cookie. Verified: `data-action="logout" hidden`. |
| N2 | P1 | `web/lib/render-user.js:8-10`, `:93`, `:220`, `:228`; `web/server.js:773`, `:792`, `:805` | Every panel emits `id="status"`; 2 duplicate ids on `/user/` with a run, 3 on settings. `getElementById` always picks the first, so a private-toggle message appears in "Claimed keys"/"Display name", off-screen on mobile. | One `#status` near `<main>` or per-panel ids. | One `id="status"` per page and the message renders beside the toggled row. Verified: 2 and 3. |

### P2

| # | Sev | Evidence | Consequence | Fix | Proving check |
|---|---|---|---|---|---|
| J9 | P2 (was P1) | `web/public/user/settings.css:197-206`, `:280`; `web/server.js:739-751` | Five grid tracks for six children; the private button wraps to an orphan row. Usable, so downgraded. | Six tracks or span the action cell. | A layout snapshot at 375 and 1024 keeps the button on the row. |
| J10 | P2 | `web/lib/leaderboard.js:12-16,110,127-131` | Ranked rows are all ≥20 runs and `high` starts at 10, so the Confidence column is `high` for every ranked row; only provisional rows vary. | Drop it or base it on interval width. | Rendered ranked table does not contain three identical values in every row. Verified: all `high`. |
| J11 | P2 | `web/lib/render-model.js:128,217`; `web/server.js:346-353`; `web/lib/render.js:58-69` | Contributor handles link to `/leaderboard?tool=x`, but the leaderboard shows GitHub logins, never key handles; the identity is absent at the destination. | Label "Keys" vs "GitHub" and filter by handle, or add a handle page. | Two handles produce two distinct destinations that display that handle. |
| J12 | P2 | `web/server.js:764`; `web/public/user/settings.js:167` | Copy promises display name is public; `display_name` is only used on personal pages and in the WebAuthn prompt. | Render it publicly with a handle fallback, or say personal-only. | A set display name appears on the leaderboard or the copy changes. |
| J13 | P2 | `web/public/user/settings.js:123`; `web/server.js:832-841` | `?welcome=1` is emitted; `settingsShell` never reads it, so registration has no confirmation. | Read it and show a one-time welcome with the share commands. | `GET /user/settings?welcome=1` shows the welcome panel. |
| J14 | P2 | `web/lib/render-user.js:186` vs `:82-96` | The empty state links to settings to claim a key, below a Claimed keys panel that already has the form. | Say "claim it below" or scroll to the form. | The empty state names the on-page form. |
| J15 | P2 | `web/server.js:570-584,617-623`; `web/lib/render-user.js:66` | The share is 100% by construction: the query joins `user_keys` and `claimKey` sets `verified`; every counted run is claimed. | Drop the stat or count all device runs including unclaimed keys. | A user with one unclaimed run shows below 100%. |
| J16 | P2 | `web/lib/render.js:151-155` | The public empty state says a signed upload creates a key but names no command or install path. | Add `roostr share status`/`share sync` and a repo link. | The empty state contains both commands. |
| J17 | P2 | `web/lib/render.js:88-89`; `web/public/style.css:186-189` | Tool/effort are plain text, and the model link is `color: inherit; text-decoration: none`, so nothing signals it is clickable until hover. | Link tool/effort and underline or mark the model link. | Tool and effort cells are anchors; the model link is distinguishable at rest. |
| J18 | P2 | `dashboard/public/control/app.js:2365-2390`, `:3997-3999` | View pills only mutate `body.classList`; reload returns to Monitor, Back skips views, and no view is linkable. | Keep the view in `location.hash` and restore on load. | Reload keeps the view; Back returns to the previous one. |
| J19 | P2 | `dashboard/public/control/style.css:33-66`; `dashboard/public/control/index.html:10-28` | Sticky `flex-wrap` topbar with eight controls pins several rows on a phone. No media query under 560 addresses it. | Collapse pills into a select or one scrollable row. | At 375px the bar is one row and content is above the fold. |
| J20 | P2 | `web/lib/render.js:127`; `web/lib/render-user.js:154-156,173`; `web/server.js:779`; `web/lib/render-model.js:133-135` | One axis is "signed", "verified", "claimed", "public", "private"; "verified" overpromises since any key can be claimed. | "Claimed key" for status, "claimed share" for the metric. | No page uses "verified" for a claim state. |
| J21 | P2 | `web/lib/render-model.js:101` vs `:54,76` | The header says `Group`; card labels say `Effort`/`Kind`, so desktop and mobile readers describe the column differently. | Pass the label per table. | Header text matches the card label. |
| J22 | P2 | `web/lib/render.js:82` | Provisional rows emit an empty Rank cell, shown as a bare "RANK" line on cards. | Emit a muted `-` or `unranked`. | Provisional rows contain a non-empty rank cell. Verified: empty. |
| N3 | P2 | `web/server.js:884`; `web/public/user/board.html:15`; `web/README.md:3` | `/` redirects to `/user/`, so the canonical host opens "Your board" with a sign-in form and no ranked table; the public purpose is one unlabeled click away. | `/` → `/leaderboard`, or make the landing offer both. | `GET /` 302s to `/leaderboard` and that body has `Ranked runs`. |
| N4 | P2 | `web/server.js:1296-1298` | 404/405 are `text/plain` "not found"/"method not allowed", while a model 404 is a styled page with a back link (`web/lib/render-model.js:351-381`). | One styled error page linking `/leaderboard`. | `GET /nope` returns HTML with `href="/leaderboard"`. |
| N5 | P2 | `web/lib/render.js:74`; `web/lib/render-model.js:46`; `web/public/style.css:232-243` | The anomaly badge explains itself only via `title` and `cursor: help`; not focusable, so keyboard and touch users never see it. | `tabindex="0"` plus `aria-label`, or a footnote. | The badge is tab-reachable with an accessible name. |
| N6 | P2 | `web/lib/render.js:207` | The legend renders only when ranked `rows.length` exists, so a provisional-only page explains neither first-try pass, signed share nor anomalies. | Render the legend when either table has rows. | `renderPage({rows:[],provisional:[r]})` includes `class="legend"`. Verified: absent. |
| N7 | P2 | `web/public/style.css:316-323`, `:351-358` | Mobile clips the `<thead>` but keeps it in the accessibility tree while `td::before` repeats the label, so a reader may hear each label twice. | Emit an `aria-hidden` label span instead of pseudo-content. | One phone-reader pass reads each cell label once. Unknown in practice (no AT available). |

## Strengths that should not regress

1. **Card modes are real, not a clipped scrollbar.** Headers are visually hidden and cells are
   relabelled at the breakpoint on both public and personal tables
   (`web/public/style.css:297-363`, `web/public/user/board.css:359-399`).
2. **The signed-out board stays usable and the load error keeps navigation**
   (`web/lib/render-user.js:43-50`), and the empty board gives exact `roostr share` commands
   (`:182-189`).
3. **Contrast and focus.** Every foreground/background pair measured ≥6.17:1 in both schemes;
   focus-visible rings are explicit on the app pages (`web/public/user/board.css:97-102`), and
   status uses words, not colour alone.

## The single worst thing

**The product prints a dead community URL and a dead import file.** It appears on every share
card, the `arena` help, the import-complete message and the TUI community panel; both 404, so
the advertised download-then-import workflow cannot be completed, and `test/arena.test.js`
asserts the string so the suite never notices.

**One proving check:**

```bash
for u in leaderboards arena/global-summary.json; do
  curl -s -o /dev/null -w "$u %{http_code}\n" "https://roostr.mando.works/$u"
done
```

Both must be 200/301, and `curl -s .../arena/global-summary.json | head -c 1` must be valid JSON
that `roostr arena import --from` accepts.

## Unknowns

- Screen-reader behaviour behind N7; no AT was available.
- Whether the `dashboard/public/control` copy is what production serves — `config.publicDir`
  points at `dashboard/public` (`dashboard/src/config.js:37`), but the static `/agents` tree is
  external, so a deployed copy may differ.
- Ops P0s 4 and 5 (iptables persistence, secret manager) and the full dashboard/TUI review;
  only the cited dashboard functions were checked.
- `pkg-p4-ui-readability` and `pkg-p5-accessibility` are uncommitted; the former would address
  J4/J6/J17 and N6. Not scored.
- Production row volume and real-device layout for J9/N5/N7.

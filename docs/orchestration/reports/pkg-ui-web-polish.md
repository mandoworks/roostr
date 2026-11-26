# Report: pkg-ui-web-polish

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-ui-web-polish.md`.
Status: Complete.

## Summary

All fifteen open public-web P2 items (J9 to J17, J20 to J22, N5 to N7) were
reproduced against the current tree, then fixed or confirmed. The personal
share stat that could only read 100 percent is gone, a contributor handle now
carries to a leaderboard page that names it, the settings page tells the truth
about the display name, the anomaly badge is reachable by keyboard, the legend
explains a provisional-only page, and card mode leaves one label per cell. Two
public stylesheets, five lib files and the settings page were touched. No
schema, session or `src/` file changed, and the public pages stay script free.

## Item by item

Each line names the state on the current tree, the change, and the proving
test in `web/test/ui-polish.test.js` unless noted.

### A. Truth and wording

1. **J10 confidence column (reproduced, fixed).** `buildRow` set
   `confidence: confidenceFor(runs)`; every ranked row is at least `minRuns`
   (20) so every ranked row read `high`. Removed the Confidence header and cell
   from `render.js`; the column carried no information. Proof: `J10 the
   leaderboard drops the always-high confidence column` and `J10 every
   leaderboard header equals its card label`.
2. **J11 contributor identity (reproduced, fixed).** `render-model.js` linked
   each handle to `/leaderboard?tool=<tool>`, a page that shows GitHub logins
   and never the handle. `parseFilters` now accepts `handle`,
   `server.js::aggregateQuery` joins `keys k on k.id = pc.key_id` and filters
   `k.handle`, folds are excluded when a handle is set (no per-key handle
   survives a fold), the leaderboard renders a removable chip and a heading
   naming the handle, and the contributor and recent-run links point at
   `/leaderboard?tool=<tool>&handle=<handle>`. Proof: `J11 a contributor handle
   links to the leaderboard with that handle` and `J11 a handle filter joins
   keys, names the handle and excludes folds`.
3. **J12 display name (reproduced, fixed).** The settings copy said the name is
   public; it is used on personal pages and the passkey prompt only. Now: "Shown
   on your own pages and in the passkey prompt. The public leaderboard shows the
   key handle, not this name." Proof: `J12 settings does not promise a public
   leaderboard name`.
4. **J15 always-100-percent share (reproduced, fixed).** The board counts only
   claimed keys, so `verifiedShare` was 100 percent by construction. Dropped
   the stat and its hint from `render-user.js::statsPanel` rather than count
   unclaimed runs. Proof: `J15 the personal board has no always-100-percent
   share stat`.
5. **J20 claim wording (reproduced, fixed).** Replaced "verified" with
   "claimed" in the leaderboard legend, the model legend, the model `Signed
   share` fact, and the settings GitHub panel; the board stat carrying the
   wording was removed with J15. `verified` is kept for skill verification.
   Proof: `J20 no public page calls a claimed key or share "verified"`.
6. **J21 model header (reproduced, fixed).** The effort table header read
   `Group` while its cards read `Effort`. Passed `{ group: 'Effort' }`, matching
   the kind table. Proof: `J21 the effort and kind headers equal their card
   labels` (every header equals the matching `data-label`).
7. **J22 empty rank (already fixed, locked).** `rowHtml` already rendered `n/a`
   for a null rank. Kept it non-empty and added a test. Proof: `J22 a
   provisional row renders n/a in the rank cell`.

### B. Settings and onboarding

8. **J9 settings row grid (reproduced, fixed).** `.run` had
   `1.6fr repeating(3, ...) auto` (five tracks) for six children (`model`,
   outcome tag, two meta spans, state tag, button), so the action wrapped to a
   second row. Gave the action its own track: `1.6fr repeat(4, minmax(4rem,
   0.7fr)) auto` (six tracks). Proof: `J9 the settings run grid has a track for
   every child` (six direct children, four middle tracks plus name and action).
9. **J13 welcome (reproduced, fixed).** `settings.js` redirected a fresh claim
   to `/user/settings?welcome=1` and `settingsShell` ignored it. The settings
   route now prepends a server-rendered welcome panel naming `roostr share
   status` and `roostr share sync` with a link to the run list. No script added.
   Proof: `J13 a fresh claim gets a server-rendered welcome panel`.
10. **J14 claim empty state (already truthful, locked).** The board keys panel
    says "No key is claimed yet" beside the on-page claim form and the runs
    empty state names both commands and links `/user/settings`; the settings run
    list now says "Claim a share key below". Proof: `J14 the board empty state
    names the commands and the settings link` and `J14 the settings empty run
    list points at the on-page form`.
11. **J16 public empty state (reproduced, fixed).** The unfiltered leaderboard
    empty state was generic ("The first signed upload creates its own key"). It
    now names `roostr share status` and `roostr share sync` and links
    `https://github.com/mandoworks/roostr`; the filtered state links a reset.
    Proof: `J16 the public empty state names both commands and links the repo`.

### C. Accessibility

12. **J17 link affordance (reproduced, fixed).** `.model-link` had
    `text-decoration: none` and an underline only on hover/focus. It is now
    underlined at rest (`text-decoration: underline`), and `.github` gained the
    same. Proof: `J17 the model link is underlined at rest`. Evidence, the rule
    now: `.model-link { color: inherit; text-decoration: underline;
    text-decoration-thickness: 1px; text-underline-offset: 2px; }`.
13. **N5 anomaly badge (reproduced, fixed).** The badge explained itself with
    `title` only. It now carries `tabindex="0"` and keeps its `sr-only` count,
    so keyboard and touch users reach it and it has an accessible name. Applied
    to the leaderboard, model and board badges. Proof: `N5 the anomaly badge is
    focusable and carries an accessible name`. Evidence:
    `<span class="anomaly" title="duration or rework outside the normal range"
    tabindex="0">3<span class="sr-only"> anomalous runs</span></span>`.
14. **N6 legend (reproduced, fixed).** The legend rendered only when ranked rows
    existed. It now renders when either the ranked table or the provisional
    block has rows. Proof: `N6 the legend renders when either table has rows`.
15. **N7 mobile label duplication (reproduced, fixed).** In card mode the
    visually clipped `thead` stayed in the accessibility tree while `td::before`
    repeated the label. The mobile `thead` rule in `style.css` now sets
    `visibility: hidden`, which removes the header row from the accessibility
    tree without `display: none`; the `clip-path` and the per-cell
    `content: attr(data-label)` remain, so one label per cell. Proof: `N7 the
    mobile header leaves the accessibility tree and cells keep labels`.

## Owned files changed

- `web/lib/render.js`: dropped the Confidence header/cell, `claimed` wording,
  `tabindex="0"` on the anomaly badge, legend when either table has rows, a
  handle chip + heading + hidden form input, and the truthful public empty
  state.
- `web/lib/leaderboard.js`: `parseFilters` accepts and bounds `handle`.
- `web/lib/render-model.js`: `{ group: 'Effort' }`, handle in contributor and
  recent-run links, `claimed` wording, `Signed share` fact, focusable anomaly
  badge.
- `web/lib/render-user.js`: dropped the always-100-percent share stat, focusable
  anomaly badge.
- `web/server.js`: `aggregateQuery` joins `keys` for a handle and excludes
  folds, the server-rendered welcome panel, and the display-name and GitHub
  copy.
- `web/public/style.css`: model-link and GitHub underlines at rest, chip and
  heading styles, mobile `thead` leaves the accessibility tree.
- `web/public/user/settings.css`: `.run` grid gains the action track.
- `web/test/ui-polish.test.js` (new): 19 tests.
- `docs/orchestration/reports/pkg-ui-web-polish.md` (this file).

## Touching edits outside the owned list

These tests encoded the exact behaviour the brief asks to change, so they were
updated with the fix:

- `web/test/leaderboard.test.js`: the `parseFilters` shape assertions gained
  `handle: null` (and a handle case), and the column list dropped `Confidence`
  and now asserts it is absent.
- `web/test/user-board.test.js`: the totals test dropped the
  `<dt>Verified share</dt><dd>100.0%</dd>` assertion and now asserts the stat
  and the 100 percent value are absent.

`web/public/user/board.css` was left alone: it is owned by
`pkg-p5-accessibility`, and N7 is fixed for the `style.css`-governed public
pages (leaderboard, model, patterns, skills). The personal board still clips its
card-mode header; see Deferred.

`web/node_modules` and `dashboard/node_modules` were installed in the worktree
(both ignored) so the suites resolve `@simplewebauthn/server`; without them the
two passkey auth tests and the root dashboard-backed tests fail on a missing
module, not on this work.

## Deferred and noted

- **`/patterns` still has a Confidence column.** `render-patterns.js` renders
  the same `confidenceFor(runs)` label (always `high` for a ranked bucket). That
  file is owned by `pkg-p7-web-filters` per `consolidated-2026-11-25.md` and is
  outside this package, so it was not touched. Smallest next step: delete the
  `Confidence` `th` and the `confidence` cell in `web/lib/render-patterns.js`,
  mirroring this change.
- **J20 casing of the leaderboard share label.** The public column and model
  fact use `Signed share`; the brief says to replace "verified" with "claimed"
  and the existing label never said "verified", so it was left as the
  already-shipped `Signed share` and only the legend wording moved to
  "claimed". Smallest next step, if a uniform term is wanted: rename the column
  and fact to `Claimed share`.

## Verification

Exact commands, run from the package worktree (`.worktrees/pkg-ui-web-polish`, repo relative):

- `node --test web/test/ui-polish.test.js`: 19 tests, 19 pass, 0 fail.
- `node --test web/test/*.test.js`: 262 tests, 262 pass, 0 fail.
- `npm test --prefix web`: 262 tests, 262 pass, 0 fail.
- `env -u HERDR_ENV ./verify.sh --public`: `ALL CHECKS PASSED` (syntax check of
  every script, core tests, dashboard tests, web tests, the manifest, the zero
  dependency audit, public repo hygiene and the standalone smoke read).

`verify.sh` reports the root `test/*.test.js` suite against
`dashboard/src/auth.js`, which needs `@simplewebauthn/server`; `dashboard` deps
were installed so the run is green. No failure was in `src/board` or
`test/tui-*`.

## Rendered evidence for the accessibility items

- **N5 badge (leaderboard):**
  `<span class="anomaly" title="duration or rework outside the normal range" tabindex="0">3<span class="sr-only"> anomalous runs</span></span>`
- **N6 legend:** `renderPage({ rows: [], provisional: [row] })` contains
  `class="legend"`; `renderPage({ rows: [], provisional: [] })` does not.
- **N7 mobile CSS:** in `style.css` under `@media (max-width: 45rem)`,
  `thead { position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip-path: inset(50%); white-space: nowrap; visibility: hidden; }` while
  `td::before { content: attr(data-label); ... }` stays; a rendered card cell
  still carries `data-label="Rank"`.
- **J17 link:** `.model-link { color: inherit; text-decoration: underline;
  text-decoration-thickness: 1px; text-underline-offset: 2px; }`, and a row
  renders `<a class="model-link" href="/m/opencode/model">`.

## Unknowns

- No browser or screen reader was run; the accessibility checks are a DOM, CSS
  and rendered-HTML audit, not a listening pass. `visibility: hidden` removes
  the header from the accessibility tree per the CSS visibility spec, but it was
  not confirmed with NVDA or VoiceOver.
- The handle filter's SQL join was asserted at the query-string level
  (`join keys k on k.id = pc.key_id`, `k.handle = $n`) and through a fake store,
  not against live Postgres.

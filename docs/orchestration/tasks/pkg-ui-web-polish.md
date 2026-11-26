# Package Brief: `pkg-ui-web-polish`

## Objective

Close the open public-web P2 items from
`docs/orchestration/reviews/consolidated-2026-11-25.md` (J9 to J22 and N5 to
N7) on the current tree. Every item must be reproduced before it is changed. If
an item is already fixed, record the proof and do not churn.

## Reproduce first

Read the current renderers and tests. For each numbered item below, write one
line in the report: `reproduced` with evidence, or `already fixed` with the
proof. The consolidated review is from 2026-11-25 and several items have moved.

## A. Truth and wording

1. **J10 confidence column.** `confidenceFor(runs)` returns `high` at 10 runs,
   but ranked rows are always at least `minRuns` (default 20), so every ranked
   row reads `high`. Either remove the Confidence column and its header, or
   base the label on the interval width so ranked rows can differ. Prefer
   removal if the column carries no information. Test: a ranked fixture does
   not render three identical confidence values in every row, or the column is
   absent.
2. **J11 contributor identity.** `web/lib/render-model.js` links each
   contributor handle to `/leaderboard?tool=<tool>`, but the leaderboard shows
   GitHub logins, never key handles, so the destination does not show the name
   that was clicked.
   Preferred fix: accept `handle` in `web/lib/leaderboard.js::parseFilters`,
   filter the live aggregate by `k.handle` in `web/server.js::aggregateQuery`
   (join `keys k on k.id = pc.key_id`), exclude folds when a handle is set the
   same way `kind` excludes them, render a removable filter chip and a heading
   naming the handle, and point contributor links at `/leaderboard?tool=<tool>&handle=<handle>`.
   If that is larger than the package allows, stop linking and label the values
   as key handles with a truthful note. Test: two handles produce distinct
   destinations and each destination names the handle.
3. **J12 display name.** The settings copy implies the display name is public,
   but it is only used on personal pages and in the WebAuthn prompt. Prefer the
   copy fix: say it is shown on your own pages and in the passkey prompt, while
   the public leaderboard shows the key handle. Update every place that makes
   the stronger claim. Test: the settings HTML does not promise a public
   leaderboard name unless the name is actually rendered there.
4. **J15 always-100-percent share.** The personal board's "Verified share" is
   100 percent by construction because the board only counts claimed keys. Drop
   the stat and its hint, or count all device runs including unclaimed keys.
   Dropping is acceptable and preferred. Test: a one-unclaimed-run fixture does
   not show a 100 percent share stat.
5. **J20 claim wording.** Replace "verified" with "claimed" wherever it
   describes a key or a share: public legend, user board stat, model page fact
   and any table label. Keep `verified` for skill verification, which is a
   different concept. Test: no public page uses "verified" for a claim state.
6. **J21 model header.** The effort table header says `Group` while its cards
   say `Effort`. Pass `{ group: 'Effort' }` to the effort split table, matching
   the kind table. Test: header text equals the card label for both tables.
7. **J22 empty rank.** Verify the current rank cell for a provisional row. It
   now renders `n/a`; keep it non-empty and add a test that locks it.

## B. Settings and onboarding

8. **J9 settings row grid.** Check whether the current `.run` grid still has
   five tracks for six children. If it is already a table or already one row,
   record the proof and skip. If it is still broken, give the action cell its
   own track or span it.
9. **J13 welcome.** `settings.js` redirects a fresh claim to
   `/user/settings?welcome=1`, but `settingsShell` never reads it. Render a
   one-time welcome panel when the query param is present, naming
   `roostr share status` and `roostr share sync`, with a link to the run list.
   Keep the page script-free; this is server-rendered. Test: `GET
   /user/settings?welcome=1` contains the welcome panel and both commands.
10. **J14 claim empty state.** Verify the empty state. It now points at the
    settings page; if it names the on-page form or is otherwise truthful,
    record the proof.
11. **J16 public empty state.** Verify the leaderboard empty state names
    `roostr share status` and `roostr share sync` and links the repo. If already
    fixed, record the proof.

## C. Accessibility

12. **J17 link affordance.** Verify the model link is distinguishable at rest.
    Tool and effort are anchors now; the model link must not rely on hover
    alone. Add an underline, marker or equivalent at rest if needed.
13. **N5 anomaly badge.** The badge explains itself only with `title`, so
    keyboard and touch users never see it. Make it focusable with an accessible
    name, or add a visible footnote. Test: rendered HTML has `tabindex="0"` and
    an accessible label on the badge.
14. **N6 legend.** The legend renders only when ranked rows exist, so a
    provisional-only page explains nothing. Render it when either table has
    rows. Test: `renderPage({ rows: [], provisional: [row] })` contains
    `class="legend"`.
15. **N7 mobile label duplication.** In card mode the visually clipped `thead`
    stays in the accessibility tree while `td::before` repeats the label. Remove
    the header from the accessibility tree in card mode, for example
    `thead { display: none }` under the mobile media query, or emit an
    `aria-hidden` label span. Prefer the smaller change that leaves one label
    per cell. Test: the mobile CSS rule exists and a rendered card cell still
    carries its `data-label`.

## Owns

- `web/lib/leaderboard.js`
- `web/lib/render.js`
- `web/lib/render-user.js`
- `web/lib/render-model.js`
- `web/server.js`
- `web/public/style.css`
- `web/public/model.css`
- `web/public/user/settings.css`
- `web/public/user/settings.js`
- `web/test/ui-polish.test.js` (new)
- `docs/orchestration/reports/pkg-ui-web-polish.md`

Do not edit `web/lib/session.js`, `web/lib/auth.js`, `web/schema*.sql` or any
`src/` file. If a fix needs a schema change, stop and report it.

## Verification

- `node --test web/test/ui-polish.test.js`
- `node --test web/test/*.test.js`
- `npm test --prefix web`
- `env -u HERDR_ENV ./verify.sh --public`

If `verify.sh` fails only in `src/board`, `test/tui-*` or untracked docs outside
`owns`, report it as concurrent work and do not touch it.

## Constraints

- Zero em-dashes.
- Public pages stay script-free. No inline script, no external font, no new
  dependency.
- Escape every value with the existing `escapeHtml`.
- Keep the existing CSP and read-only public behaviour.
- Keep the server-rendered tests fast and free of a real database; use the
  existing fake-store patterns.

## Report

Write `docs/orchestration/reports/pkg-ui-web-polish.md` with:

- one line per numbered item: reproduced or already fixed, the change, and the
  proving test;
- any item deferred with the reason and the smallest next step;
- the exact test commands and results;
- the rendered HTML or CSS evidence for the accessibility items.

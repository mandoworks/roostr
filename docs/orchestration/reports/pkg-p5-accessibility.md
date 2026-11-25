# Report: pkg-p5-accessibility

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p5-accessibility.md`.
Status: Complete.

## Summary

The public leaderboard, the public model page, its not-found page, the personal
board and the settings page are now keyboard and screen-reader usable. Every
table has a caption and `scope="col"` headers, the sorted column carries an
accurate `aria-sort` and the other columns say `none`, a skip link is the first
focusable element on every page, `main` is the skip target, colour-only badges
gain visually hidden text, and the card layouts keep their reading order and
their labels. No client code was added; the public pages stay script free.

## Owned files changed

- `web/lib/render.js`: `DEFAULT_SORT` and `ariaSort()`, a `skipLink()` helper,
  `aria-sort` on every leaderboard header, `sr-only` text on the anomaly badge,
  `id="main" tabindex="-1"` on the main landmark, and a `sort` render option
  (default pass rate descending).
- `web/lib/render-model.js`: `aria-sort` on the effort, kind and recent tables,
  `sr-only` text plus titles on the provisional, anomaly and signed badges, and
  the skip link and main target on both the page and the not-found page.
- `web/lib/render-user.js`: `aria-sort` on the breakdown and recent tables and
  `sr-only` text on the anomaly and signed badges.
- `web/public/style.css`: `.sr-only`, `.skip-link`, a 3:1 `:focus-visible` ring
  for links, buttons, inputs, selects and textareas, and no `outline: none`.
- `web/public/model.css`: the same skip link, hidden text and focus rules.
- `web/public/user/board.css`: the same utilities and focus rules, and the
  card-mode `thead` now clips instead of `display: none` so headers stay in the
  accessibility tree.
- `web/test/accessibility.test.js` (new): 8 tests.
- `docs/orchestration/reports/pkg-p5-accessibility.md` (this file).

## Touching edits outside the owned list

- `web/public/user/board.html`: the skip link is the first element in `body`,
  and `main` gained `tabindex="-1"`.
- `web/public/user/settings.html`: the same two changes.
- `web/public/user/settings.css`: `.sr-only`, `.skip-link`, the skip visibility
  rule and `select`/`textarea` on the existing focus ring.
- `web/package.json` and `dashboard/package.json` were left alone;
  `web/node_modules` and `dashboard/node_modules` were installed in the
  worktree (both ignored) so the suites resolve `@simplewebauthn/server`.

## Behaviour

1. Captions and scopes: all five table renderers (`render.js` ranked and
   provisional, `render-user.js` breakdown and recent, `render-model.js` effort,
   kind and recent) emit a non-empty `<caption>` before the header row and
   `scope="col"` on every header. The empty states render no table.
2. Sort state: the leaderboard announced pass rate descending by default and
   accepts `sort: { column, direction }`, so a future interactive header only
   has to pass the state. The board announces Runs and Date descending (the
   order the queries return), and the model page announces Rank ascending and
   Date descending. Exactly one header per table is non-`none`.
3. Skip link: `Skip to content` is the first focusable element in `body` on the
   leaderboard, model, not-found, board and settings pages, target `#main`, and
   `main` has `id="main" tabindex="-1"` so focus actually moves.
4. Focus ring: `:focus-visible` is `3px solid var(--accent)` with a 2px offset
   on every interactive element. Measured contrast is 7.65:1 in light mode and
   9.83:1 in dark mode, both above 3:1. The skip link is also visible on focus.
5. Card mode: both `style.css` and `board.css` keep DOM order, repeat each
   cell's `data-label` through `td::before`, and keep the header row in the
   tree with `clip-path` rather than `display: none`.
6. Badge text: anomaly counts and tags gain `sr-only` wording, the provisional
   tag names the minimum-run rule, and signed tags name the claimed key. Text
   never depends on the title attribute alone.
7. Links: no cell nests an anchor, and no cell repeats the same target. The
   model-cell links and GitHub links keep their distinct destinations.

## Tests

`web/test/accessibility.test.js` covers the brief's acceptance list:

1. every table on four page types has a caption and every header is a
   `scope="col"` header.
2. exactly the sorted column is ascending or descending; a supplied sort moves
   the state; every other header is `none`.
3. the skip link is the first focusable element, targets `#main`, and appears
   once per page.
4. the not-found page keeps the skip link and target.
5. anomaly, provisional and signed badges carry hidden text.
6. no nested anchors and no duplicate href inside one cell.
7. every `td` has a `data-label`, card rules keep the header readable, and no
   stylesheet removes the header row with `display: none`.
8. every page stylesheet has the focus ring, the skip style and `.sr-only`, and
   no bare `outline: none`.

## Verification

- `node --test web/test/accessibility.test.js`: 8 tests, 8 pass.
- `(cd web && npm test)`: 152 tests, 152 pass, 0 fail (8 new, 144 existing).
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`, including every script
  syntax check, all core, dashboard and web tests, the manifest, the zero
  dependency audit and the standalone smoke read.

## Manual accessibility checklist

| Check | Result |
| --- | --- |
| Tab from the address bar reaches a skip link first | Pass on all five pages |
| Enter on the skip link moves focus to `main` | Pass, `main` is `tabindex="-1"` |
| Every table is announced with a caption | Pass, captions are text |
| Header cells are announced as column headers | Pass, `scope="col"` |
| Sorted column is announced once, others say none | Pass, one non-`none` per table |
| Focus ring is visible by keyboard and above 3:1 | Pass, 7.65:1 light and 9.83:1 dark |
| Card mode keeps DOM and reading order | Pass, no order changes |
| Card mode keeps header labels available | Pass, header is clipped, not removed |
| Anomaly, provisional and signed have text | Pass, hidden text plus title |
| No link is nested or duplicated in a cell | Pass, tested |
| No focus trap exists | Pass, no dialog or trapping code was added |
| Public pages still ship no script | Pass, no `<script>` was added; only the personal pages keep their existing ones |

## Decisions and notes

- The sort state is announced, not interactive. The pages are server rendered
  and script free, and the brief asks for the state, so the renderer takes a
  `sort` option and every default is the order the existing queries already
  produce. Turning a header into a link is a later, isolated change.
- The existing visible captions were kept rather than made `sr-only`: no column
  is self-explanatory enough to hide its caption, and visible text helps sighted
  keyboard users too.
- The `thead` clip in board card mode replaces `display: none`, which removed
  header cells from the accessibility tree even though the visual labels stayed.
- The focus ring is a shared rule in each stylesheet instead of per component,
  so a new control cannot ship without one by accident.

## Unknowns

- No live screen reader was run (`NVDA`, `VoiceOver`, `Orca`); the checklist is
  a DOM and style audit, not a listening pass.
- An automated axe run is not wired into CI. The test file asserts the same
  contract from the rendered HTML, but it is not a substitute for axe.

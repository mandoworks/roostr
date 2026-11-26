# Package report: `pkg-ui-orch-hierarchy`

Dashboard monitor hierarchy, hash views and phone top bar.

Status: complete. All owned files changed, all required tests pass.

Worktree: `/home/ubuntu/workspace/roostr/.worktrees/pkg-ui-orch-hierarchy`
Branch: `crew/pkg-ui-orch-hierarchy`

## 1. Reproduced behaviours (before the change)

Read from the files at the line numbers below, in this worktree.

1. Sidebar grouping ignored the orchestrator role.
   `dashboard/public/control/app.js` `renderPaneList` started at line 388 and ran to
   line 515. It grouped panes by workspace, then tab, then pane (lines 427 to 435),
   and never read a registry `role` or `parentId`. An orchestrator pane was rendered
   by the same `buildPaneButton` as any other pane, so it was indistinguishable.

2. The page view was not in the URL.
   `dashboard/public/control/app.js` `setPageView` was at lines 2381 to 2407. It only
   set `state.pageView` and toggled the `body` class plus the pill `aria-pressed`
   (lines 2382 to 2389). Nothing touched `location.hash`, so a reload always returned
   to Monitor, and Back did not walk between pages.

3. The top bar wrapped on a phone.
   `dashboard/public/control/index.html` top bar is lines 10 to 28: brand, five page
   pills, two back links, the user pill and sign out. `dashboard/public/control/style.css`
   `.topbar` was at lines 33 to 46 with `display: flex; flex-wrap: wrap`, and
   `.topbar-left` also wrapped, so the bar became several rows under 600px.

## 2. Tree join rules as implemented

New file `dashboard/public/control/tree.js`, pure and dependency free. It attaches to
`window.RoostrTree` in the browser and to `module.exports` under `node:test`.

`buildOrchTree(snapshot, workers)` returns `{ orchestrators, unclassified }`:

- Panes come from `snapshot.panes` plus any `snapshot.agents` pane that has no pane
  record, so nothing Herdr knows about is dropped.
- A registry row matches a pane when `row.id === pane.pane_id` (the pane id for
  pane-mode records). Registry rows with no pane are never added to the tree.
- A pane is an orchestrator when its registry row (or the pane) carries `role` of
  `orchestrator` or `head-honcho`, matched case insensitively. This mirrors the
  `ORCH_ROLES` set and `isOrchestratorRow` in `src/board/model.js` (read, not edited).
- A worker belongs to the orchestrator named by `parentId`, else by an `orchestrator`
  or `owner` string matching the orchestrator's pane id, registry id, name or owner,
  case insensitively. This mirrors `src/board/model.js::buildTree` lines 315 to 364.
- A pane with no registry row stays visible as an unclassified pane. `app.js` keeps
  unclassified panes under the existing workspace and tab groups below the tree, so
  the old grouping is not lost.
- Registry rows with no pane are not invented into the tree.

Per node the builder computes `{ total, blocked, active }` from the children, sorts a
lead with blocked children first, then by name. `paneStatus` reads a waiting approval
as `blocked` before any pane status.

`app.js` renders each orchestrator with the literal `🐓 <Name> 🐓` identity, a worker
count and a `blocked/failed` count, nested children that collapse through the existing
`state.collapsed` map (key `orch:<id>`), and the current text and status filters on
both the tree and the workspace groups. If the registry endpoint is unavailable it
shows a muted note and falls back to the workspace grouping. "Collapse All" now also
folds orchestrators.

## 3. Hash behaviour

`app.js` has `PAGE_VIEWS` and `pageFromHash()`.

- Load: `setPageView(pageFromHash(), { initial: true })`. A known hash shows that page
  and restores the active pill, its `aria-pressed`, and the `body.page-*` class. An
  empty or unknown hash falls back to Monitor. The initial call uses
  `history.replaceState`, so a plain load does not add a history entry.
- Click: a pill calls `setPageView(name)`, which sets `window.location.hash`, pushing a
  history entry. The active pill is scrolled into view inside the nav strip.
- Reload: the hash is read again on load, so the page survives.
- Back and Forward: a `hashchange` listener calls
  `setPageView(pageFromHash(), { fromHash: true })` and does not rewrite the hash.

The pill markup, `data-page`, `aria-pressed` and body class behaviour are unchanged.

## 4. 375px layout result

All phone rules live in one `@media (max-width: 600px)` block in `style.css`, so the
desktop layout is untouched.

- The top bar is one row (`flex-wrap: nowrap`). The left group is a single
  horizontally scrollable strip carrying the compact menu icon, the brand, the page
  pills and the two back links. The right group stays pinned with the truncated user
  pill and the Sign out button.
- The Sidebar toggle becomes a compact `☰` icon (label hidden) with `aria-label`
  preserved, so the first page pills are visible without scrolling.
- The page itself does not scroll sideways. `html, body` use `overflow-x: clip` (was
  `hidden`), so only the nav strip can scroll.
- The bar is about one button tall, so the content starts above the fold.

Craft floor: new colors use existing `:root` tokens only; a token based
`:focus-visible` ring was added for keyboard users; no new dependency and no framework.

## 5. Tests

New file `dashboard/test/control-tree.test.js` (9 tests):

1. groups one orchestrator with two workers and counts the blocked one;
2. keeps two orchestrators separate, with no worker leak;
3. matches a parent by the orchestrator or owner string when `parentId` is missing;
4. keeps a pane with no registry row visible as unclassified;
5. does not invent a registry worker that has no pane;
6. sorts an orchestrator with blocked children first;
7. `isOrchestratorRole` accepts `orchestrator` and `head-honcho`, case insensitively;
8. `index.html` loads `tree.js` before `app.js`;
9. `index.html` keeps every page pill with a `data-page` value.

Commands run and their results:

- `node --check dashboard/public/control/tree.js` (clean)
- `node --check dashboard/public/control/app.js` (clean)
- `node --test dashboard/test/control-tree.test.js` (9 pass, 0 fail)
- `node --test dashboard/test/*.test.js` (57 pass, 0 fail)
- `npm test --prefix dashboard` (57 pass, 0 fail)
- `env -u HERDR_ENV ./verify.sh --public` (ALL CHECKS PASSED)

Note: the worktree had no `dashboard/node_modules`, so `npm test --prefix dashboard`
failed on a missing `@simplewebauthn/server` before any change. I ran
`npm install --no-audit --no-fund` inside `dashboard/` to satisfy the required command.
`dashboard/node_modules` is gitignored.

## 6. Not finished

Nothing in the brief is unfinished. One limitation worth recording: no headless browser
is installed in this environment, so the 375px and desktop layouts were checked by the
static assertions, a DOM-stub smoke load of `app.js` (it loads with `window.RoostrTree`
present), and a read of the CSS, not by a rendered screenshot.

No changes were needed outside `owns`; `src/board`, `dashboard/src` and the public
`web/` pages were not touched.

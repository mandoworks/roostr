# Package Brief: `pkg-ui-orch-hierarchy`

## Objective

Turn the private control dashboard monitor into an orchestrator-first view, and
make the current page survive reload and Back. Then make the top bar usable at
375px. This is the HANDOFF priority 1 item.

## Reproduce first

Open `/agents/control/` or read `dashboard/public/control/app.js`. Current
behaviour:

- `renderPaneList` groups by workspace, then tab, then pane. Registry role and
  parent are not used, so an orchestrator looks like any other pane.
- `setPageView` only changes `body.classList` and `state.pageView`. Reload
  returns to Monitor and Back does not walk views.
- The top bar is `display:flex; flex-wrap:wrap` with brand, five page pills, two
  links, user pill and sign out. It becomes several rows on a phone.

Record these three behaviours in the report with the line numbers you read.

## Work

### 1. Orchestrator tree

Build a pure grouping function, suggested at
`dashboard/public/control/tree.js`, that takes the Herdr snapshot and the
registry workers and returns an ordered tree. Keep it usable from `app.js` in
the browser and from `node:test` in the dashboard test suite, for example by
attaching it to `window.RoostrTree` and also exporting it when `module` exists.

Join rules:

- A registry row's `id` is the pane id for pane-mode records. Match it against
  `pane.pane_id`.
- `role` of `orchestrator` or `head-honcho` makes a pane an orchestrator.
- A worker belongs to the orchestrator named by `parentId`, else by
  `orchestrator` or `owner` matching the orchestrator's id or name, case
  insensitive. This mirrors `src/board/model.js::buildTree`; read it, do not
  edit it.
- A pane with no registry row, or a registry row with no pane, stays visible.
  Never drop a pane.
- A registry worker with no pane may still appear as a headless child under its
  orchestrator, but only if you can show its state without inventing data.

Render in the sidebar:

- Orchestrator row with the literal `🐓 <Name> 🐓` identity, a worker count and
  a blocked/failed count.
- Workers nested under their orchestrator and collapsible with the existing
  collapse state map.
- Unclassified panes remain under workspace and tab groups below the tree, so
  the current grouping is not lost.
- Keep the existing filter and status filter working on both the tree and the
  workspace groups.
- If the registry endpoint is unavailable, fall back to the current workspace
  grouping with a muted note.

### 2. View hash

- Keep the active page in `location.hash`, for example `#approvals`.
- Restore the page on load, including a direct link.
- Listen for `hashchange` so Back and Forward move between pages.
- Keep the existing pill markup, `aria-pressed` and body class behaviour.
- An unknown hash falls back to Monitor.

### 3. Phone top bar

- Under 600px the top bar must be one row: brand, page select or scrollable pill
  row, and a compact session control.
- The content must start above the fold. Do not pin three wrapped rows.
- Keep every control reachable by keyboard and keep a visible focus ring.
- The existing desktop layout must not change.

## Owns

- `dashboard/public/control/app.js`
- `dashboard/public/control/style.css`
- `dashboard/public/control/index.html`
- `dashboard/public/control/tree.js` (new)
- `dashboard/test/control-tree.test.js` (new)
- `docs/orchestration/reports/pkg-ui-orch-hierarchy.md`

Do not edit `dashboard/src/*`, `src/board/*` or the public `web/` pages.

## Tests

Cover the pure tree builder:

- one orchestrator with two workers, one blocked;
- two orchestrators, no worker leaks to the other;
- owner or orchestrator string matching when `parentId` is missing;
- a pane with no registry row still appears;
- a registry worker with no pane is not invented into the tree.

Add a static assertion that `index.html` loads the new script before `app.js`
and that the page pills still have `data-page` values.

## Verification

- `node --test dashboard/test/*.test.js`
- `npm test --prefix dashboard`
- `env -u HERDR_ENV ./verify.sh --public`

If `verify.sh` fails only in `src/board`, `test/tui-*` or untracked docs outside
`owns`, report it as concurrent work and do not touch it.

## Constraints

- Zero em-dashes.
- No new dependency and no framework.
- Preserve WebAuthn, step-up and CSRF behaviour. Do not change dashboard server
  routes.
- Keep the existing CSS variable palette and focus style.
- Use text content or `textContent` for names; never inject unescaped registry
  strings into `innerHTML`.

## Report

Write `docs/orchestration/reports/pkg-ui-orch-hierarchy.md` with:

- the three reproduced behaviours;
- the tree join rules as implemented;
- the hash behaviour on load, reload and Back;
- the 375px layout result;
- the test list and the exact commands that passed;
- any item you could not finish, with the blocking reason.

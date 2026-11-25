# Package Brief: `pkg-p4-ui-readability`

## Objective
Fix the broken tables and dead ends: responsive layouts, clickable leaderboard rows and task labels, a run detail page, and a Patterns page. All addresses must be links, never static text.

## Owned Files (`owns`)
- `web/lib/render.js`
- `web/lib/render-user.js`
- `web/lib/render-model.js`
- `web/lib/render-patterns.js` (new)
- `web/server.js`
- `web/public/style.css`
- `web/public/user/board.css`
- `web/public/model.css`
- `web/test/ui-readability.test.js`
- `docs/orchestration/reports/pkg-p4-ui-readability.md`

## Layout
1. Every table is wrapped in `.table-wrap { overflow-x: auto }` and, under 720px, each row becomes a card via `data-label` cells: label above value, no clipped columns, no horizontal scroll needed.
2. Sticky header row on desktop; zebra rows removed in card mode.
3. Numeric columns right-aligned; long model names wrap with `overflow-wrap:anywhere`.
4. Contrast and touch targets: links at least 40px high, focus ring visible.

## Clickability
1. Leaderboard model cell links to `/m/<tool>/<model>`.
2. User board task label links to `/user/run/<id>`.
3. Model page kind rows link to `/leaderboard?kind=<kind>`; effort rows to `/leaderboard?effort=<effort>`.
4. Leaderboard effort cells link to the filtered leaderboard; tool cells too.
5. Model header links to `/patterns?tool=<tool>`.

## Run detail (`GET /user/run/:id`)
Signed-in, ownership-scoped. Full row: task label, tool, host, model, effort, kind, outcome, rework, tokens, cost, duration, anomaly, signed share, date, log path, resume command (reuse `src/viewers/herdr.js resumeArgs`), t3 link when present. Back link to the board. 404 for another user's row.

## Patterns page (`GET /patterns`)
Public. Takes `kind`, `effort`, `tool`. Renders the insight sentences from `/api/patterns/insights` and the full bucket table (runs, passed, failed, blocked, pass rate, interval, cost/pass) with provisional rows after. Links each bucket to its model page. Empty state names the filter.

## Tests
Card mode markup, every link target, run detail ownership 404, patterns page renders insights and buckets, no inline script, escaping, and no layout regression in the existing snapshots.

## Verification
- `node --test web/test/ui-readability.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero new dependencies, no client framework.
- Public pages stay script-free.

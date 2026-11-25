# Package Brief: `pkg-p7-tui-edges`

## Objective
Remove the remaining pane-era edges from the worker board: show hibernation,
stop running a T3 child on every render, and preflight a T3 launch before it
creates a row.

## Owned Files (`owns`)
- `src/board/render.js`
- `src/board/views.js`
- `src/board/index.js`
- `test/tui-edges.test.js`
- `docs/orchestration/reports/pkg-p7-tui-edges.md`

## Work
1. A hibernated row carries a visible `hibernated` badge in the state cell and
   the detail box, with `0` RAM rendered as `sleeping`, never `0B`.
2. T3 capabilities in the spawn drawer are cached for 30 seconds and never run
   a synchronous child inside render. A stale cache is refreshed after the
   drawer closes, not on every frame.
3. Before a T3 launch from the board, run the same preflight/version check the
   CLI uses; on failure show the text and do not create the row.
4. Tests: badge and RAM wording, cache hit avoids two calls, launch refusal
   leaves no registry row.

## Verification
- `node --test test/tui-edges.test.js test/board.test.js test/tui-overhaul.test.js`
- `env -u HERDR_ENV ./verify.sh`

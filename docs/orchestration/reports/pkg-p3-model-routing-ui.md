# Report: pkg-p3-model-routing-ui

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p3-model-routing-ui.md`.

## Summary

The orchestrate hub has a fifth `5 models` tab and the web control UI has a
`Models` view next to `Monitor` and `Approvals`. Both read the same evidence and
pins: the TUI from `summary.json` (or `src/model-stats.js` once the data package
lands) and the web from `/agents/api/models`. Every row shows tool, model,
effort, runs, first-try pass rate, `$/pass`, confidence and a `[pinned]` or
`[disabled]` badge, and both surfaces can pin or disable a row. No existing tab,
key or menu entry moved.

## Owned files

- `src/board/views.js` - models tab state, rows, key handling, rendering,
  detail, pin/disable writes, the `5 models` tab label and the models help line.
- `src/board/index.js` - mouse hit routing for model rows, pin, disable and pin
  targets.
- `dashboard/public/control/index.html` - `Monitor / Approvals / Models` page
  nav and the Models card with filters, provider strip and table.
- `dashboard/public/control/app.js` - payload normalisation, sorting, filters,
  provider strip, Pin and Disable/Enable actions, inline pin errors, failing API
  state, and the `[pinned]` spawn recommendation marker.
- `dashboard/public/control/style.css` - page switching, filter, confidence,
  provider and model badge styles.
- `test/model-routing-ui.test.js` (new) - 13 tests across TUI and web.
- `docs/orchestration/reports/pkg-p3-model-routing-ui.md` (this file).

## Changes outside `owns` (documented deviations)

- `test/board.test.js` - the existing orchestrate tab assertion now includes
  `[5 models]` and the help assertion includes `models`, per the brief's
  "update them only for the deliberate tab addition".
- `src/board/render.js` - the footer key hint becomes `tab/1-5` and switches to
  the models keys while the models tab is open; two lines plus `esc close`.
- `dashboard/package-lock.json` - `npm install --no-audit --no-fund` synced the
  root package metadata (`name` and `engines`) from `package.json`; no
  dependency or version changed.

## TUI `[5 models]`

- `ORCHESTRATE_TABS` appends `models`, so `5`, `tab` and clicks work without
  moving the first four tabs. `4` and `S` still open setup.
- Rows come from `summary.json` `by_kind_model_effort`, summed per tuple, with
  the tool taken from that kind's pin (`auto` when none). When
  `src/model-stats.js` exposes `collectStats`, its tuples are preferred and the
  local reader is the fallback. The empty state renders the configured tier,
  kind and role models with `0 runs`, the `no evidence yet` hint, and the same
  pin keys.
- Columns are `tool / model / badge / effort / runs / first-try / $/pass /
  conf`. `$/pass` is average cost divided by the first-try pass rate, `?` when
  cost is missing. Tool and effort columns drop out below 96 and 78 columns
  instead of overflowing the pane.
- Keys: `up/down` or `j/k` select, `left/right` or `h/l` move the pin target,
  `p` pins the selected row to the target tier or task kind, `d` toggles
  disabled, `enter` opens a detail with rationale and last used, `s` cycles the
  sort column, `o` flips the direction, `m` cycles the min-runs floor, `t` and
  `e` cycle the tool and effort filters. `esc` closes the detail first, then the
  hub. Load, colour, border and click rules are the existing ones.
- Pin and disable write the whole config through `config.saveConfig`, keeping
  unrelated keys. A disabled model refuses a pin with an inline error and no
  write. Config rows are never dropped by the fallback reader.
- The spawn drawer default is unchanged: the advisor already returns the pinned
  kind model and effort, and the empirical badge now gets a `[pinned]` prefix
  when `settings.model` supplied it. The model field still cycles freely.

## Web `Models` view

- `Monitor`, `Approvals` and `Models` are peer `.page-pill` views; `Monitor`
  stays the default. Switching to `Models` opens the card and refreshes it.
- The card has sortable columns (`runs`, `first-try`, `$/pass`, `confidence`),
  a `min runs` select, tool and effort selects built from the payload, a
  confidence badge per row, and a provider strip built from `providers` (direct
  tools and any t3 providers the backend reports). Unknown health is shown as
  `down` rather than assumed up.
- Each row has a `tier / kind / role` select with a Pin button and a
  `Disable`/`Enable` button. `POST /agents/api/models/pin` and
  `/models/disable` are used with the passkey session and CSRF header. A
  refused pin writes an inline row error (`Pin refused: ...`) and leaves the
  table in place; a pin warning is shown inline too.
- A failed or missing API sets `state.modelsError` and renders the message plus
  a Retry button, so the view never goes blank.
- The spawn modal keeps its model input and override behaviour. Its
  recommendation badge gains `[pinned]` when the selected kind's configured
  model is the recommended one.
- The recommend request still carries the pinned model because
  `advisor.recommend` already reads the kind pin; the empirical pass and cost
  numbers stay in the badge.

## Tests

`test/model-routing-ui.test.js` covers the fifth tab and untouched `4` key, the
row evidence and badges, pinning to a tier with an unrelated tier preserved,
disable and enable plus the disabled pin refusal, the detail and its esc order,
min-runs filtering, the empty state, the sort direction key, the mouse regions,
the spawn `[pinned]`
badge, the web nav and API wiring, failing-API rendering, empty-state pinning,
and sorting/filtering on the web payload helpers. The web helper tests execute
`control/app.js` against a small fake DOM, so the failure path and empty state
are real render paths, not string greps.

## Verification

- `node --test test/model-routing-ui.test.js`: 13 passed, 0 failed.
- `node --test test/board.test.js test/model-routing-ui.test.js`: 148 passed,
  0 failed.
- `(cd dashboard && npm test)`: 35 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: ALL CHECKS PASSED (syntax, full suite,
  manifest, zero dependency audit, hygiene, no em dashes, no shell execution,
  standalone smoke).

## Notes for the integrator

The data package (`pkg-p3-model-routing-data`) is not merged in this worktree,
so `/agents/api/models` and `src/model-stats.js` do not exist yet. The web view
renders its error state until the bridge mounts, and the TUI reader falls back
to `summary.json`; no API shape beyond the brief was assumed. Provider health
and the exact `stats` tuple names come from the brief. If the bridge settles a
different tuple shape, `normalizeModelsPayload` and `routeNormalize` are the two
places to adjust.

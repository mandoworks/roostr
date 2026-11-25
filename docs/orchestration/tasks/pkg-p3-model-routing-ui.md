# Package Brief: `pkg-p3-model-routing-ui`

## Objective
Give the operator one place to see the model and effort evidence and act on it: a Models tab in the TUI orchestrate hub and a Models screen in the Web control UI, both consuming `/agents/api/models`.

## Owned Files (`owns`)
- `src/board/views.js`
- `src/board/index.js`
- `dashboard/public/control/index.html`
- `dashboard/public/control/app.js`
- `dashboard/public/control/style.css`
- `test/model-routing-ui.test.js` (new)
- `docs/orchestration/reports/pkg-p3-model-routing-ui.md`

## Behavior

1. **TUI**: add a fifth orchestrate tab `5 models`. Rows are `tool / model / effort`, with runs, first-try pass, `$/pass`, confidence and a `[pinned]` or `[disabled]` badge. Keys: `p` pins the row to the selected tier or task kind, `d` toggles disabled, `enter` opens a short detail with rationale and last used. Reuse the existing palette, borders and key routing; do not move existing tabs or keys.
2. **Web**: add a `Models` view next to the Monitor and Approvals views. Sortable columns, a `min runs` filter, tool and effort filters, a confidence badge, and a provider health strip (direct tools plus T3 providers when T3 is available). Each row gets Pin (tier/kind/role select) and Disable/Enable actions through the API; show an inline error on a refused pin.
3. **Defaults**: the spawn drawer and modal keep their current shape but show the pinned model for the selected kind when one exists, with the empirical badge. Do not remove the ability to override.
4. **Empty state**: no runs yet renders the config models with `0 runs` and a "no evidence yet" hint, still pinnable.

## Verification
- `node --test test/model-routing-ui.test.js`
- `node --test test/board.test.js test/model-routing-ui.test.js`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies.
- The Models screen must render with a failing API: show the error, not a blank page.
- Do not regress the existing menu bar test expectations; update them only for the deliberate tab addition.

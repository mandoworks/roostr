# Package Brief: `pkg-p3-model-routing-data`

## Objective
Turn the model and effort evidence Roostr already records into one read/write routing source: aggregate stats per tool, model and effort; expose the current pins and disabled list; and give the Web GUI one API to read and change them.

## Owned Files (`owns`)
- `src/model-stats.js` (new)
- `dashboard/src/models-bridge.js` (new)
- `dashboard/src/app.js`
- `test/model-stats.test.js` (new)
- `docs/orchestration/reports/pkg-p3-model-routing-data.md`

## Behavior

1. **Stats (`src/model-stats.js`)**: read the ledger and summary JSON and group by `tool`, `model` and `effort`, returning per tuple: `runs`, `firstTryPass` (pass and `rework == 0`), `rework`, `avgDurationMs`, `avgCostUsd`, `lastUsedAt`, and `confidence` (`low` under 3 runs, `medium` under 10, `high` above). Also return totals, a `minRuns` filter, and models present in the config but with no runs.
2. **Routing config**: read tiers (`fast`, `balanced`, `reasoning`), every task kind's model/fallbacks, every role's model, and `disabledModels`. Return them alongside the stats so a caller sees both evidence and pins.
3. **Provider health**: include the direct tools and, when T3 is available, its providers from `t3.capabilities()`. Mark T3 availability and whether the binary answered; do not claim a provider is authenticated when it is not.
4. **Web API (`dashboard/src/models-bridge.js`, mounted in `app.js`)**:
   - `GET /agents/api/models`: `{ stats, config, providers, generatedAt }`, passkey session.
   - `POST /agents/api/models/pin`: body `{ scope: "tier" | "kind" | "role", key, model, fallbacks? }`, validates scope/key/model and writes config atomically (`0600`) through `src/config.js`.
   - `POST /agents/api/models/disable`: body `{ model, disabled: true|false }`, matching `disabledModels` set semantics.
   - Empty `model` on a pin clears it. Unknown model is allowed but returns a warning field; a disabled model cannot be pinned unless `force`.
5. **Tests (`test/model-stats.test.js`)**: grouping and confidence thresholds from a fixture ledger, empty ledger, minRuns filtering, pins disabled/unknown model refusal, disable set add/remove, and both HTTP routes with injected passkey auth.

## Verification
- `node --test test/model-stats.test.js`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies, `execFile` only, no shell.
- Config writes are atomic and never drop unrelated keys.
- No prompt text or task bodies in the stats output.

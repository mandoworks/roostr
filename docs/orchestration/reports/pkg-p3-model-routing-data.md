# Report: pkg-p3-model-routing-data

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p3-model-routing-data.md`.

## Summary

Added `src/model-stats.js`, which turns the ledger's finished runs into
per-`tool`/`model`/`effort` evidence with counts, first-try passes, rework,
averages, last use and a confidence label, alongside the configured pins,
disabled list and provider health. Added `dashboard/src/models-bridge.js` and
mounted its three routes in `dashboard/src/app.js`: one read and two writes
behind the passkey session. Pin and disable validation live with the stats so
the TUI and Web UI share one source of truth.

No prompt text or task bodies leave the stats layer.

## Owned files

- `src/model-stats.js` (new) - ledger and summary aggregation, config view,
  provider health, pin and disable writes.
- `dashboard/src/models-bridge.js` (new) - request/response mapping for the
  three routes, session gate, no validation logic of its own.
- `dashboard/src/app.js` - imports and mounts the bridge, plus an audit entry
  for each write.
- `test/model-stats.test.js` (new) - 21 tests.
- `docs/orchestration/reports/pkg-p3-model-routing-data.md` (this file).

## Stats (`src/model-stats.js`)

- Rows come from the plugin ledger first: spawn entries joined to their outcome
  by run id, plus single-line global rows. A spawn with no outcome is still
  running and is excluded.
- `summary.json` is a fallback only when the ledger has no finished rows. It
  carries no tool column, so those rows use the `unknown` tool and are reported
  under `stats.sources.summaryRows`. This keeps pre-aggregated evidence visible
  without double counting the same runs.
- Each tuple returns `runs`, `firstTryPass` (outcome `pass` and `rework == 0`),
  `passRate`, `rework` (sum), `avgDurationMs`, `avgCostUsd`, `lastUsedAt`,
  `confidence`, plus `pinned` and `disabled` badges from the config.
- Confidence is `low` under 3 runs, `medium` under 10 and `high` at 10 or more.
- Totals use the same fields across every tuple. `minRuns` filters evidence.
- Models present in the config (tiers, kind pins and fallbacks, role pins) but
  with no runs are always returned with `runs: 0`, `confidence: low` and
  `configured: true`, even when `minRuns` is above zero, so an empty board can
  still render and pin them.
- Tuples sort by runs descending, then model, tool and effort.
- Malformed ledger lines are skipped by `ledger.readEntries`; text rework values
  degrade to a count instead of throwing.

## Routing config

The report carries a `config` view with all three tiers, every task kind's
model, fallbacks, tool and effort, every role's model, tool and effort, and
`disabledModels`. This is a copy, never the live config object.

## Provider health

`providers.direct` lists the selected and custom direct tools. `providers.t3`
starts `absent`, and is filled only when the T3 binary answers: `available`,
`binaryAnswered`, and manifest providers with their models. Every provider
carries `authenticated: null` because a manifest entry does not prove an
OAuth login, and a note says enabled and authenticated are separate steps. A
failed probe or an unavailable module never throws.

## Web API

- `GET /agents/api/models` -> `{ stats, config, providers, generatedAt }`.
- `POST /agents/api/models/pin` -> `{ scope: "tier" | "kind" | "role", key,
  model, fallbacks?, force? }`.
- `POST /agents/api/models/disable` -> `{ model, disabled: boolean }`.

All three require the session; the POSTs also ride the existing Origin and
`X-Roostr-CSRF` guard. Pin validates scope and key, caps fallbacks at 5, and
writes through `src/config.js` so the write is atomic and mode `0600`. Empty
`model` clears a pin. An unknown model is allowed and returns `warning`. A
disabled model is refused with `409` unless `force: true`. Disable uses set
semantics: adding twice keeps one entry, removing an absent model still
succeeds and warns. Every write keeps unrelated config keys.

## Verification

- `node --test test/model-stats.test.js`: 21 passed, 0 failed.
- `(cd dashboard && npm test)`: 35 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: ALL CHECKS PASSED.

## Deviations

- `dashboard/package-lock.json` changed because `npm install` refreshed the
  stale package name, engines block and license field. No dependency version
  changed. It is outside `owns` but required to run `(cd dashboard && npm test)`
  on a clean checkout (the dashboard dependency was not installed).
- Clearing a role pin lets `src/config.js` fill the role model from the tier its
  effort names. This is existing normalization behavior and is reported as the
  resulting config rather than a permanently empty field.
- The summary fallback dedupes by not reading the summary at all once the
  ledger has rows, rather than merging the two sources with different key
  shapes.

## Follow-ups (not in scope)

- The UI package consumes these routes; this package only guarantees the
  payload shape and the write semantics.
- `pinModel` runs the T3 capabilities probe synchronously to decide whether a
  model is unknown. The probe reads the local manifest and opencode model list,
  so a pin is only as current as those sources.

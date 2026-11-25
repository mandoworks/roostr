# Report: pkg-p3-t3-picker-surface

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p3-t3-picker-surface.md`.

## Summary

t3 is now a separate tool in both spawn pickers, next to the unchanged direct
`opencode`, `claude`, `kilo` and `agy` entries. The pickers offer only the
providers and models the host's T3 manifest reports, keep a Provider field
between Tool and Model for t3, and pass the chosen provider plus the
effort-mapped option through the spawn path to `runner.spawnHeadless` and the
registry row.

## Owned files

- `dashboard/src/registry-bridge.js` - conditional t3 recommendation payload,
  provider menu, effort mapping, t3 spawn validation and persistence.
- `src/board/views.js` - dynamic drawer field list, Provider field, provider
  filtered model menu, options on launch.
- `dashboard/public/control/app.js` - Provider select, model filtering, payload.
- `test/t3-picker.test.js` (new) - 18 tests.
- `docs/orchestration/reports/pkg-p3-t3-picker-surface.md` (this file).

## Wiring changes outside `owns` (documented deviations)

- `dashboard/src/app.js` - the recommend route reads an optional `tool` query
  parameter and forwards it as `selectedTool`, so "recommended or selected tool
  is t3" covers a manual t3 selection as well as an advisor pick. Three lines,
  additive.
- `test/advisor-spawn.test.js` - the two `bridge.recommend` calls now pass
  `t3Available: false`, keeping their exact-tools assertion deterministic on a
  host that has t3 installed (this host does).

## `dashboard/src/registry-bridge.js`

- `SPAWN_DIRECT_TOOLS` stays `['opencode','claude','kilo','agy']`; `SPAWN_TOOLS`
  is that list plus `t3`. `choices.modelsByTool` remains direct-only.
- `t3IsAvailable(deps)` is a 500 ms sync probe, cached 30 s, honoring
  `T3_BIN_PATH`. `recommend` has to stay synchronous for its existing callers,
  so tests inject `t3Available` (boolean or function) and a `t3` stub.
- `t3ProviderChoices(deps)` maps `t3.capabilities().drivers` to
  `[{ provider, models: [{ slug, name, options }] }]` and never throws.
- `t3EffortOptions(provider, effort)` maps `claudeAgent -> effort` and
  `codex -> reasoningEffort`; `antigravity` and unknown providers get no option
  (antigravity keeps effort in the model slug).
- `recommend` adds `t3` last in `choices.tools` and `choices.t3Providers` only
  when available. With `recommendedTool` or `selectedTool` equal to `t3`, the
  recommendation defaults to the first provider and its first model and carries
  the mapped `t3Options`; direct recommendations are untouched.
- `spawnWorker` accepts `t3Provider` and `t3Options` (`id=value` strings, max
  8). A t3 spawn without a provider is `400` (`t3Provider is required`), and so
  is one without a model. `t3Provider` and `t3Options` go into the
  `spawnHeadless` options and stay on the returned row.
- `t3Provider` joined `STRING_FIELDS` (max 128); `t3Options` is validated and
  rebuilt by `pickStringList`, so the general registry upsert path persists both.

## TUI `[S spawn]` drawer

- `spawnFields(st)` returns `['tool','provider','model','effort','host']` for
  t3 and the previous `['tool','model','effort','host']` for every direct tool.
  `spawnKey`, Tab/arrow movement and wrap arithmetic all use it, so direct key
  handling is unchanged.
- `spawnState` only adds t3 to `choices.tools` when available, loads the
  provider menu from the manifest, and for a t3 seed or recommendation picks the
  first provider, its first model and the mapped option.
- Cycling Provider resets Model to that provider's first slug and recomputes
  `t3Options`; cycling Effort on t3 recomputes too. Model values are filtered to
  the selected provider.
- `spawnLaunch` passes `t3Provider` and `t3Options` for t3 only; direct launch
  options are byte-for-byte the previous shape. The drawer also prints the
  derived `options` line for t3.

## Web `+ Spawn Headless Worker` modal

- A hidden `Provider` select sits between Tool and Model and appears only for
  t3. Its options come from `choices.t3Providers`.
- Model suggestions are filtered to the selected provider and reset to that
  provider's first slug. No free-text loss: the control stays an input with a
  filtered datalist, so a custom slug is still possible.
- The recommendation request now includes the selected `tool`; a t3
  recommendation pre-selects its provider and model.
- `submitSpawn` blocks a t3 POST without provider or model, then sends
  `t3Provider` and the mapped `t3Options`. Direct payloads are unchanged.

## Invariants

- Zero external npm dependencies; only the `child_process` builtin was added.
- A host with no t3 gets exactly the old `choices.tools`, with no empty t3
  entry and no `t3Providers` key.
- Direct kinds keep the old field order, menus, launch options and payload.

## Verification

- `node --test test/t3-picker.test.js`: 18 passed, 0 failed.
- `node --test test/advisor-spawn.test.js test/t3-picker.test.js`: 29 passed,
  0 failed.
- `(cd dashboard && npm test)`: 35 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: ALL CHECKS PASSED (syntax, full suite,
  manifest, zero-dependency audit, hygiene, no-shell guard, smoke).

Live smoke: this host has t3 installed and a populated manifest, so the default
`recommend` payload offered `t3` with `codex`, `claudeAgent` and `antigravity`;
the shown first pick was `codex / gpt-6.1-sol` with
`reasoningEffort=<effort>`.

## Follow-ups (not in scope)

- The picker cannot tell an enabled provider from an installed one, as recorded
  in the design doc. A disabled provider still fails at launch with the T3
  `Provider instance "<id>" is disabled` text in the worker log.
- Provider-specific option pickers beyond effort (for example `fastMode` or
  `contextWindow`) are not surfaced yet; a model's first effort value is used
  when the Roostr effort is not in its descriptor.

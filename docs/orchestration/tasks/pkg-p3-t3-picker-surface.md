# Package Brief: `pkg-p3-t3-picker-surface`

## Objective
Expose t3 as a separate tool in the spawn pickers, offering only the providers and models the host actually reports, and pass the chosen provider and options through the spawn path. Direct agy, opencode, claude and kilo stay unchanged.

## Owned Files (`owns`)
- `dashboard/src/registry-bridge.js`
- `dashboard/public/control/app.js`
- `src/board/views.js`
- `test/t3-picker.test.js` (new)
- `docs/orchestration/reports/pkg-p3-t3-picker-surface.md`

## Behavior

1. **Recommendation payload (`registry-bridge.recommend`)**:
   - Add `t3` to `choices.tools` only when `src/t3.js` reports available.
   - Add `choices.t3Providers`: `[{ provider, models: [{ slug, name, options }] }]` from `t3.capabilities()`.
   - When the recommended or selected tool is `t3`, `recommended` also carries `t3Provider` and `t3Options`, defaulting to the first provider, its first model, and an effort-mapped option.
2. **Effort mapping**: a helper maps Roostr effort to the provider option id: `claudeAgent` uses `effort`, `codex` uses `reasoningEffort`, `antigravity` has no effort option (encode it in the model slug only). Unknown providers get no option.
3. **Spawn validation (`spawnWorker`)**: a `t3` spawn requires `tool=t3`, `t3Provider` and `model`; pass `t3Provider` and `t3Options` to `runner.spawnHeadless` and persist them on the registry row. A missing provider is `400`.
4. **TUI drawer (`src/board/views.js`)**: when the tool is `t3`, render a Provider field between Tool and Model, populate models from the selected provider, and include its options in the launch call. Keep the existing field order and key handling for every other tool.
5. **Web modal (`dashboard/public/control/app.js`)**: when tool is `t3`, show a Provider select from `choices.t3Providers`, filter the model select to that provider, and send `t3Provider`/`t3Options` with the POST.

## Verification
- `node --test test/t3-picker.test.js`
- `node --test test/advisor-spawn.test.js test/t3-picker.test.js`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies.
- A host with no t3 must keep exactly today's choices, with no empty t3 entry.
- Do not change how direct kinds pass model/effort.

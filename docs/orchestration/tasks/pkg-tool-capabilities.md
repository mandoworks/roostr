# pkg-tool-capabilities

## Goal
Define an explicit per-CLI capability matrix (`agy`, `claude`, `opencode`, `codex`, `kilo`, plus `t3` and `custom`), add the `codex exec` headless runner kind, and record `effortSupported` on spawned worker entries.

## Owns
- `src/tools/capabilities.js`
- `src/runner.js`
- `test/capabilities.test.js`
- `test/runner.test.js`

## Requirements
1. **Capability matrix (`src/tools/capabilities.js`)**:
   - Zero external dependencies (Node.js builtins only).
   - Define `CAPABILITIES` for `agy`, `claude`, `opencode`, `codex`, `kilo`, `t3`, and `custom`:
     - `agy`: `modelFlag: '--model'`, `effortFlag: '--effort'`, `effortValues: ['low', 'medium', 'high']`, `resumeFlag: '--conversation'`, `reportsCost: false`, `reportsTokens: false`, `readDetection: 'log'`.
     - `claude`: `modelFlag: '--model'`, `effortFlag: '--effort'`, `effortValues: ['low', 'medium', 'high', 'max']`, `resumeFlag: '--resume'`, `reportsCost: true`, `reportsTokens: true`, `readDetection: 'json-events'`.
     - `opencode`: `modelFlag: '--model'`, `effortFlag: null`, `effortValues: []`, `resumeFlag: '--session'`, `reportsCost: false`, `reportsTokens: false`, `readDetection: 'log'`.
     - `kilo`: `modelFlag: '--model'`, `effortFlag: null`, `effortValues: []`, `resumeFlag: '--session'`, `reportsCost: false`, `reportsTokens: false`, `readDetection: 'log'`.
     - `codex`: `modelFlag: '--model'`, `effortFlag: '-c'`, `effortFormat: 'model_reasoning_effort=%s'`, `effortValues: ['low', 'medium', 'high', 'xhigh']`, `resumeSubcommand: 'resume'`, `reportsCost: false`, `reportsTokens: true`, `readDetection: 'json-events'`.
   - Export `CAPABILITIES`, `getCapability(tool)`, `supportsEffort(tool, effort)`, `effectiveEffort(tool, effort)`, `supportedTools()`, and `probeTool(tool, deps)`.
2. **Runner updates (`src/runner.js`)**:
   - Add `'codex'` to supported kinds and `USAGE`.
   - Add `case 'codex':` in `buildRunnerCommand`:
     - `bin = 'codex'`
     - If `session`: `['exec', 'resume', session, task, '--json']`, else `['exec', task, '--json']`
     - If `model`: `'--model', model`
     - If `effectiveEffort('codex', effort)` returns a value `eff`: `'-c', 'model_reasoning_effort=' + eff`
   - Record `effortSupported: Boolean(cap && cap.effortFlag)` on spawned worker registry entries while keeping all existing `test/runner.test.js` assertions passing.
3. **Tests (`test/capabilities.test.js`)**:
   - Test all 5 CLIs (`agy`, `claude`, `opencode`, `codex`, `kilo`), `supportsEffort`, `effectiveEffort`, `buildRunnerCommand('codex', ...)` (with and without `session`, `model`, `effort`), and `probeTool` with mocked `execFile`.
4. **Public hygiene**:
   - No em-dashes anywhere in added/edited files. No machine-specific paths or private project names.

## Verification
Run:
```bash
node --test test/capabilities.test.js test/runner.test.js
env -u HERDR_ENV ./verify.sh --public
```

## Report
Write your concise report to `docs/orchestration/reports/pkg-tool-capabilities.md`.

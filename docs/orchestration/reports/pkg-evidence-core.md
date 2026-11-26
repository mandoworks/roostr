# pkg-evidence-core Report

## Summary
Implemented the canonical orchestration evidence module (`src/evidence.js`), migrated all consumers (`src/summary.js`, `src/model-stats.js`, `src/analytics.js`, `src/arena.js`), and updated `src/advisor.js` to use mtime-cached live summary fallback.

## Changes
- **`src/evidence.js`**:
  - Added `normalizeModel(model, aliases)` with built-in defaults (`deepseek-v4.1-flash-1017` -> `explabs/deepseek-v4.1-flash-1017`) and optional custom `aliases` map.
  - Added `isFirstTryPass(row)` (`outcome === 'pass' && rework === 0`).
  - Added `rowsFromEntries(entries, options)` and `loadRows(options)` with `review` > `verify` > `exit` multi-stage outcome precedence, legacy single-outcome fallback, and global single-line entry normalization.
  - Added `summarizeRows(rows, options)`, `loadCachedSummary(options)`, and `clearSummaryCache()` with mtime-keyed in-memory caching.
- **Consumers**:
  - `src/summary.js`, `src/model-stats.js`, `src/arena.js`: migrated row joining and first-try pass checks to `src/evidence.js`.
  - `src/analytics.js`: updated `analyzeByModel` to normalize model names and use `evidence.isFirstTryPass` so `pass` outcomes with `rework > 0` are excluded from `first_try_pass_rate`.
  - `src/advisor.js`: updated `loadSummary()` to fall back to `evidence.loadCachedSummary()` when `ROOSTR_SUMMARY` / `CREW_BOARD_SUMMARY` overrides are not set.
- **Tests (`test/evidence.test.js`)**:
  - Added unit tests for `normalizeModel`, `isFirstTryPass`, `rowsFromEntries` multi-stage precedence, `loadCachedSummary` mtime invalidation, and `analytics.analyzeByModel` first-try pass consistency.

## Verification
- `node --test --import ./test/helpers/isolate.js test/evidence.test.js test/summary.test.js test/model-stats.test.js test/analytics.test.js test/arena.test.js test/advisor.test.js`: **84 passed, 0 failed**.
- `env -u HERDR_ENV ./verify.sh --public`:
  - Manifest, zero-dependency audit, and public repo hygiene checks all passed.
  - Pre-existing worktree environment failures: `advisor-spawn.test.js` and `approval-suggestions.test.js` (missing `dashboard/node_modules/@simplewebauthn/server`), and `bin/roostr --json` smoke check (`Cannot read properties of null (reading 'wW:p13')`).

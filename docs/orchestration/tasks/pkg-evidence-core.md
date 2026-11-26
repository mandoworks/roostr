# pkg-evidence-core

## Goal
Unify ledger row joining, model alias normalization, and first-try pass rate definitions into a single canonical module (`src/evidence.js`), migrate all consumers (`summary.js`, `model-stats.js`, `analytics.js`, `arena.js`), and add an mtime-keyed in-memory cache so `advisor.js` never relies on a stale `summary.json`.

## Owns
- `src/evidence.js`
- `src/summary.js`
- `src/model-stats.js`
- `src/analytics.js`
- `src/arena.js`
- `src/advisor.js`
- `test/evidence.test.js`

## Requirements
1. **Canonical evidence module (`src/evidence.js`)**:
   - Zero external dependencies (Node.js builtins only).
   - **Model alias normalization (`normalizeModel(model, aliases)`)**:
     - Fold bare/prefixed duplicates (for example `deepseek-v4.1-flash-1017` -> `explabs/deepseek-v4.1-flash-1017`) using optional `aliases` (from `config.modelAliases`) plus safe built-in defaults, while preserving unknown model strings unchanged.
   - **Canonical first-try pass (`isFirstTryPass(row)`)**:
     - Returns `true` iff `row.outcome === 'pass' && (Number.isFinite(row.rework) ? row.rework : 0) === 0`.
   - **Canonical row joiner (`rowsFromEntries(entries, options)` and `loadRows(options)`)**:
     - Join `spawn` and `outcome` entries by `runId`, supporting multi-stage outcomes with precedence `review` > `verify` > `exit` (and falling back cleanly to legacy single `outcome` events), plus global single-line entries.
     - Normalize each joined run into:
       `{ runId, at, kind, tool, model, effort, tier, skills, outcome, stage, rework, cost, durationMs, explored, policyVersion, firstTryPass }`.
   - **Mtime-keyed in-memory cache (`loadCachedSummary(options)`)**:
     - Compute live summary stats directly from the ledger file when `summary.json` is absent or older than the ledger, caching by file path and mtime so repeated `recommend()` calls are fast and never stale.
2. **Migrate consumers**:
   - Update `src/summary.js`, `src/model-stats.js`, `src/analytics.js`, and `src/arena.js` to use `src/evidence.js` (`isFirstTryPass`, `normalizeModel`, and canonical row joining).
   - Specifically fix `src/analytics.js` so `first_try_pass_rate` uses `isFirstTryPass` instead of counting `outcome === 'pass'` with `rework > 0`.
   - Preserve all existing exported functions and test contracts in those modules.
3. **Update `src/advisor.js`**:
   - Update `loadSummary()` so when the ledger is newer than `summary.json` (or `summary.json` does not exist), it falls back to `evidence.loadCachedSummary()`.
   - Preserve explicit `ROOSTR_SUMMARY` / `CREW_BOARD_SUMMARY` overrides so existing advisor tests remain deterministic.
4. **Tests (`test/evidence.test.js`)**:
   - Cover canonical row joining, multi-stage outcome precedence (`review` > `verify` > `exit`), `isFirstTryPass`, `normalizeModel`, mtime cache invalidation, and `analytics.js` first-try pass consistency.
5. **Public hygiene**:
   - Zero em-dashes, zero external dependencies, zero machine-specific paths or private project names.

## Verification
Run:
```bash
node --test --import ./test/helpers/isolate.js test/evidence.test.js test/summary.test.js test/model-stats.test.js test/analytics.test.js test/arena.test.js test/advisor.test.js
env -u HERDR_ENV ./verify.sh --public
```

## Report
Write your concise report to `docs/orchestration/reports/pkg-evidence-core.md`.

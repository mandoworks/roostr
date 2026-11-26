# pkg-router-v2 Report

## Summary
Implemented the unified empirical router in `src/router.js`, wired `roostr route` in `bin/roostr`, updated `src/advisor.js` to delegate `detectKind` and use exact-match `findKindStats`, and added unit tests in `test/router.test.js` and `test/advisor.test.js`.

## Changes
- `src/router.js`:
  - `detectKind(task)`: scores all archetypes (`complex`, `tests`, `feature`, `tooling`, `review`, `docs`) and breaks ties by severity (`complex > tests > feature > tooling > review > docs`).
  - `route(input, options)`: builds capability-filtered `(tool, model, effort)` candidate arms using `src/tools/capabilities.js` (`effectiveEffort`) and `disabledModels`, honors explicit/task-file/config pins (`overridden: true`), computes Beta posteriors (`alpha = 1 + firstTryPasses`, `beta = 1 + failures`) with hierarchical backoff (`(kind, tool, model, effort)` -> `(tool, model, effort)` -> `(kind, effort)` -> config default arm pseudo-count 3 pass / 1 fail), enforces monotonic effort priors, scores with Thompson sampling (`options.rng`) minus cost (`lambda = 0.15`) and duration (`mu = 0.05`) penalties (breaking low-risk ties toward cheaper models), applies exploration guardrails (`exploreRate <= 0.10`, `complex` blocked unless `options.explore === true`, `maxCostUsd`, at most 1 effort step below default), records `explored` and `propensity`, and attaches ranked `skills` via `src/skills-recommend.js`.
  - `main(argv)`: CLI for `roostr route "<task>" [--kind <k>] [--owns <p1,p2>] [--explain] [--json]`.
- `src/advisor.js`:
  - Delegated `detectKind` to `src/router.js`.
  - Removed substring fallback in `findKindStats` (exact kind match only).
- `bin/roostr`:
  - Wired `argv[0] === 'route'` to `src/router.js`.
- `test/router.test.js` and `test/advisor.test.js`:
  - Added tests for severity tie-breaking, exact-match `findKindStats`, capability filtering, pins/overrides, hierarchical backoff, monotonic priors, deterministic Thompson sampling, exploration guardrails, skills integration, and CLI `roostr route --explain --json`.

## Verification
- `node --test --import ./test/helpers/isolate.js test/router.test.js test/advisor.test.js`: 30/30 passed (0 failed).
- `env -u HERDR_ENV ./verify.sh --public`:
  - Syntax check, manifest check, zero dependency audit, and public repo hygiene (no em dashes, no private names or machine paths, no shell execution) all passed.
  - Unrelated pre-existing worktree/environment failures: `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` failed due to missing `dashboard/node_modules` (`@simplewebauthn/server`), and standalone `bin/roostr --json` smoke failed with `Cannot read properties of null (reading 'wW:p13')`.

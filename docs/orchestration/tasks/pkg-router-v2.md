# pkg-router-v2

## Goal
Implement the unified empirical router (`src/router.js` + `roostr route`) using canonical evidence from `src/evidence.js`, CLI capability constraints from `src/tools/capabilities.js`, Thompson sampling with hierarchical backoff and exploration guardrails, and severity-ordered `detectKind`.

## Owns
- `src/router.js`
- `src/advisor.js`
- `bin/roostr`
- `test/router.test.js`
- `test/advisor.test.js`

## Requirements
1. **Create `src/router.js`** (zero external dependencies, Node.js builtins only):
   - Export `route(input, options)` returning:
     `{ tool, model, effort, tier, kind, skills, confidence, reasons, explored, propensity, candidates, overridden, policyVersion: 'v2.0' }`.
   - **Kind detection (`detectKind(task)`)**:
     - Score all archetypes (`complex`, `tests`, `feature`, `tooling`, `review`, `docs`) and break ties by severity (`complex > tests > feature > tooling > review > docs`) so e.g. `"fix the race condition in the CSS build"` resolves to `complex`, not `docs`.
     - Exact-match kinds only (no substring matching on `by_kind`).
   - **Arm space**:
     - Candidate arms `(tool, model, effort)` filtered by configured/available tools, not in `disabledModels`, valid effort per `src/tools/capabilities.js` (`effectiveEffort`), and explicit pins (`pins` / task-file / config kind pins always win and set `overridden`).
   - **Evidence & scoring**:
     - Consume canonical rows from `src/evidence.js` (`loadRows` / `rowsFromEntries`).
     - Compute Beta posterior (`alpha = 1 + firstTryPasses`, `beta = 1 + failures`) with hierarchical backoff:
       `(kind, tool, model, effort)` -> `(tool, model, effort)` -> `(kind, effort)` -> config default arm (pseudo-count prior 3 pass / 1 fail).
     - Score arms with Thompson sampling (accepting injectable `options.rng` for deterministic tests) minus cost penalty (`lambda = 0.15` default) and duration penalty (`mu = 0.05` default), breaking ties toward cheaper/free models on low-risk kinds (`docs`, `tooling`).
     - Enforce monotonic effort prior (higher effort never gets a lower prior than lower effort for the same model).
   - **Exploration guardrails**:
     - At most 10% exploration rate (`exploreRate = 0.10`).
     - Never explore on `complex` unless `options.explore === true`.
     - Never exceed `constraints.maxCostUsd`, and never explore more than one effort step below default.
     - Record `explored` boolean and `propensity` on the returned decision.
   - **Skills integration**:
     - Call `skillsRecommend.recommend(...)` (wrapped safely so a missing index yields `[]`) and attach ranked `skills` to the decision.
   - **CLI**:
     - Export `main(argv)` supporting `roostr route "<task>" [--kind <k>] [--owns <p1,p2>] [--explain] [--json]`.
     - Wire `argv[0] === 'route'` in `bin/roostr`.
2. **Update `src/advisor.js`**:
   - Delegate `detectKind` to `src/router.js` (fixing order-fragility).
   - Remove substring fallback in `findKindStats` (exact kind match only), while keeping all existing `test/advisor.test.js` tests green.
3. **Tests (`test/router.test.js`, `test/advisor.test.js`)**:
   - Cover tie-breaking `detectKind`, capability filtering, pins/overrides, hierarchical backoff, deterministic Thompson sampling with injected `rng`, exploration guardrails (`complex` blocked, propensity recorded), and `roostr route --explain --json`.
4. **Public hygiene**:
   - Zero em-dashes, zero external dependencies, zero machine-specific paths or private project names.

## Verification
Run:
```bash
node --test --import ./test/helpers/isolate.js test/router.test.js test/advisor.test.js
env -u HERDR_ENV ./verify.sh --public
```

## Report
Write your concise report to `docs/orchestration/reports/pkg-router-v2.md`.

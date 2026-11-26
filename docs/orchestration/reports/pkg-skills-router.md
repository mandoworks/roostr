# pkg-skills-router Report

## Summary
Upgraded skill indexing, linting, recommendation scoring, and compliance lift tracking across `src/skills-index.js`, `src/skills-recommend.js`, and `src/skill-library.js`.

## Changes
- **`src/skills-index.js`**:
  - Added `parseYamlList` to `parseFrontMatter` supporting inline (`tags: a, b`), bracketed (`tags: [a, b]`), and multi-line (`- item`) YAML lists for `tags` and `paths`.
  - Stored `paths` on indexed skill entries and persisted them through `writeIndex` and `loadIndex`.
  - Added `lintSkills(options)` and `roostr skills lint [--json]` CLI subcommand checking for missing `tags`, oversized byte counts, and invalid front matter.
- **`src/skills-recommend.js`**:
  - Exported `SKILLS_MAX = 5` and `DEFAULT_BYTE_BUDGET = 16384`.
  - Fixed `maxPerTask === 0` to return `[]`.
  - Added `owns` file path matching against skill `paths` globs/prefixes (`+3` per match).
  - Added Stage 2 learned lift scoring using `options.evidenceRows` (or `evidence.loadRows()`) joined by `runId` compliance entries, applying `10 * lift` once a skill has `>= 5` runs with a `lift:+/-X%(n=N)` reason.
  - Enforced total byte budget (`options.maxBytes || cfg.skills.maxBytes || DEFAULT_BYTE_BUDGET`).
- **`src/skill-library.js`**:
  - Delegated `roostr skills lint` to `skills-index.main`.
  - Added `skillLiftStats(entries)` helper to aggregate `runId`-keyed compliance entries.
- **Tests (`test/skills-index.test.js`, `test/skill-library.test.js`)**:
  - Added unit tests for YAML list parsing, `lintSkills`, `maxPerTask: 0`, `owns` path matching, byte budget enforcement, learned lift scoring, `lint` CLI delegation, and `skillLiftStats`.

## Verification
- `node --test --import ./test/helpers/isolate.js test/skills-index.test.js test/skill-library.test.js`: **41 passed, 0 failed**.
- `env -u HERDR_ENV ./verify.sh --public`:
  - Syntax check, manifest, zero-dependency audit, and public repo hygiene: **passed**.
  - Full test suite & standalone smoke: **2 unrelated failures** (`@simplewebauthn/server` missing in `dashboard/node_modules` for `advisor-spawn.test.js` / `approval-suggestions.test.js`, and `bin/roostr --json` standalone smoke error `Cannot read properties of null (reading 'wW:p13')`).

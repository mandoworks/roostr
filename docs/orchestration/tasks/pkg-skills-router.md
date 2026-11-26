# pkg-skills-router

## Goal
Upgrade skill indexing and recommendation to support YAML list `tags` and `paths` front matter, `roostr skills lint`, `owns` path matching, total byte budget enforcement, `maxPerTask: 0` support, and `runId`-joined learned lift scoring.

## Owns
- `src/skills-index.js`
- `src/skills-recommend.js`
- `src/skill-library.js`
- `test/skills-index.test.js`
- `test/skill-library.test.js`

## Requirements
1. **`src/skills-index.js`**:
   - Parse YAML list syntax for `tags:` and optional `paths:` front-matter fields (supporting inline `tags: a, b`, bracketed `tags: [a, b]`, and multi-line `- item` YAML lists). Store `paths` array on indexed skill entries.
   - Add `lintSkills(options)` and CLI subcommand `roostr skills lint [--json]` that checks indexed skills for missing `tags`, oversized byte counts (>8 KB), and invalid front matter, returning structured warnings/errors.
2. **`src/skills-recommend.js`**:
   - Export `SKILLS_MAX = 5` and `DEFAULT_BYTE_BUDGET = 16384`.
   - Respect `maxPerTask === 0` (return `[]`, fixing `Math.max(1, ...)`).
   - Stage 1 candidate scoring: `tags` (x3), `kind` (x3), `owns` file paths matched against skill `paths` globs/prefixes (x3), `description` terms (x1).
   - Stage 2 learned lift: accept optional `options.evidenceRows` (or load via `src/evidence.js`), compute per-`(skill, kind)` first-try pass lift when loaded vs not loaded once a skill has >= 5 runs, and add `w * lift` to the score with reason string (for example `lift:+15%(n=6)`).
   - Enforce a total byte budget (`cfg.skills.maxBytes || DEFAULT_BYTE_BUDGET`) in addition to `maxPerTask`.
3. **`src/skill-library.js`**:
   - Wire `roostr skills lint` delegation to `skills-index.main` (full `argv`).
   - Support `runId` on `recordCompliance` entries and add `skillLiftStats(entries)` helper so compliance can be joined by ledger `runId`.
4. **Tests (`test/skills-index.test.js`, `test/skill-library.test.js`)**:
   - Cover YAML list `tags`/`paths` parsing, `skills lint`, `maxPerTask: 0`, `owns` path matching, byte budget enforcement, and learned lift scoring.
5. **Public hygiene**:
   - Zero em-dashes, zero external dependencies, zero machine-specific paths or private project names.

## Verification
Run:
```bash
node --test --import ./test/helpers/isolate.js test/skills-index.test.js test/skill-library.test.js
env -u HERDR_ENV ./verify.sh --public
```

## Report
Write your concise report to `docs/orchestration/reports/pkg-skills-router.md`.

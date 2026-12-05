# wu-skill-budget

## Goal
Catch steering bloat, which name-overlap checks cannot see.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

## Owns
- `scripts/skill-checker.js`
- `test/skill-checker.test.js`

## Requirements
1. Per skill: warn when the front-matter description exceeds 300 chars, and fail with `--strict`. Report SKILL.md over 10 KB as a warning that names `references/` as the place for depth.
2. Whole root: print the total description chars and an estimated token cost (chars / 4) for always-loaded descriptions.
3. Keep `--evaluate` output compatible; add the new fields to `--json`.
4. Tests with temp skill roots.

## Acceptance
Running it on the skills repo lists the over-budget skills; `./verify.sh` passes.

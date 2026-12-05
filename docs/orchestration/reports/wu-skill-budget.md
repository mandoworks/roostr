# wu-skill-budget Report

Date: 2026-12-05

## Summary

Added the missing steering-budget gates to `scripts/skill-checker.js`:

- Per description: warn above 300 characters, and make `--strict` fail when any are
  over budget.
- Per SKILL.md: warn above 10 KB and name `references/` as the place for depth.
- Per root: report total description characters and an estimated token cost
  (`chars / 4`) for always-loaded text.

`--evaluate` keeps its existing shape. New information is additive: warning lines in
the human output and new fields in `--json`.

## Changes

### `scripts/skill-checker.js`

- Added `DESCRIPTION_MAX_CHARS = 300`, `SKILL_SIZE_WARN_BYTES = 10 * 1024`, and
  `CHARS_PER_TOKEN = 4`.
- Added `budgetFor(description, bytes, options)`, which returns `descriptionChars`,
  `descriptionOverBudget`, `sizeWarning`, and the warning strings. The size warning
  is scoped to real `SKILL.md` files and says:
  `move depth into references/ and leave SKILL.md a pointer`.
- Added `budgetSummary(items)`, which returns `skills`, `descriptionChars`,
  `estimatedTokens`, `descriptionLimit`, `sizeWarningLimit`, `overBudget`, and
  `oversized` for the whole root.
- Added `parseDescription(source)`, which reads folded (`>-`, `>`) and literal
  (`|-`, `|`) YAML block scalars. The shared front-matter parser returns only the
  indicator for wrapped descriptions, so on real skill files it would have measured
  `>-` instead of the actual text. This local reader measures the whole value.
- `evaluateCandidateDir()` now adds the per-item budget fields and a root-level
  `budget` object to its result.
- `main()` accepts `--strict` and returns exit code 1 when a description is over
  budget. The size warning does not fail, per the brief. `main()` also takes an
  optional `deps` argument so tests can capture output and isolate the catalog.
- Human output keeps the existing `evaluated ...` and `[verdict] name (...) - reason`
  lines, then prints one `warning:` line per budget issue and a final
  `descriptions: ...` total. JSON adds `strict`, `strictFailed`, per-item budget
  fields, and `evaluation.budget`.

### `test/skill-checker.test.js`

Seven tests against temp skill roots and temp state directories:

- folded and literal description parsing,
- the 300 and 10 KB boundaries,
- per-item fields and root totals across short, long, oversized, and folded skills,
- the 10 KB warning not firing for a `WORKFLOW.md` candidate,
- `--strict` failing only for description overage,
- text output listing warnings and totals.

## Behavior on the skills repo

Running `--evaluate` on the shared skills repo (53 unique skills; one duplicate
directory is a symlink) reports:

```
descriptions: 15900 chars total, ~3975 tokens always loaded (53 item(s); 30 over 300 chars, 9 over 10240 bytes)
```

`--strict` exits 1 with `strict: 30 description(s) over 300 chars`. Cross-checking
the same files with a full YAML parser gives 16,308 characters including the
duplicate symlink; the 408-character difference is exactly the duplicated `roostr`
description, so the unique total matches.

## Compatibility

- `--evaluate` text output is additive: existing lines and ordering are unchanged.
- `--json` gains fields but removes none.
- `syncContextIndex()` and the context catalog are untouched.
- The dashboard intake endpoint reads `evaluateCandidateDir()` and can ignore the new
  fields.

## Verification

- `node --test --import ./test/helpers/isolate.js test/skill-checker.test.js`
- Full unit suite: `node --test --import ./test/helpers/isolate.js --test-reporter=dot test/*.test.js`
- `./verify.sh` (all checks passed, including dashboard and web tests)

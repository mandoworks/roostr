# Report: pkg-p4-skill-index

Owner: dispatched worker (branch `crew/pkg-p4-skill-index`).
Task: `docs/orchestration/tasks/pkg-p4-skill-index.md`.
Status: Complete.

## Summary

Skills are now a routing input. A generated local index reads skill front
matter, a deterministic recommender ranks tags and descriptions against a task
and kind, tasks may name up to three skills, dispatch appends one pointer line
per skill to the prompt and records the attachment on the ledger, and the
runner tracks whether each pointer was opened within two minutes.

Zero new dependencies and no skill bodies in the index or ledger. A missing or
corrupt index degrades to no skills and never fails a dispatch.

## Owned files

- `src/skills-index.js` (new): front matter parsing, root resolution, index
  build, atomic write, tolerant load, `index`, `list` and CLI entry point.
- `src/skills-recommend.js` (new): stopword tokenizer, tag/description/kind
  scoring, 8 KB byte penalty, cap and one reason per pick. Pure and
  deterministic.
- `src/tasks.js`: optional `skills` validation (array, max three, known names,
  lowercase slug), `resolveSkills`, `buildTaskPrompt`, dispatch attachment and
  ledger payload.
- `src/runner.js`: `skills` and `skillsRead` on the registry row,
  `detectSkillsRead`, the two-minute compliance window and its call from
  `refreshHeadless`.
- `src/config.js`: `skills` defaults (`roots`, `maxPerTask: 3`, `enabled`,
  `auto: false`), normalisation, `ROOSTR_SKILLS_ROOTS` default handling and the
  `ROOSTR_SKILLS=off` override.
- `bin/roostr`: `skills` subcommand.
- `test/skills-index.test.js` (new, 16 tests).
- `docs/orchestration/reports/pkg-p4-skill-index.md` (this file).

Incidental, outside the owned list: `src/ledger.js` gained `skills` on the
spawn entry (the owned `tasks.js` calls it, but the entry is built in the
ledger). The `dashboard/node_modules` symlink used for the run is untracked and
ignored.

## Contract

`skills: { roots, maxPerTask, enabled, auto }`

- Defaults: the repo `skills/` plus `~/.roostr/skills-extra` when it exists,
  three per task, enabled, auto off.
- `ROOSTR_SKILLS_ROOTS` is a colon list and wins over config. Relative roots
  resolve from the repo root.
- `ROOSTR_SKILLS=off` disables attachment for the process.

Index (`~/.roostr/skills-index.json`, `ROOSTR_SKILLS_INDEX`):

- Reads `<root>/*/SKILL.md` (directory symlinks followed), parses `name`,
  `description`, optional comma `tags`, and records `bytes`, `root` and `dir`.
- A file without front matter is ignored. An unreadable root is a warning.
- Duplicate names collapse; the directory whose basename equals the name wins
  so a `crew-board -> roostr` symlink still points at `roostr/SKILL.md`.
- Sorted by name, written through the atomic state writer.

Recommendation:

- Task and kind tokens hit tags at three points and descriptions at one; a kind
  tag is worth three and a kind description hit one.
- Bytes over 8 KB lose one point per extra 2 KB.
- Hits sort by score, then smaller bytes, then name, capped at three.

Task and dispatch:

- `skills` is optional, an array, at most three, and every name must exist when
  an index is present. `tasks validate` rejects an unknown name.
- Explicit names win. With no names, picks are attached only when
  `config.skills.auto` is true.
- Each attachment appends `Skills: read <path> for <name>` to the prompt and
  puts `{ name, bytes }` on the ledger spawn entry (no body).

Compliance:

- Every attachment starts `false` on the registry row.
- `refreshHeadless` reads the log head within two minutes of `startedAt` and
  flips a name to `true` when `<name>/SKILL.md` or the stored file appears.
- Outside the window, or with an unread skill, the value stays as it was.

## Tests

`node --test test/skills-index.test.js`: 16 pass. Covers front matter parse and
skip, corrupt-root warning, index round-trip, canonical symlink directory, tag
order over description order, byte penalty, the cap, unknown and fourth task
skill rejection, pointer-line text, auto off, auto on with the ledger payload,
`ROOSTR_SKILLS=off`, compliance detection and window, config normalisation, and
the CLI commands.

## Verification

- `node --test test/skills-index.test.js`: pass.
- `env -u HERDR_ENV ./verify.sh`: all checks passed (syntax, full suite,
  dashboard suite via the linked `node_modules`, manifest, zero dependencies,
  hygiene, smoke).

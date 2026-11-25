# Package Brief: `pkg-p4-skill-index`

## Objective
Make skills a first-class routing input: a generated index from skill front matter, a deterministic recommender, a per-task `skills` field, dispatch pointers, and ledger recording of attachment and compliance. No runtime package manager.

## Owned Files (`owns`)
- `src/skills-index.js`
- `src/skills-recommend.js`
- `src/runner.js`
- `src/tasks.js`
- `src/config.js`
- `bin/roostr`
- `test/skills-index.test.js`
- `docs/orchestration/reports/pkg-p4-skill-index.md`

## Config
`skills: { roots: ["./skills"], maxPerTask: 3, enabled: true }`. Roots default to the repo `skills/` plus `~/.roostr/skills-extra` when present. Env: `ROOSTR_SKILLS_ROOTS` (colon list), `ROOSTR_SKILLS=off`.

## Index
Read every `<root>/*/SKILL.md`, parse front matter `name`, `description`, optional `tags` (comma list), take the byte size, and build `~/.roostr/skills-index.json` `{ generatedAt, skills: [{ name, description, tags, bytes, root }] }`. Ignore a file without front matter. A corrupt root is skipped with a warning, never a crash. `roostr skills index [--json]` regenerates and prints counts.

## Recommend
`roostr skills recommend --task "<text>" --kind <kind> [--json]` scores tag and description keyword hits against the task and kind, penalises bytes above 8 KB, and returns at most `maxPerTask` with a reason per pick. Deterministic, no LLM. `roostr skills list [--json]` prints the index.

## Task and dispatch
`tasks.json` gains an optional `skills` array (max 3, names must exist in the index). `tasks validate` rejects unknown names. Dispatch appends one line to the prompt: `Skills: read <path> for <name>` for each, and records `skills: [{ name, bytes }]` on the ledger spawn. A task with no `skills` and `skills.enabled` true gets the recommender's picks when `config.skills.auto` is true, otherwise none.

## Compliance
The runner records `skillsRead` by checking the log for each `<name>/SKILL.md` path within 2 minutes of spawn; a skill unread stays `false`. Store on the registry row.

## Tests
Index parse and skip, tag scoring order, byte penalty, max cap, unknown task skill rejected, dispatch pointer text, auto off, compliance detection from a fixture log, `ROOSTR_SKILLS=off`.

## Verification
- `node --test test/skills-index.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero new dependencies. No skill bodies in the ledger.
- Three skills maximum; a missing index falls back to no skills, never a failed dispatch.

# Managed skill and workflow library

As of 2026-12-07 (`632ab6c`, `src/skill-library.js`). Read before changing
`src/managed-library.js`, `src/skill-library.js`, `src/workflow-library.js`,
`src/skills-index.js` or `src/skills-recommend.js`.

Roostr is the trust layer over skills and workflows. It copies, hashes, diffs, verifies and
serves them. It is not the editor and it is not a second source of truth.

## One measured core, two roots

`src/managed-library.js` is the shared content-addressed core: it computes hashes, stores
revisions, tracks trust, diffs two revisions and never executes a shell. Skills and
workflows are thin wrappers over it.

- Skills root: `~/.roostr/skills/<name>/<hash>/`, catalog at
  `~/.roostr/skills-library.json` (`src/skill-library.js`).
- Workflows root: `~/.roostr/workflows`, with two kinds under one catalog: `sop` is a
  Markdown playbook and `dag` is an executable roostr tasks JSON or template
  (`src/workflow-library.js`).

Both catalogs are mode 0600. A revision is capped by a soft and hard byte limit; depth
belongs in `references/`, not in the main file.

## One source of truth

Skills are edited in one place, the skills repo (`~/workspace/skills-repo`, mandoworks/skills).
Everything else is derived from it:

- Harness folders (`~/.claude/skills`, `~/.config/opencode/skills`) are symlinks into it,
  made by the repo's `skills_manager.py sync`.
- The roostr library is filled by `roostr skills sync <skills-repo> --trust [--replace]`,
  which copies and hashes every skill whose bytes changed and starts each revision verified
  because the operator trusts that source. No skill is refused for size below the
  64 KB hard cap. A skill over 64 KB is reported and left out; it needs a lean `SKILL.md`
  with depth in `references/`.
- Since 2026-12-07 (`632ab6c`) the single command is
  `roostr skills sync --from-repo <skills-repo>`: it imports with trust, records the actor
  as `reviewedBy` on each new revision (note `trusted sync`), rebuilds the index, syncs the
  shipped copies and prints a per-skill `+added -removed` diff stat. `--json` returns the
  same report. The positional `roostr skills sync <dir>` import loop is unchanged.
- The few skills roostr ships in `./skills` are copies made by
  `node scripts/sync-shipped-skills.js <skills-repo>` (`--check` to detect drift). Never edit
  them in this repo. Since 2026-12-08 the copy and the check cover `SKILL.md` plus every
  `references/` file a shipped skill already carries (`scripts/sync-shipped-skills.js`);
  before that, shipped reference files drifted unnoticed. `scripts/skills-post-commit.sample` is a sample hook for the skills
  repo that runs the one command after each commit or merge (install it as both
  `post-commit` and `post-merge`; it skips linked worktrees and other branches, whose text
  nobody has reviewed); roostr never installs it. `verify.sh`
  step 8 runs the `--check` only when a skills repo is present, from `ROOSTR_SKILLS_REPO`
  or a `skills-repo` sibling found by walking up from the checkout.
- Routing is `roostr skills recommend`: deterministic keyword scoring over the index. Since
  2026-12-06 it reads folded (`>-`) descriptions, which 30 of 68 skills use and which used to
  index as the literal text `>-`, and it matches inflections (deploy, deployed). Run
  `roostr skills index` after a sync.

Size: no skill is refused or dropped for its size below the 64 KB hard cap (decided
2026-12-06, see the cleanup design record). A Mac
worker receives the text of any skill its path map cannot reach, inlined in the brief; a
large total only warns. The six `egm-*` links and the `crew-board` symlink were removed
from the skills repo, and `crew-board` is now a redirect stub.

## Trust states

An import is always copied and hashed. A new revision starts `unverified`. A human verify
records the actor and note. A trusted source may seed a revision as `verified`, but any
byte change creates a new hash and resets trust to `unverified`. `disabled` removes a skill
from the index without deleting its history.

The index serves only the active verified revision. A spawn never reads an arbitrary live
path from the source repo.

## Imports

An import comes from a local path or a pinned https git URL. The source, bytes and
mechanical checks are recorded. Bulk verify exists for a known-safe batch, behind the
passkey-gated dashboard bridge. Review notes travel with the revision.

## Index and dispatch

`src/skills-index.js` parses front matter (`tags`, `projects`, `paths`), hashes each skill
and enforces the byte budget. `src/skills-recommend.js` ranks candidates and returns
pointers: as of 2026-12-08 (`ru-skill-scope`), scoped skills (`projects:` or `paths:` front
matter) are only recommended when the repo name (resolved via `src/memory.js:97`) or an
`owns` path matches, unscoped skills stay global, and candidates require a minimum score of
3 (`MIN_SCORE = 3`, replacing the earlier `baseScore > 0` threshold). `src/tasks.js:783`
(`resolveSkills`) attaches at most the configured number and `src/tasks.js:814` appends one
`Skills: read <path>` line per skill to the worker prompt; explicitly named task skills
(`src/tasks.js:788`) bypass recommendation and are never filtered. The attachment is recorded
on the ledger, and read compliance is tracked separately from the outcome.

`roostr skills lint` requires tags and warns on oversized descriptions. `roostr skills
import|index|recommend|review|list` is the CLI surface.

## Steering budget

Added 2026-12-05 (`e81f86b`, task `wu-skill-budget`). `scripts/skill-checker.js` warns
above 300 characters per description, warns above 10 KB per `SKILL.md` and names
`references/` as the place for depth, and reports total description characters plus an
estimated always-loaded token cost (`chars / 4`). `--strict` exits 1 when any description
is over budget; the size warning does not fail. `budgetFor` holds the per-item fields and
`budgetSummary` the root totals; `--json` gains them without removing fields.

## Tests

Added 2026-12-05 (`207541c`, task `wu-test-gaps`). `test/managed-library.test.js` pins
import and hashing, trust reset on a byte change, disable and enable, `0600` modes and
the serialisation of two concurrent importers. `test/supervise.test.js` pins the
supervisor's success, failure and signal exit-code mapping. Neither file changed
`src/`.

## Source of truth

The skill originals live in the skills repo (`mandoworks/skills`), and the skills manager
syncs them to harness folders. Roostr only reads and imports; it must never become a second
editor. Two writers on the same skill text is the failure this design exists to prevent.
See [decisions.md](decisions.md) for the settled ruling and
an internal record for the migration.

## Design records

- [Centralized workflow library](../centralized-workflow-library.md): the hashed, passkey
  verified catalog and per-machine auto-pull.
- [Skill library design](../orchestration/skill-library-design.md): import, review queue,
  trust reset and GUI authority.
- Workflow upgrade design: skills single source of truth,
  the five adapted skills, and the keeper.

## Updating this page

If the trust model or a root changes, update this page and the design record together, with
the date and the commit.

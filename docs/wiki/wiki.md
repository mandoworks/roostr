# The wiki and its keeper

As of 2026-12-05 (`60bc34c` for the CLI, `4127158` for the keeper). Read before changing
`src/wiki.js` or the keeper wiring in `src/tasks.js`. Page style is
[conventions.md](conventions.md).

## Commands

`roostr wiki init [--dir <repo>] [--json]` scaffolds a wiki. It creates
`docs/wiki/index.md` and `docs/wiki/conventions.md` when absent, adds the two-line
`docs/wiki/index.md` pointer to `AGENTS.md` (never duplicating an existing one) and
creates a `CLAUDE.md` containing only `@AGENTS.md` when none exists. Existing pages,
`AGENTS.md` and `CLAUDE.md` are never overwritten, and a second run leaves the tree
byte-identical (`src/wiki.js:226`).

`roostr wiki lint [--dir <repo>] [--json]` fails non-zero for:

- relative Markdown links under `docs/wiki/` that do not resolve,
- a backticked repo path, with or without a line suffix, that does not exist,
- pages under `docs/wiki/` that `index.md` does not link.

A page with no `YYYY-MM-DD` date is a warning only, exit 0. Remote, absolute, anchor and
code-block links are ignored, as are globs, home paths, bare filenames and other repos
(`src/wiki.js:393`). Lint runs as step 3 of `./verify.sh`.

## The post-merge keeper

The keeper is queued automatically after a merged batch, not by hand. It is one pending
row of kind `docs` and effort `low` whose brief names the merged task ids, their report
paths and the union of their touched paths (`src/tasks.js:713`). The row owns
`docs/wiki/` and its own report, so the owns gate passes for the page edits.

Two trigger points call `queueWikiKeeper`:

- the accept path (`reviewTask('pass')`), once nothing in the tasks file is still
  `working` or `pending`, queues a keeper for every `done` task with no `keeperId`;
- `archiveTasks` queues one for the done tasks the accept path did not already cover.

`queueWikiKeeper` is idempotent: it stamps a `keeperId` on every task it covers and
refuses a merged set that a `keeperFor` row already names, so the two paths cannot queue
the same batch twice (`src/tasks.js:673`).

## Skip rule and config

`src/wiki.js:139` exempts the test and tests directories, `docs/wiki/` and a set of
lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `go.sum`
and similar). `keeperNeeded` returns false for an empty or fully exempt touched set, so
a batch that only changed tests or the wiki queues no keeper (`src/wiki.js:150`).

`config.wiki.keeper.enabled` defaults to `true` and `config.wiki.keeper.maxPerDay` to
`6` (`src/config.js:72`). Over the cap, `queueWikiKeeper` appends a ledger warning
(`kind: "wiki-keeper"`, `reason: "daily cap reached"`) and queues nothing. The count
covers the active tasks file and the day's archive file.

No model is hard-coded. The keeper asks `advisor.recommend` for kind `docs` and stores
the recommended model only when `validateEffort` accepts `low`; otherwise dispatch routes
it again (`src/tasks.js:783`). The brief tells the worker to follow
[conventions.md](conventions.md), date every claim, cite paths, run `roostr wiki lint` and
never touch code or tests (`src/wiki.js:166`).

`skills/roostr/SKILL.md` Phase 5 states that the keeper runs automatically after merges.

## Tests

`test/wiki.test.js` (15 tests) pins every lint rule, `--json`, exit codes and idempotent
init. `test/wiki-keeper.test.js` (11 tests) pins the skip rule, config defaults and the
cap warning, the brief contents, queue-on-accept, archive queueing, touched paths from a
real merged worktree diff and idempotency.

## Updating this page

Change the code and this page together. If a lint rule or the keeper cap changes, add the
new rule with its date and one line saying what it replaced.

# wu-wiki-cli Report

## Verification

Implemented `roostr wiki init` and `roostr wiki lint` against
`docs/orchestration/tasks/wu-wiki-cli.md`.

### `roostr wiki init [--dir <repo>] [--json]`

- Creates `docs/wiki/index.md` and `docs/wiki/conventions.md` when absent. The conventions
  page is an adapted copy of roostr's `docs/wiki/conventions.md`, with repo-specific links
  removed so a fresh scaffold lints clean.
- Creates or appends the two-line `docs/wiki/index.md` pointer in `AGENTS.md`. An existing
  pointer is detected by the `docs/wiki/index.md` string, so it is never duplicated.
- Creates `CLAUDE.md` containing `@AGENTS.md` only when no `CLAUDE.md` exists.
- Existing pages, `AGENTS.md` and `CLAUDE.md` are never overwritten.
- A second run reports `created: []`, `agents: kept`, `claude: kept`, and leaves the tree
  byte-identical.

### `roostr wiki lint [--dir <repo>] [--json]`

- Exits non-zero for relative markdown links in `docs/wiki/` that do not resolve.
- Exits non-zero for backticked repo paths such as `src/gone.js` and `src/gone.js:120`
  that do not exist. Line suffixes and ranges are stripped before the existence check.
- Exits non-zero for pages in `docs/wiki/` that are not linked from `index.md`.
- Warns only, exit 0, for pages with no `YYYY-MM-DD` date anywhere.
- Ignores remote, absolute, anchor and code-block links. It also ignores references to
  other repos, globs, home paths and bare filenames, and treats conventional project
  directories such as `src/` as repo paths even before the directory exists.

### Wiring

- `bin/roostr` dispatches `wiki` to `src/wiki.js` and its help text lists the command.
- `verify.sh` runs `node bin/roostr wiki lint` as step 3, after the unit tests. Later steps
  were renumbered.
- `docs/reference.md` documents both commands in the command block and in a `## Wiki`
  section.

## Files

- `src/wiki.js` (new): `conventionsTemplate` and `indexTemplate` at lines 29 and 75,
  `runInit` at 137, `backtickTarget` at 275, `lintWiki` at 304, `runLint` at 373.
- `test/wiki.test.js` (new): 15 tests covering every lint rule, `--json`, exit codes,
  existing-file handling and idempotent init.
- `bin/roostr`
- `verify.sh`
- `docs/reference.md`

## Test Result

`node --test --import ./test/helpers/isolate.js --test-reporter=dot test/*.test.js`

The first full run had one load-sensitive failure:
`test/checks.test.js` "refresh prunes results for checks no longer in the list" returned
`null` where it expected `false`. The same file passed 8/8 alone, and the full unit suite
passed inside `./verify.sh`. This is the known concurrency flake under machine load, not a
failure in the wiki code.

`./verify.sh` (with `HERDR_ENV` unset):

```
== 2. unit tests (node:test)
   ok   all tests pass
   ok   dashboard tests pass
   ok   web tests pass

== 3. wiki lint
roostr wiki lint: /home/ubuntu/workspace/roostr/.worktrees/wu-wiki-cli
  checked 5 pages, 8 links, 50 paths
  ok
   ok   docs/wiki lints clean

== result
   ALL CHECKS PASSED
```

## Acceptance

- `./verify.sh` passes with the new wiki lint step against roostr's own `docs/wiki/`.
- `roostr wiki init` on a fresh temporary git repository created the wiki and `AGENTS.md`
  and `CLAUDE.md`, and `roostr wiki lint` on that repository exited 0:
  `checked 2 pages, 2 links, 0 paths` and `ok`.
- Running init twice on the fresh repository left every file unchanged.

## Notes

- Dashboard and web `node_modules` do not exist in a fresh worktree. The test run used
  untracked symlinks to the main checkout's installs so the existing dashboard-dependent
  tests could run. No tracked file depends on them.
- No files outside the task's `owns` list were changed. `docs/wiki/conventions.md` still
  labels `roostr wiki lint` as planned; it was left for the wiki keeper because it is
  outside this task's `owns` list.

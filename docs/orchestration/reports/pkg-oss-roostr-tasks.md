# Report: pkg-oss-roostr-tasks

## Summary of Changes

1. **Base-diff `changedFiles()` & `baseSha` persistence (`src/tasks.js`):**
   - `dispatch()` now captures `git rev-parse HEAD` after `git worktree add` succeeds and persists it as `baseSha` on the task entry in `tasks.json`.
   - `validate()` accepts an optional `baseSha` string field on tasks (rejecting non-string values).
   - `changedFiles(cmd, cwd, baseSha = null)` diffs `<baseSha>..HEAD` when `baseSha` is provided and valid, or falls back to `git merge-base main HEAD` / `master` when `HEAD` is on a branch and differs from `HEAD`. It always unions with uncommitted changes (`git diff --name-only HEAD`) and untracked non-ignored files (`git ls-files --others --exclude-standard`), filtering vendored/symlinked artifacts and returning deduplicated, sorted relative paths.
   - `verifyTask()` passes `baseSha` from the task record to `changedFiles()`.

2. **Directory prefix & glob support in `checkOwns()` (`src/tasks.js`):**
   - `normalizeOwn()` normalizes slashes, strips leading `./` and trailing `/`, and rejects empty strings, absolute paths, and `..` traversal segments.
   - `checkOwns()` supports exact file matches, directory prefix matches (`tests/` or `tests` matching `tests/foo.js` and `tests/sub/bar.js` without matching `tests-extra/foo.js`), and glob patterns with `*` (single segment) and `**` (any depth). Traversal or absolute paths in `changed` are always flagged as offenders.

3. **Optional per-task `verify` command (`src/tasks.js`):**
   - `validate()` accepts an optional `verify` string field (trimmed, max 500 chars; rejects non-strings).
   - `verifyTask()` runs `env -u HERDR_ENV sh -c <task.verify>` in the worktree when `task.verify` is set, and keeps the existing `env -u HERDR_ENV ./verify.sh` default when omitted.

4. **Auto-symlink gitignored assets in worktrees (`src/tasks.js`):**
   - Added `readWorktreeSymlinks()` using `crewfile.parseToml()` to read `[worktree].symlink` from `.roostr.toml` (or `.crew-board.toml`) in the repo root.
   - Added `symlinkWorktreeAssets()` right after `git worktree add` in `dispatch()`, rejecting `..` and absolute paths, creating parent directories as needed, and symlinking existing `<repoRoot>/<rel>` into `<worktreeDir>/<rel>` without failing dispatch if a source path is missing.
   - Also updated `dispatch()` to resolve default `.worktrees` relative to `cwd` (`deps.cwd || process.cwd()`).

5. **`roostr tasks archive` subcommand (`src/tasks.js`):**
   - Added `archiveTasks()` wired to `roostr tasks archive [--file <path>] [--json]` in `main()` and `USAGE`.
   - Moves tasks with `status === "done"` out of the active `tasks.json` into `<tasksDir>/archive/<YYYY-MM-DD>.json` (which is `docs/orchestration/archive/<YYYY-MM-DD>.json` for the default task file), merging/appending if today's archive file already exists, and handles zero done tasks as a clean no-op printing count `0`.

## Verification

- `node --test --import ./test/helpers/isolate.js test/tasks.test.js`: **15/15 passed** (9 existing + 6 new tests covering all 5 features).
- `node --test --import ./test/helpers/isolate.js test/roostrd.test.js`: run to confirm backwards compatibility of `checkOwns`, `changedFiles`, and `verifyTask`.
- `./verify.sh`:
  - Syntax check, manifest check, zero-dependency audit, public repo hygiene, and standalone smoke check all passed.
  - Unit tests failed only in `test/advisor-spawn.test.js` and `test/approval-suggestions.test.js` due to missing `dashboard/node_modules` (`Cannot find module '@simplewebauthn/server'`) in this isolated worktree.

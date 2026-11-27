# Task: pkg-oss-roostr-tasks — Worktree diff, directory/glob owns, per-task verify, worktree symlinks, and task archive

You are working in an isolated git worktree of `/home/ubuntu/workspace/roostr`. Work ONLY inside this worktree and ONLY modify your owned files.

## Owned Files
- `src/tasks.js`
- `src/config.js`
- `test/tasks.test.js`
- `docs/orchestration/reports/pkg-oss-roostr-tasks.md`

## Requirements

1. **Fix `changedFiles()` in `src/tasks.js` so committed worktree changes are never missed:**
   - When creating a worktree (`git worktree add`), capture the base commit SHA (`git rev-parse HEAD`) and persist it as `baseSha` on the task entry in `tasks.json` (allow optional `baseSha` string field during validation).
   - In `changedFiles(dir, baseSha)` (keep default `baseSha` optional for backwards compatibility):
     - If `baseSha` is provided and valid, include `git diff --name-only <baseSha>..HEAD`.
     - Else if `HEAD` is on a branch and `git merge-base main HEAD` (or `master`) succeeds and differs from `HEAD`, include `git diff --name-only <mergeBase>..HEAD`.
     - Always union with uncommitted changes (`git diff --name-only HEAD`) and untracked non-ignored files (`git ls-files --others --exclude-standard`).
     - Deduplicate and sort the returned relative paths.

2. **Fix `checkOwns()` in `src/tasks.js` to support directory prefixes and simple globs:**
   - Preserve exact string matching (`a/b.js` matches `a/b.js`).
   - Support directory prefix matching: an `owns` entry like `"tests/"` or `"tests"` matches `"tests/foo.js"` and `"tests/sub/bar.js"` (without falsely matching `"tests-extra/foo.js"`).
   - Support simple glob patterns with `*` (single segment) and `**` (any depth), e.g. `"test/*.test.js"`, `"src/**/*.js"`.
   - Keep existing path traversal (`..`) and absolute path rejection in `normalizeOwn()` intact.

3. **Optional per-task `"verify"` command in `src/tasks.js`:**
   - Allow an optional string field `verify` on each task in `tasks.json` (trimmed, reasonable max length like 500 chars).
   - In `verifyTask()`, if `task.verify` is set, run that shell command inside the worktree (`sh -c <task.verify>`) instead of hardcoding `./verify.sh`. When omitted, keep the existing `./verify.sh` default.

4. **Auto-symlink gitignored assets in worktrees (`[worktree].symlink`):**
   - Read optional `[worktree]` `symlink = [".venv", "node_modules", ".env"]` from `.roostr.toml` in the repo root (use a clean, minimal parser or existing TOML helper in `src/` — inspect existing TOML parsing in `src/` first; do NOT add external npm dependencies).
   - Right after `git worktree add` succeeds, for each relative path in `worktree.symlink` (rejecting `..` or absolute paths): if `<repoRoot>/<rel>` exists and `<worktreeDir>/<rel>` does not exist, create parent dirs if needed and `fs.symlinkSync(srcPath, dstPath)`. Never fail dispatch if a configured path does not exist in `<repoRoot>`.

5. **Add `roostr tasks archive` subcommand:**
   - `roostr tasks archive [--file <path>] [--json]` moves all tasks with `status === "done"` out of the active `tasks.json` into `docs/orchestration/archive/<YYYY-MM-DD>.json` (appending/merging if today's archive file already exists), keeping remaining non-done tasks in `tasks.json`.
   - Handle zero done tasks cleanly (no-op, prints count 0).

6. **Tests & Verification:**
   - Add thorough unit tests in `test/tasks.test.js` covering all 5 features above.
   - Run `node --test --import ./test/helpers/isolate.js test/tasks.test.js` and `./verify.sh` before finishing.
   - Commit your changes cleanly inside this worktree and write a concise report to `docs/orchestration/reports/pkg-oss-roostr-tasks.md`.

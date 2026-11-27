# Task: pkg-oss-roostr-share-cli — Mask keySecret, sync opt-in share docs, fix EPIPE, and update CLI --help

You are working in an isolated git worktree of `/home/ubuntu/workspace/roostr`. Work ONLY inside this worktree and ONLY modify your owned files.

## Owned Files
- `bin/roostr`
- `src/share.js`
- `src/board/index.js`
- `test/share.test.js`
- `test/board.test.js`
- `docs/orchestration/reports/pkg-oss-roostr-share-cli.md`

## Requirements

1. **Graceful `EPIPE` handling in `bin/roostr`:**
   - Attach an `error` listener to `process.stdout` (and `process.stderr`) early in `bin/roostr`: if `err && err.code === 'EPIPE'`, call `process.exit(0)` cleanly instead of throwing an uncaught stack trace when piped (e.g. `roostr --json --all | head -c 200`).
   - Update the top header comment in `bin/roostr` so `roostr share [...]` says `opt-in signed run sharing for the public board` (not `opt-out`).

2. **Mask `keySecret` and fix opt-in copy in `src/share.js`:**
   - Inspect `src/share.js` around line 537 (`key secret: ${payload.keySecret}`) and any other human output printing `keySecret`:
     - Mask `keySecret` in human status output (e.g. `••••${secret.slice(-4)}` when length >= 8, or `••••` when shorter/present, `(none)` when absent). Never print the raw plaintext `keySecret` in default `roostr share status`.
     - In `--json` mode, also redact `keySecret` by default (e.g. `keySecret: maskSecret(...)` or `hasKeySecret: Boolean(...)`) unless a test specifically checks an internal return object — check `test/share.test.js` first so you preserve or cleanly update any assertions!
   - Update all comments, help strings, and status messages in `src/share.js` (e.g. lines 2-8, line 391) so they accurately state that leaderboard sharing is **opt-in** (`share.mode` defaults to `'off'`, enabled with `roostr share enable`), matching `src/config.js`.

3. **Update `HELP` in `src/board/index.js` for standalone headless positioning:**
   - Rewrite the `HELP` string so `roostr --help` leads with standalone headless multi-agent orchestration (no Herdr requirement; note Herdr is optional via `roostr attach --herdr`).
   - Document all core commands implemented in `bin/roostr`: `run`, `wait`, `daemon`, `registry`, `route`, `recommend`, `tasks`, `approval`, `share`, `attach`, `t3`, `skills`, `summary`, `init`, `board`.

4. **Tests & Verification:**
   - Add/update unit tests in `test/share.test.js` (verify `roostr share status` masks `keySecret` and never leaks full secret) and `test/board.test.js` (verify `roostr --help` lists standalone headless commands and `EPIPE` exits cleanly when piped).
   - Run `node --test --import ./test/helpers/isolate.js test/share.test.js test/board.test.js` and `./verify.sh`.
   - Commit your changes cleanly inside this worktree and write a concise report to `docs/orchestration/reports/pkg-oss-roostr-share-cli.md`.

# Report: `pkg-p2-state-lock-and-hygiene`

Status: DONE.

## Objective recap

Make `src/state.js` safe against same-process `.tmp` collisions and
cross-process read-modify-write races, generalize worker id validation so
standalone headless worker ids work in `roostr report`, and clean the tracked
tree so `env -u HERDR_ENV ./verify.sh --public` passes with 0 failures.

## What changed

### 1. Atomic unique temp file + advisory lock (`src/state.js`)

- Added a module-level monotonic `tmpSeq` counter and switched `writeJson`'s
  temp name from `${file}.${process.pid}.tmp` to
  `${file}.${process.pid}.${++tmpSeq}.${crypto.randomBytes(4).toString('hex')}.tmp`.
  Two writes in the same process and millisecond now get distinct temp files,
  and the random suffix keeps them apart across processes.
- Added and exported `withFileLock(file, fn, opts)` with defaults
  `{ timeoutMs: 2500, staleMs: 15000 }`. It takes a sibling `<file>.lock` with
  `fs.openSync(lockPath, 'wx', 0o600)`, writes `{ pid, at }`, reclaims a lock
  whose holder pid is dead (`process.kill(pid, 0)` fails with ESRCH) or older
  than `staleMs`, waits with a synchronous `Atomics.wait` backoff, and releases
  the lock in a `finally` block. A non-EEEIST open error propagates.
- Added and exported `updateJson(file, fallback, mutatorFn)`, a read-modify-write
  that runs entirely inside `withFileLock`.

### 2. Standalone worker ids (`src/state.js`, `src/report.js`)

- Added and exported `validWorkerId(id)`: accepts Herdr pane ids (`w1:p2`) and
  standalone runner ids (`opencode-1a2b3c-abcdef`) against
  `^[A-Za-z0-9_.:-]{1,64}$`, rejecting `..`, `/`, `\`, and leading dots.
  `validPaneId` is exported as an alias of `validWorkerId`; `eventFile` still
  rejects traversal so no id can point outside the state dir.
- `src/report.js` now accepts `--worker <id>` as a synonym for `--pane <id>`
  (including `--worker=<id>`), and when neither flag is given it falls back to
  `process.env.ROOSTR_AGENT_ID || process.env.HERDR_PANE_ID`. `USAGE` and
  `FLAG_HELP` document both. `readReport` and `pruneReports` use `validWorkerId`.

### 3. Public repo hygiene (`verify.sh`, docs, config)

- `dashboard/src/config.js`: removed the hardcoded agents and agent-status
  machine paths; `staticDir` is now `env.STATIC_DIR || path.join(museDir, 'agents')`
  with `museDir = env.ROOSTR_MUSE_DIR || path.join(homeDir, '.roostr')`,
  `statusPath` is derived from `museDir`, and `rpId`/`origin` default to
  `env.ROOSTR_PRIMARY_HOST || 'ovh'`.
- Removed `HELP-ARGON.md` and `AGENT-PROMPT.md`.
- Scrubbed every remaining `FORBIDDEN_PATTERN` match from tracked files:
  `FABLE.md`, `PLAN.md`, `dashboard/README.md`, `docs/agents-board-names-design.md`,
  both `docs/orchestration/handoffs/*.md`, and the `pkg-dashboard` /
  `pkg-skill-sync` reports and task briefs. Machine paths became `$STATIC_DIR`,
  `$SKILLS_REPO`, `$ROOSTR_REPO`, `$DASHBOARD_DIR`, or `$AGENT_STATUS_DIR`;
  operator names became "the operator" and network references became
  "private network".
- `verify.sh`: the manifest check now runs only when `herdr-plugin.toml` or
  `integrations/herdr/herdr-plugin.toml` exists (and reports which file it
  checked); the smoke section now runs `node bin/roostr --json` when
  `HERDR_ENV` is unset instead of skipping.

## Tests

- `test/security.test.js` gained: unique-temp-name and no-leftover-`.tmp`
  checks, `validWorkerId` accept/reject matrix, `withFileLock` dead/stale
  reclaim plus live-holder timeout, and a 6-process `updateJson` increment test
  that proves the advisory lock loses no update.
- `test/report.test.js`: updated the id-validity test to the new
  `validWorkerId` contract (alias identity, standalone ids, traversal rejects)
  and added `--worker` / env-fallback coverage. The file now clears
  `ROOSTR_AGENT_ID` / `HERDR_PANE_ID` for its duration so a missing `--pane`
  stays an error regardless of the shell environment.
- `test/state.test.js`: the `eventFile` rejection case now uses a leading-dot
  id instead of a multi-colon id, which is now a valid worker id.

## Evidence

```
$ node --test test/security.test.js
# tests 10
# pass 10
# fail 0

$ env -u HERDR_ENV ./verify.sh --public
   ok   all tests pass
   ok   herdr-plugin.toml parses ...
   ok   crew-board's TOML reader also parses herdr-plugin.toml
   ok   no package.json, no node_modules
   ok   every require is a Node builtin or a local file
   ok   no machine paths or private project names in shipped files
   ok   no em dashes
   ok   no shell execution ...
   ok   bin/roostr --json read the standalone board with HERDR_ENV unset
   ALL CHECKS PASSED

$ cd dashboard && node --test test/*.test.js
# tests 34
# pass 34
# fail 0

$ ROOSTR_STATE_DIR=<tmp> node bin/roostr report --worker opencode-abc --ctx 42
$ cat <tmp>/opencode-abc.json
{"ctx":42,"tokens":1000,"pane":"opencode-abc","at":...}
```

## Scope note

The task's hygiene objective is repo-wide ("clean up all repository files"), so
in addition to the owned files this change edited a small number of historical
internal docs and two test files outside the `owns` list:

- Historical docs (`FABLE.md`, `PLAN.md`, `dashboard/README.md`,
  `docs/agents-board-names-design.md`, both handoffs, and four old
  report/task files) were scrubbed of private names and machine paths. No
  active P2 package owns these paths, so there is no overlap.
- `test/report.test.js` and `test/state.test.js` were updated because the
  `validWorkerId` generalization intentionally changes id validity, and the
  new `--pane` env fallback makes a bare `roostr report` valid when
  `HERDR_PANE_ID` is set. Without these updates the existing suite fails, which
  would fail `verify.sh`. The security-relevant assertions (traversal and
  empty-id rejection) are preserved.

## Files changed

- `src/state.js`, `src/report.js`
- `verify.sh`
- `dashboard/src/config.js`, `dashboard/README.md`
- `test/security.test.js`, `test/report.test.js`, `test/state.test.js`
- `FABLE.md`, `PLAN.md`, `docs/agents-board-names-design.md`
- `docs/orchestration/handoffs/latest-roosty.md`,
  `docs/orchestration/handoffs/ovh-roosty-argon.md`
- `docs/orchestration/reports/pkg-dashboard.md`,
  `docs/orchestration/reports/pkg-skill-sync.md`
- `docs/orchestration/tasks/pkg-dashboard.md`,
  `docs/orchestration/tasks/pkg-skill-sync.md`
- removed `HELP-ARGON.md`, `AGENT-PROMPT.md`

MARTIN_DONE

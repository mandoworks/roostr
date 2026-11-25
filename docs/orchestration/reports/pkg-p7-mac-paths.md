# Report: pkg-p7-mac-paths

Owner: dispatched worker (branch `crew/pkg-p7-mac-paths`).
Task: `docs/orchestration/tasks/pkg-p7-mac-paths.md`.

## What changed

Scope is exactly the owned files. A mac-marked task now maps every path it will
read or write to the Mac checkout before the prompt crosses the ssh link, and an
absolute path that no `cwdMap` prefix covers is refused before a worktree is cut
or a worker starts. An OVH dispatch is byte-for-byte unchanged.

- `src/t3remote.js`: new `mapPath`
- `src/tasks.js`: mac prompt mapping, refusal, and the mapped dispatch line
- `src/runner.js`: explicit mac cwd mapping is strict
- `test/t3remote.test.js`: new prompt-mapping, refusal and payload tests
- `test/t3-integration.test.js`: the dispatch proof now checks the mapped prompt
- `docs/orchestration/reports/pkg-p7-mac-paths.md` (this file)

### `src/t3remote.js`

`mapPath(p, options, { strict })` maps one path for a mac worker. It delegates to
`mapCwd`, so the longest configured `cwdMap` prefix still wins.

- A relative path (a `brief` or `report` that is worktree-relative) is returned
  unchanged: once the worktree is mapped, a relative path already points at the
  Mac.
- An absolute path under a prefix is rewritten to the Mac path.
- Without `strict` an unmapped absolute path is returned unchanged, exactly like
  `mapCwd`, so existing callers are unaffected.
- With `strict` an unmapped absolute path throws
  `no cwdMap entry covers <path> (covered prefixes: ...)`, naming the path and
  the prefixes that were checked.

### `src/tasks.js`

- `buildTaskPrompt(task, worktree, skills, { mapPath })` maps the worktree, the
  brief pointer, the report pointer and every skill pointer when a mapper is
  given. With no mapper it is identity, so the OVH prompt is unchanged.
- `dispatch` maps every mac path before `git worktree add` runs: the worktree,
  the brief and report, and each attached skill. A failure becomes a
  `failed` row with the readable error, `spawnHeadless` is never called, no
  worktree is cut, and the task stays `pending`.
- The prompt is built from the original task and skills with the strict mapper,
  and the mapped skill paths are what the runner receives, so the registry row
  records the Mac skill files too.
- `formatDispatch` shows the mapped target for a mac row:
  `dispatched <id> -> /mnt/mac/repo/wt/<id> (mac; local /tmp/local-repo/wt/<id>)`.
  The dry run shows the would-be mapped path as well.

### `src/runner.js`

`spawnHeadless` maps the mac cwd with `mapPath`. An **explicit** cwd outside
`cwdMap` returns a readable error before the ssh process is spawned, so a local
path is never silently handed to the Mac. An implicit cwd (no `--cwd` given) keeps
the previous non-strict behaviour.

## Design notes

- **One mapper, one rule.** `mapPath` is the only path rule for the link; both
  the prompt builder and the runner use it. Nothing rewrites the prompt text by
  pattern, so a path can never be half-mapped.
- **Refuse, never guess.** An absolute path outside `cwdMap` is a config gap,
  not something to silently send as a local path. The error names the path and
  the prefixes so the fix is obvious.
- **The row keeps both views.** The registry row stores the mapped `cwd` and
  keeps the original as `localCwd`, so the board shows where the Mac works and
  the operator can still see the local worktree.
- **Local is untouched.** A `placement` other than `mac`, and a relative brief
  or report, take the existing path.

## Verification

- `node --test test/t3remote.test.js test/t3-integration.test.js`: 45 passed,
  0 failed.
- `node --test test/*.test.js`: 1027 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: exited 0, `ALL CHECKS PASSED`. Syntax, the
  full suite, dashboard and web suites, manifest, zero-dependency audit,
  hygiene, the shell guard and the standalone smoke all ok.
- The worktree had no installed dashboard or web packages, so the shared
  `dashboard/node_modules` and `web/node_modules` from the main checkout were
  linked in before the verify run. They are ignored by the zero-dependency audit
  and are not tracked.

New coverage in the owned tests:

- `mapPath` maps an absolute path, keeps a relative one and refuses an unmapped
  absolute path in strict mode.
- `buildTaskPrompt` maps a worktree, a brief, a report and two skills, and the
  result contains no `/tmp/local-repo`.
- A mac dispatch sends the mapped worktree, brief, report and both skill
  pointers; the local path is still the spawn cwd only.
- A mac path outside `cwdMap` is refused before any worktree or launch.
- A full `tasks dispatch` into a real `runner.spawnHeadless` (fake spawn)
  contains no local checkout path in the ssh payload, and the row stores the
  mapped `cwd` with the local one as `localCwd`.
- `spawnHeadless` refuses an unmapped explicit mac cwd before spawning.

## Limits

No live Mac was reachable from this worker, so the mapped prompt is proven with
fake `spawn`/`execFile` argv capture, not a real link. The first real mac
dispatch should watch `roostr run logs <id>` once to confirm the mapped paths on
the Mac.

## Follow-ups (not in scope)

- The board and web dispatch drawer still show the local worktree only; a mac
  row could surface the mapped path from `cwd` next to `localCwd`.
- `cwdMap` keys are literal; a `~` prefix in a key is not expanded. A future
  pass could normalize a `~` key against the operator's home.

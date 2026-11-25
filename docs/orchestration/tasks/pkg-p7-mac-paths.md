# Package Brief: `pkg-p7-mac-paths`

## Objective
A mac worker must see the Mac paths, not the OVH worktree and skill paths. Map
every path in the prompt before it crosses the link.

## Owned Files (`owns`)
- `src/runner.js`
- `src/tasks.js`
- `src/t3remote.js`
- `test/t3remote.test.js`
- `test/t3-integration.test.js`
- `docs/orchestration/reports/pkg-p7-mac-paths.md`

## Work
1. The spawn prompt for a mac task maps cwd, worktree, brief and every attached
   skill pointer through `t3remote.mapCwd`. No `/home/...` or local checkout path
   survives in the text sent to the Mac.
2. The row stores the mapped remote cwd, not the local one, and the report line
   says so.
3. An unmapped path outside `cwdMap` is refused with a readable error before
   launch, never silently left local.
4. Tests: prompt mapping for worktree, brief and two skills; refusal for an
   unmapped path; no local absolute path in the launch payload.

## Verification
- `node --test test/t3remote.test.js test/t3-integration.test.js`
- `env -u HERDR_ENV ./verify.sh`

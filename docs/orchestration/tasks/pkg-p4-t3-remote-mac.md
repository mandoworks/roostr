# Package Brief: `pkg-p4-t3-remote-mac`

## Objective
Let a mac-marked t3 task run on the linked Mac through a small SSH shim that calls the local t3 CLI there. Queue the task when the Mac is asleep. Local OVH behaviour stays unchanged.

## Owned Files (`owns`)
- `src/t3remote.js` (new)
- `src/runner.js`
- `src/t3.js`
- `src/tasks.js`
- `src/config.js`
- `test/t3remote.test.js`
- `docs/orchestration/reports/pkg-p4-t3-remote-mac.md`

## Config
`config.t3Remote = { sshHost, cwdMap, connectTimeoutMs }`, all optional. `sshHost` is an ssh alias or `user@host`. `cwdMap` maps a local path prefix to the Mac path of the same repo. Env overrides: `ROOSTR_T3_REMOTE_HOST`, `ROOSTR_T3_REMOTE_MAP` (`local=remote,local=remote`). A remote of `mac` placement only works when `sshHost` is set.

## Behaviour
1. **Probe**: `ssh -o BatchMode=yes -o ConnectTimeout=<ms> <host> true`. Cached 30s. A probe failure is "mac offline".
2. **Dispatch**: placement `mac` with kind `t3` builds the same `thread start` argv but prefixed by `ssh <host> --`, with the task cwd mapped through `cwdMap`. Record `remoteHost` and the mapped cwd on the row. The SSH process is the worker pid.
3. **Capture and status**: use the remote `t3 thread list` and `thread show` through `ssh` for the title lookup and status. Never assume local state exists for a Mac thread.
4. **Resume**: a mac t3 row resumes with `ssh <host> -- t3 thread send <id> ...`.
5. **Queue**: `tasks dispatch` keeps a `mac` task pending with `action: "queued"` and the reason `mac offline` when the probe fails; it does not mark it failed and does not fall back to OVH. A later dispatch retries it.
6. **Preflight**: no remote host configured on a mac task is a clear failure. A provider or link error from the remote surfaces as the remote stderr line.
7. **Link state**: expose `t3Remote.probe()` so the board and dispatch can show `mac online|offline` without starting anything.

## Tests (`test/t3remote.test.js`)
Fake `execFile`/spawn: mapped cwd, remote argv prefix, probe cache true and false, queued dispatch on offline, fail on no host, resume through send, stderr surfaced, local t3 untouched.

## Verification
- `node --test test/t3remote.test.js`
- `node --test test/runner.test.js test/tasks.test.js test/t3.test.js test/t3remote.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- No shell strings: args arrays through `execFile` and `spawn` only.
- `BatchMode=yes` everywhere so a passphrase prompt cannot hang a worker.
- Mac failure never changes OVH behaviour.

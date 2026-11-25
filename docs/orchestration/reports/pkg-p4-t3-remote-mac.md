# Report: pkg-p4-t3-remote-mac

Owner: dispatched worker (branch `crew/pkg-p4-t3-remote-mac`).
Task: `docs/orchestration/tasks/pkg-p4-t3-remote-mac.md`.

## What changed

Scope is exactly the owned files. A mac-marked t3 task now runs the same t3
thread argv through `ssh` on the linked Mac, queues while the Mac is asleep, and
leaves a local OVH run byte-for-byte unchanged.

- `src/t3remote.js` (new)
- `src/runner.js`
- `src/t3.js`
- `src/tasks.js`
- `src/config.js`
- `test/t3remote.test.js` (new)
- `docs/orchestration/reports/pkg-p4-t3-remote-mac.md` (this file)

### `src/t3remote.js` (new)

Zero dependencies; `child_process.execFile` only.

- `settings(options)` resolves `config.t3Remote` (`sshHost`, `cwdMap`,
  `connectTimeoutMs`, all optional). `ROOSTR_T3_REMOTE_HOST` and
  `ROOSTR_T3_REMOTE_MAP` (`local=remote,local=remote`) always win, so a machine
  can point at a Mac without editing the stored file. A host that is not a plain
  host or `user@host` is ignored.
- `mapCwd(cwd, settings)` returns the Mac path of the same repo by the longest
  matching local prefix. An unmapped path is returned unchanged.
- `sshInvocation(args, settings)` builds the argv only:
  `ssh -o BatchMode=yes -o ConnectTimeout=<s> <host> -- <args>`. No shell.
- `probe()` runs `ssh ... -- true`, caches both answers for 30 s, and returns a
  boolean. `probeDetail()` also keeps the last stderr line.
  `resetProbe()` clears the cache. The cache is keyed by host, so a settings
  change is not served a stale answer.
- `preflight()` runs `ssh ... -- t3 --version` and returns
  `{ ok, stdout, stderr }`, with the remote stderr preserved verbatim.

### `src/runner.js`

- `buildRunnerCommand('t3', ...)` with `placement: 'mac'` maps the cwd and
  returns `{ bin: 'ssh', args: [...ssh prefix, ...thread args] }`. A resume is
  still `thread send <id>`, just wrapped in ssh. Without a host it throws a
  clear error.
- `spawnHeadless` resolves the remote settings for a mac t3 run, refuses a
  missing host, and makes the ssh process the worker pid. Registry rows record
  `host: 'mac'`, `remoteHost`, the mapped `cwd` and the original `localCwd`.
- `refreshHeadless` sends both the title lookup and the status read back through
  ssh for a row with `remoteHost`, so no local thread state is assumed.
- `roostr run` for a mac t3 skips the local binary checks, requires a host,
  probes the link, and runs the remote preflight. An offline Mac reports the
  connect error; a remote failure reports the remote stderr line. OVH runs keep
  the old local availability and version checks.

### `src/t3.js`

`findThreadByTitle` and `threadStatus` accept `opts.remote`. When present the
call goes through `t3remote.sshInvocation`, and the project path is mapped
first. `opts.execFile` is injectable so tests never touch a real ssh.

### `src/tasks.js`

- Task rows accept `placement` (alias `host`), limited to `ovh` or `mac`.
- `tasks dispatch` checks a mac task before cutting a worktree. No host is a
  failed row with a clear message. A failed probe keeps the row `pending` with
  `action: "queued"` and reason `mac offline`; a later dispatch retries it. The
  task is never marked failed and never falls back to OVH.
- Online mac tasks dispatch with `placement` and a placement reason, and pass
  the resolved remote settings to the runner. JSON output gains a `queued`
  count; queued rows do not change the exit code.

### `src/config.js`

`t3Remote` is a defaulted, normalized config block: host validation, `cwdMap`
as an object or `local=remote` list, and a 100-60000 ms connect timeout. A bad
value warns and falls back.

## Design notes

- **One argv contract.** A mac run is the exact OVH argv with an ssh prefix, so
  there is nothing mac-specific to keep in sync in the thread builder.
- **Queue, do not reroute.** The probe is the only gate. Offline is a visible
  queued row, not an OVH run and not a failure.
- **No local state for a Mac thread.** Lookup and status always go through ssh;
  refresh never assumes the local t3 store knows the thread.
- **Passphrase cannot hang a worker.** `BatchMode=yes` is on every ssh call,
  including the probe and the preflight.
- **Local behaviour is untouched.** A `placement` other than `mac`, or any
  non-t3 kind, takes the existing path.

## Verification

- `node --test test/t3remote.test.js`: 19 passed, 0 failed.
- `node --test test/runner.test.js test/tasks.test.js test/t3.test.js test/t3remote.test.js`:
  50 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: exited 0. `ALL CHECKS PASSED`; syntax, the
  full suite, dashboard and web suites, manifest, zero-dependency audit,
  hygiene, the shell guard and the standalone smoke all ok.
- The worktree has no installed dashboard or web packages, so the shared
  `dashboard/node_modules` and `web/node_modules` from the main checkout were
  linked in before the verify run. They are ignored by the zero-dependency
  audit and are not tracked.

## Limits

No live Mac was reachable from this worker, so the SSH transport is proven with
fake `execFile`/`spawn` argv capture, not a real link. The first real mac
dispatch should watch `roostr run logs <id>` once to confirm the pairing and the
remote t3 provider.

## Follow-ups (not in scope)

- Show `t3Remote.probe()` as `mac online|offline` in the board and the web
  dispatch drawer; this package only exposes it.
- A `roostr t3 remote status` one-liner for the operator.
- Per-kind mac defaults once real Mac threads have run for a while.

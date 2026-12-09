# Worker liveness, ownership and the daemon lock

As of 2026-12-05 (`1a4d237`, task `wu-reconcile-ps`). Read before changing
`src/ram.js`, the reconcile loop in `src/roostrd.js`, worker ownership in `src/tasks.js`
or the scoping warning in `src/wait.js`.

The control plane must never report a live worker as dead. These pieces exist to keep
that true when the host is loaded and `ps` misbehaves.

## A failed `ps` sample is not an empty process table

`ram.processTable()` resolves a Map flagged `complete: true` on success and
`complete: false` on an error or the 4 second timeout. A clean-but-empty census is still
an empty Map with `complete: true` (`src/ram.js:47`). `tableUsable(table)` means complete
and non-empty; `tableFailed(table)` means `complete === false` (`src/ram.js:67`).
`treeRss(table, pid)` returns `null` for a null or malformed table instead of throwing,
so unowned callers such as `src/board/collect.js` and `src/runner.js` cannot crash on a
failed sample (`src/ram.js:21`).

## Reconcile probes the pid before failing a row

Updated 2026-12-05 (task `pkg-roostr-claude`). `reconcileDeadWorkers` treats a pid listed
in the table as alive and probes every unlisted pid with `processAlive`, whether the
table failed, was empty or was populated (`reconcileDeadWorkers` in `src/roostrd.js`).
A headless row with no exit file also stays `working` while the process group led by its
supervisor has members (`ram.groupAlive`), so an agent that outlives a killed supervisor
is not failed. A working row with no exit file is not failed on the first miss: the miss
is recorded as `missingSince` and only a second consecutive miss marks it `failed`. A
later live observation clears the miss, and the terminal patch clears it too. Hibernated
rows skip the group check and transition on a dead pid, because their heavy process is
meant to have exited. `refreshHeadless` in `src/runner.js` applies the same pid and group
probes before closing a run.

`runCycle` threads `processAlive` and the daemon's `missingTracker` Map into sampling and
reconcile, and skips the governor reaper when the table is not usable, so a bad sample
cannot signal a process blind (`src/roostrd.js:693`).

Open follow-up: `missingSince` lives on the row and in the daemon's `missingTracker` for
the daemon's lifetime, but `registry.updateStatus` only copies its whitelisted
`PATCH_FIELDS`, and `src/registry.js` was not in this task's owns. Adding the field there
would let the miss survive a daemon restart; a restart between the two misses merely
grants one more cycle and never a false failure.

## An exit is not done, and task files have one writer

As of 2026-12-08 (task `gf-writer`). `syncTaskOutcomes` in `src/roostrd.js` moves a
`working` task to `review` on a clean exit and to `blocked` on a failure. Only
`tasks accept` writes `done`, so dependants wait for review. A `pending` (rejected) task
ignores the old successful exit.

Change a task file only through `state.updateTaskFile(file, mutate)` (`src/state.js`): it
locks, re-reads, applies a synchronous `mutate` and writes. Do async work before it, never
write back a copy read earlier. Known exception: attaching a skill in
`src/skill-library.js` still writes without the lock.

## Dispatch always stamps an owner

`dispatch` resolves the owner in order: `--owner`, the live orchestrator role registered
for the dispatch cwd, the crew's orchestrator, then the T3 thread
(`t3:<T3CODE_THREAD_ID>`) (`src/tasks.js:967`). A thread owner is recorded on the spawned
worker but is never registered as an orchestrator row of its own. Before `1a4d237`, a
worker dispatched from a T3 thread carried `owner=null`, so `roostr wait --owner` could
not scope it.

## `wait --any` says when it watches everyone

`roostr wait --any` with no ids and no owner writes
`roostr wait: warning: no ids or --owner given; watching every worker in the registry`
to stderr before waiting (`src/wait.js:187`). A scoped `--any` does not warn. `main` now
takes injectable streams so the warning is testable.

## One daemon per state dir

`startServer` takes a pid-file single-instance lock before binding. It refuses when the
recorded pid is live or when this process already holds the lock, and `main(['serve'])`
prints the refusal and returns 1. It writes its own pid only after the check and releases
the lock on `stop()` or a bind failure, so a stale pid file does not block a fresh daemon
(`src/roostrd.js:881`). Before `1a4d237`, two `roostr daemon serve` processes could both
bind after unlinking the socket.

## A full host holds new workers

Until 2026-12-06 the swap and pane limits in `src/governor.js` (`checkPaneSpawn`) were only
called by the web spawn drawer (`dashboard/src/registry-bridge.js`); `roostr run`,
`tasks dispatch`, the board and the daemon started workers with no check, and nothing
looked at free RAM or load. `ram.hostCapacity()` now samples `/proc/meminfo` and the load
average, and `governor.checkCapacity()` refuses a local spawn below `minAvailableMb`
(1024), at `swapThresholdPct` (80) or at `maxLoadPerCpu` (4) per CPU. The gate sits in
`runner.spawnHeadless`, and `tasks dispatch` checks first so it can hold the wave instead
of failing it. A mac placement and an approval resume skip it. Unreadable numbers never
refuse. Limits are the `governor` block of `config.json`.

## A worker gets an allow-listed environment

As of 2026-12-08 (task `ru-env-scrub`). Read before adding a tool or a variable a worker
needs. Before this, `runner.spawnHeadless` handed every worker the parent's whole
environment, API keys included. Now `capabilities.allowedEnv` keeps only the base list,
the tool's `TOOL_ENV` entry and `workerEnv.pass`, then `runner.workerEnv` sets
`ROOSTR_WORKER` and `ROOSTR_RUN_ID` (`src/tools/capabilities.js`, `src/runner.js`).

Base list, for every tool (`BASE_ENV`):

- `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `TMP`, `TEMP`, `TZ`
- `LANG`, `LANGUAGE`, `LC_*`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`, `XDG_*`
- `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` (both cases)
- `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`
- `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`
- Windows: `SYSTEMROOT`, `WINDIR`, `COMSPEC`, `PATHEXT`, `USERPROFILE`, `APPDATA`,
  `LOCALAPPDATA`
- `T3_BIN_PATH`, `T3CODE_HOME`, `T3CODE_THREAD_ID`, `T3CODE_PROJECT_ROOT`,
  `T3CODE_WORKTREE_PATH`, `HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_WORKSPACE_ID`,
  `HERDR_SOCKET_PATH`
- `ROOSTR_*` and `CREW_BOARD_*`, except names that hold a credential or say where one is
  kept: ending in `_TOKEN`, `_KEY`, `_SECRET`, `_PASSWORD`, `_COOKIE` or `_CREDENTIAL`
  (also plural, also followed by `_FILE`), or in `_SECRETS_DIR`

`SSH_AUTH_SOCK` is not in the base list on purpose: a worker cannot use the operator's SSH
agent, so SSH fetch, push and SSH commit signing need `workerEnv.pass`.

Per tool, on top of the base list (`TOOL_ENV`). "Provider keys" means
`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`,
`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`,
`GROQ_API_KEY`, `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`.

| Tool | Receives | Auth that needs no variable |
|---|---|---|
| `claude` | `ANTHROPIC_*`, `CLAUDE_CODE_*` (never the launching session's `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_CODE_SESSION_*` or `CLAUDE_CODE_CHILD_*`), `CLAUDE_CONFIG_DIR`. With `CLAUDE_CODE_USE_BEDROCK` on: `AWS_*`. With `CLAUDE_CODE_USE_VERTEX` on: `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `CLOUD_ML_REGION`, `VERTEX_*` | stored login under `HOME` |
| `codex` | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_ORGANIZATION`, `OPENAI_PROJECT`, `AZURE_OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_HOME`, `DBUS_SESSION_BUS_ADDRESS` | stored login under `HOME` |
| `agy` | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_GENAI_USE_VERTEXAI`, `DBUS_SESSION_BUS_ADDRESS` | stored login |
| `opencode` | provider keys, `OPENCODE_*` | stored login under `HOME` or `XDG_*` |
| `kilo` | provider keys, `KILO_*`, `KILOCODE_*`, `OPENCODE_*` | stored login under `HOME` or `XDG_*` |
| `dsh` | `EXPLABS_API_KEY`, which the runner reads from its key file | none |
| `t3` | `T3_*`, `T3CODE_*`, `SSH_AUTH_SOCK` (mac over ssh), `ROOSTR_T3_MCP_TOKEN` (mac over MCP) | ssh key files, the MCP token file |
| `custom` | nothing extra | none |

The lists come from the code paths in this repo and each CLI's usual variable names; no
live login was exercised on 2026-12-08. A key under another name (a custom provider in a
tool's own config, a secrets-manager token) is dropped until the user adds it in
`config.json`:

```json
{ "workerEnv": { "pass": ["MY_PROVIDER_API_KEY", "MYCORP_*"] } }
```

`pass` takes exact names or a prefix ending in `*`; a bare `*` is refused. It applies to
every tool, and only the user config is read, never a crew file. A worker that spawns
another worker can only hand down what it received itself. Herdr pane workers do not go
through `spawnHeadless` and are not filtered. Pinned by `test/env-scrub.test.js`.

## Tests

`test/ram.test.js` (new), `test/roostrd.test.js` and `test/wait.test.js` pin the complete
flag, the two-cycle miss, pid probing on a failed sample, owner fallback to the cwd
orchestrator and to `t3:<id>`, the wait warning and the daemon lock refusal and stale-pid
path (`1a4d237`). The capacity gate, `hostCapacity`, config validation, the dispatch hold and
the `--ignore-governor` override are pinned in `test/governor.test.js` and `test/tasks.test.js`.

## Updating this page

If the liveness rule, the owner order or the lock changes, update this page with the date
and the commit. Audit findings 14, 15 and 17 track the original failures
(an internal record).

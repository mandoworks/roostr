# roostr reference

Deep reference for the board. The [README](../README.md) is the quick start.

`roostr` is the primary command. `crew-board` remains supported as a legacy alias.

## Exact usage: `roostr report`

```sh
roostr report --pane <id> [--ctx N] [--tokens N] [--input N] [--output N] [--cost N] [--model S] [--effort E] [--role S] [--about S] [--task T] [--session ID] [--from claude|agy]
```

`crew-board report` remains supported as a legacy alias.

Writes `~/.roostr/state/<pane>.json`, named for the pane id with `:` replaced by `_`, and an existing `_` escaped as `__`, so `w1:p2` is `w1_p2.json`. If `~/.roostr/state` is not present, roostr falls back to `~/.crew-board/state` for compatibility. Set `ROOSTR_STATE_DIR` (or `CREW_BOARD_STATE_DIR`) to move the state directory. The file is `0600` and written atomically. It keeps the latest report for that pane: `pane`, `at`, `ctx`, `tokens`, `input`, `output`, `cost`, `model`, `effort`, `task`, `taskSource`, `role`, `about`, `session` and any usage limits. A flag with an empty value is ignored, so a missing field never erases an earlier one. Reports older than 12 hours are ignored and dead pane reports are pruned.

`--effort` takes `low medium high xhigh max`, or the short forms `L M H XH MAX`, in any case. `--input` and `--output` carry the split that Gemini estimates need.

`--role` is the stable core job, 1 to 32 characters, for example `board core and CLI`. `--about` is one line, 1 to 120 characters, describing what the agent does in this crew. `--task` is the current work. Missing values are `null`, never a guess.

### Names and roles

Every agent has four values:

- `agentName`: the lowercase Herdr agent name, for example `diego`.
- `displayName`: the capitalized pane label, for example `Diego`.
- `role`: the stable core job, for example `board core and CLI`.
- `about`: one line describing what the agent does in this crew.

The pane label is the display name only. The board row shows the display name and the role, for example `Diego · board core and CLI`. The detail box adds the role and about. The task stays separate and changes with the work.

Worker names are randomly generated from the language the Head Honcho is using with the user. The head draws them once with `roostr name --language <code> --count N --exclude <names>` (or `crew-board name` as a legacy alias) and keeps them. A Spanish conversation draws Spanish names. An English conversation draws English names. The setup language row defaults to `en`, and `es`, `pt` and `fr` are supported.

Worker names use `~/.roostr/names.json` (override with `ROOSTR_NAMES` or `CREW_BOARD_NAMES`, with fallback to `~/.crew-board/names.json`) so recent names do not repeat.

### Claude Code statusline snippet

Add this block to your statusline script after it reads the input (`input=$(cat)`). It needs `roostr` on `PATH` (`crew-board` remains supported as a legacy alias), runs only inside a Herdr pane, and prints nothing:

```sh
# ---- roostr: paste this block into your own statusline script ----
if [ -n "${HERDR_PANE_ID:-}" ]; then
  if command -v roostr >/dev/null 2>&1; then
    printf '%s' "$input" | roostr report --pane "$HERDR_PANE_ID" --from claude >/dev/null 2>&1 &
  elif command -v crew-board >/dev/null 2>&1; then
    printf '%s' "$input" | crew-board report --pane "$HERDR_PANE_ID" --from claude >/dev/null 2>&1 &
  fi
fi
# ---- end of roostr block ----
```

A complete minimal script is in [examples/claude-statusline.sh](../examples/claude-statusline.sh). Point Claude Code at it:

```json
"statusLine": { "type": "command", "command": "sh /path/to/roostr/examples/claude-statusline.sh" }
```

### Antigravity (agy) statusline

agy hands its statusline JSON on stdin too: the model with its effort, context tokens, and its quotas. Use `--from agy`, or [examples/agy-statusline.sh](../examples/agy-statusline.sh):

```json
"statusLine": { "type": "command", "command": "sh /path/to/roostr/examples/agy-statusline.sh" }
```

agy gives no session title, so its task line comes from the pane label or `roostr report --task` (`crew-board report --task` remains supported).

### Gemini API estimates

agy reports tokens but no dollar cost, so the board estimates the API equivalent for Gemini panes from the input and output counts, at published paid tier rates. An estimate carries a tilde, for example `~$0.11`. An exact `--cost` always wins, and a pane without both counts shows `?` rather than a partial number.

Default rates are built in for Gemini 3.8 Flash and Gemini 4 Argon. Override them in `~/.roostr/prices.json` (or `$ROOSTR_PRICES`, with fallback to `~/.crew-board/prices.json` / `$CREW_BOARD_PRICES`), keyed by model name:

```json
{ "gemini-3.8-flash": { "input": 0.75, "output": 3.75 } }
```

A key matches after lowercasing and dropping spaces, hyphens and underscores. An override merges field by field.

### opencode and kilo plugin

[integrations/opencode/crew-board.mjs](../integrations/opencode/crew-board.mjs) reports the session title as the task line, plus the model, tokens, cost and session id, at most every 2 seconds and only inside a Herdr pane. It does not report context or effort: context still comes from the footer adapter and effort stays `?`. It needs `roostr` on `PATH` (`crew-board` remains supported), or `ROOSTR_BIN` / `CREW_BOARD_BIN=/path/to/bin/roostr`.

```jsonc
// ~/.config/opencode/opencode.json
"plugin": ["/path/to/roostr/integrations/opencode/crew-board.mjs"]
// ~/.config/kilo/kilo.jsonc
"plugin": ["file:///path/to/roostr/integrations/opencode/crew-board.mjs"]
```

A manual `roostr report --task` (`crew-board report --task` remains supported) is never overwritten by the plugin's session title.

## Screen adapters

Without a report the board reads an agent's own footer:

- **claude**: the Claude Code statusline footer.
- **opencode** and **kilo**: the `136.7K (14%)` footer.
- **agy**: the banner and the last lines only, for the model and effort. Never the whole screen.
- **codex**: no statusline. Limits come from the last `rate_limits` entry near the end of the newest session file, and at most 64 KiB of that file is read.

Unknown values stay `?`.

## Usage limits

The board shows usage limits above its footer for one provider at a time, one line per source, a bar per window, green, then amber from 60%, then red from 85%, with the reset time. Press `p` to cycle providers (claude, agy, codex, explabs) and off. Press `P` to cycle sub-views inside a provider. The board remembers both choices.

- **claude**: the rolling 5 hour and weekly windows, from the Claude statusline.
- **agy**: each quota family agy reports, from the agy statusline.
- **codex**: the ChatGPT plan's 5 hour and weekly windows, read once a minute from the newest session file.
- **explabs**: the tier and rate limits of an Experiential Labs key, off until you opt in.

Limits belong to the account, so every pane of one kind reports the same numbers. The newest report wins, and a window drops off once it resets.

**Burn rate and pace.** When a window would fill before it resets, its bar warns, for example `⚡ 2.4× ⚠ out in ~1h12`. The pace is measured from your own usage against the steady pace that lasts to the reset. History lives in `~/.roostr/state/burn.json` (with fallback to `~/.crew-board/state/burn.json`).

## Spend today with tokscale

If [tokscale](https://github.com/junhoyeo/tokscale) by Junho Yeo is on your `PATH`, the footer shows what every agent on the machine spent today. A live board runs it in the background at low priority, at most every 5 minutes. `--once` and `--json` never start it. Press `d` for the today view: spend and tokens per agent and per model, an hour chart, and a projection to midnight. A daily budget can watch the total. Without tokscale nothing changes.

## The crew file

`roostr` finds `.roostr.toml` (or `.crew-board.toml`) above each pane's cwd. The file is code: it runs commands, so the board ignores it until you allow its content hash.

```toml
[board]
name = "example-app"        # shown in the board header
budget = 20                  # default per pane budget
daily_budget = 40            # today's total, needs tokscale
tags = "tokens"              # tokens | label | metadata | off
tag_scope = "here"           # here | all, label and metadata mutations

[checks]
concurrency = 3              # 1..8
timeout_seconds = 2          # 1..10


[providers.explabs]
enabled = false              # opt in with the env key or cookie

[[check]]                    # crew wide badges
name = "tests"
run = "npm test"

[[pane]]                     # per pane extras, matched by the display name in the pane label
name = "Diego"
model = "sonnet"
report = "agents/docs/report.md"
budget = 2
checks = ["GREEN: npm test"]
```

Check strings are `"LABEL: command"`. Command strings are split into an argv array and run with `execFile`, never through a shell, so quotes work and pipes or `$VARS` stay literal. Each run has a timeout and no check restarts faster than every 5 seconds.

## Colour tags

The board assigns a tag per pane and keeps it for the pane's life. A row shows the display name and the role, for example `Diego · board core and CLI`. The palette is 18 high contrast marks: `🟦 🟩 🟨 🟪 🟧 🟥 🔵 🟢 🟡 🟣 🟠 🔴 🔷 🔶 🔸 🔹 🔺 🔻`. Black, white and brown marks from older versions are stripped but never assigned, so an old label still parses and the next edit migrates the pane.

Modes: `--tags tokens|label|metadata|off`, or `[board] tags`. The default is `label`, so the pane name carries the matching emoji.

Example sidebar rows that show the agent name first and the model plus workspace underneath:

```toml
[ui.sidebar.agents]
rows = [
  ["state_icon", "$tag", "$name"],
  ["$model", { token = "workspace", dim = true }],
  [{ token = "$task", dim = true }],
  ["$ctx", "$cost", "$ram"],
]
```

- **label** (default): prefixes the pane label with the mark and re-adds it after a rename. Sidebar tokens are also published.
- **tokens**: publishes `$tag`, `$name`, `$task`, `$model`, `$ctx`, `$cost`, `$ram` to Herdr's sidebar. An existing emoji in the label is kept; an untagged pane is left alone.
- **metadata**: sets Herdr's display only agent text. An existing emoji in the label is kept. Sidebar tokens are also published.
- **off**: no label or display changes. It clears the sidebar tokens.

`--tags-scope here|all` limits label and metadata changes to the board's home workspace. The default is `here`.

## Command line

```sh
roostr --help
roostr [board options]
roostr report --pane <id> [--ctx N] [--tokens N] [--cost N] [--model S] [--effort E] [--role S] [--about S] [--task T]
roostr recommend "<task>" [--kind <kind>] [--effort <eff>] [--model <mod>] [--json]
roostr spawn --pane <id> --task "<task>" [--role worker] [--kind <kind>] [--tier fast|balanced|reasoning] [--effort low|medium|high] [--model <name>] [--crew <file>]
roostr tasks [--file <path>] [--crew <file>] [--json]
roostr tasks dispatch [--file <path>] [--root <dir>] [--dry-run] [--max <n>] [--keep-going] [--ignore-governor] [--json]
roostr tasks approve [--file <path>] [--by <name>] [--owner <name>] [--crew <file>] [--request] [--json]
roostr tasks verify <task-id> [--file <path>] [--cwd <dir>] [--json]
roostr tasks accept <task-id> [--file <path>] [--rework N] [--cost N] [--note "<text>"] [--json]
roostr tasks reject <task-id> [--file <path>] [--rework N] [--note "<text>"] [--json]
roostr tasks merge <task-id> [--file <path>] [--root <dir>] [--json]
roostr tasks archive [--file <path>] [--json]
roostr outcome --run <runId> --result pass|fail|blocked [--rework N] [--cost N] [--note "<text>"]
roostr summary [--json] [--days 30] [--from <path>] [--no-write]
roostr template <head-honcho|worker|reviewer> [--name <name>] [--plan <path>] [--package <text>]
roostr name --language <code> [--count N] [--exclude <names>]
roostr sessions [--json]
roostr log [--all] [--dir <path>] [--kind opencode|kilo|claude|agy|dsh|all] [--json] | log --resume <id> [--workspace <id|label>]
roostr restore [--workspace <id|label|here|all>] [--yes] [--dry-run]
roostr respawn [--workspace <id|label|here>] [--yes] [--force] [--keep-old] [--layout even|saved|columns|rows]
roostr backups [show|restore <label|id>] [--version N] [--yes]
roostr wiki init [--dir <path>] [--json]
roostr wiki lint [--dir <path>] [--json]
roostr memory status [--json]
```

`crew-board` remains supported as a legacy alias for these commands.

Board options:

- `--workspace <id|label>`, `--here`, `--all`.
- `--crew <file>`.
- `--tags tokens|label|metadata|off`, `--tags-scope here|all`.
- `--budget <dollars>`.
- `--view auto|line|wrap`.
- `--provider <name|off>`, `--subview <name|all>`.
- `--interval <seconds>`, `--once`, `--backups`.
- `--json`, `--json-rows`.
- `--no-update-check`.
- `-v, --version`, `-h, --help`.

## Task list commands

`roostr tasks` reads `docs/orchestration/tasks.json` (or `--file`). The subcommands below
take a plan from approval to merged work.

Validation warns, without failing, when two unfinished tasks with no dependency path
between them have overlapping `owns` (the same path, a directory holding the other, or
globs that can match one file). `roostr tasks` prints the warning.

- **approve**: a person approves the plan, at a terminal or from the dashboard. Inside
  a worker (`ROOSTR_WORKER` set) it always refuses with exit 4, before anything else.
  - *At a terminal* (stdin and stdout both TTYs, no `--request`): it prints the task
    table and asks `Approve this plan? [y/N]`, and writes the `approval` block only on
    `y`. No flag or environment variable skips the question. `--by` names the
    approver; the default is the OS user name. This is a guardrail against an agent
    approving its own plan by accident, not authentication: a process that fakes a
    terminal still passes.
  - *Without a terminal, or with `--request`*: it approves nothing. It files one
    `big-decision` approval with `context.kind: "plan"`, the absolute tasks file path,
    the plan hash and one summary row per task (`id`, `title`, `tool`, `model`,
    `effort`, `owns`, absolute `brief` path, `depends_on`), prints the approval id and
    `roostr approval wait <id>`, and exits 0. A second request for the same file and
    hash returns the pending one. A plan with validation errors or a missing brief is
    refused with exit 2. The request lasts at least 24 hours. A person approves it in
    the dashboard Approvals view; see "Plan approval from the dashboard" in
    [the approvals page](wiki/approvals.md).
  - *The hash*: top-level `version` and `plan`, and per task `id`, `title`, `kind`,
    `type`, `brief`, `report`, `owns`, `depends_on`, `tool`, `model`, `effort`,
    `fallbacks`, `skills`, `verify` and `placement`, with keys sorted, plus the sha256
    of each task's brief file text (brief paths resolve against the repo root, or the
    tasks file's directory outside the standard layout). Runtime fields that dispatch
    and review write (`status`, `runId`, `worktree`, `baseSha`, `reworkCount`,
    `rejectionNote`, `keeperId`, `acceptedAt`, `acceptedSha`) do not affect it, so later waves dispatch
    on the same approval.
    Editing a plan field, editing a brief, or deleting a brief drops the gate until
    the plan is approved again. The block records `covers: "briefs"`; a block written
    before brief hashing has no marker, is checked on the plan fields only, and
    dispatch warns that brief edits are not covered until it is approved again.
- **dispatch**: cuts a worktree and starts a worker for every ready task (pending, with
  its dependencies done; a dependency in `review` is not done), up to `--max`. It refuses with exit 3 while the plan is not
  approved or changed since approval (a plan field, a brief's text, or a brief that is
  gone); `--force` dispatches anyway with a warning.
  - *No check, no start*: when a task in the wave has no `verify` command and the repo has
    no `verify.sh`, dispatch names it, launches nothing from the wave and exits 3.
    `--dry-run` reports the same. `--force` does not skip this.
  - *Re-dispatch*: when `crew/<id>` or its worktree already exists (a rejected task),
    dispatch reuses it and keeps `baseSha`. The worktree must be on that branch and
    clean, otherwise the task fails with the reason. No branch or worktree is deleted.
    If the task carries a `rejectionNote`, dispatch includes it in the worker prompt
    under `Previous attempt rejected:`.
  - The task's `worktree` is stored relative to the main checkout. Older absolute
    values are still read.
  - With `--file`, the no-check rule looks at the repository holding that file, and
    dispatch must run inside that same repository, otherwise it exits 1 and launches
    nothing. It reads `.roostr.toml` and puts `.worktrees` at the top of the checkout,
    also when typed in a subdirectory. A dispatch clears `acceptedAt` and `acceptedSha`.
  - Inside the worktree of one of the plan's own tasks dispatch exits 1: a worktree cut
    there would nest inside it.
- **verify `<task-id>`**: checks that the task's diff stays inside its `owns`, then runs
  the task's `verify` command (default `./verify.sh`) with `HERDR_ENV` unset, and
  appends the result to the ledger. It runs in `--cwd`, else the stored worktree, else
  `.worktrees/<task-id>`. When none exists it exits 1; it never checks the current
  directory or the main checkout instead. With `--file`, stored paths resolve in the
  repository holding that file, and a looked-up worktree from another repository is
  refused. An explicit `--cwd` must be in the same repository and have `crew/<task-id>`
  checked out. The diff starts where the branch leaves the main checkout (the merge base
  of its HEAD and the branch tip) whenever that differs from `baseSha`, so a rebased
  branch is not charged with base commits and a `baseSha` moved onto the branch hides
  nothing. Every committed or tracked change counts against `owns`, symlinks and
  `node_modules` paths included; only untracked links and vendored trees are skipped.
  It exits 4 inside a worker (`ROOSTR_WORKER` set). A task's own `verify` command runs
  only while the plan approval is current. The command gets the allow-listed worker
  environment plus `ROOSTR_WORKER=1`, never the caller's full environment. A dirty
  worktree is blocked before anything runs; a pass records `verifiedSha`, the commit it
  checked.
- **accept `<task-id>`**: marks the task done after review and records a pass outcome
  for its run. It exits 1 unless the latest `verify` of the current run for this task
  id passed with a `verifiedSha` equal to the current tip of `crew/<id>`. `--rework N` and `--cost N` override the recorded values, `--note` adds
  a note. When nothing is left working, pending or in review, it queues the wiki keeper
  if the repository has `docs/wiki/index.md`.
  Only `accept` makes a task `done`: a worker that exits successfully leaves it in
  `review`, and a failed worker leaves it `blocked`. It records
  `acceptedAt` and, when the branch can be read in the tasks file's repository,
  `acceptedSha` (the tip of `crew/<id>`), and clears `rejectionNote`.
- **reject `<task-id>`**: sends the task back to pending for another wave, adds one to its
  `reworkCount`, records a fail outcome for its run, stores `--note` as `rejectionNote`
  (capped at 1000 characters, or clears any prior note when omitted) so the next dispatch
  sends it to the worker, and clears `acceptedAt` and `acceptedSha`.
- **merge `<task-id>`**: lands an accepted task. Run it from a checkout of the base
  branch. The task needs status `done` and `acceptedAt`; `done` alone is not enough,
  because older task files hold `done` rows nobody accepted. The tip of `crew/<id>` must still be
  `acceptedSha`, otherwise merge names both and you review and accept again. The tasks
  file, the base checkout and the task worktree must share one git repository.
  - Before the base branch moves it checks that the worktree is clean, is not the main
    checkout, is not locked, holds no submodule and has only writable directories, that
    the branch is checked out nowhere else, that no other worktree sits inside it, and that an upstream on `crew/<id>` would
    not stop its deletion.
  - It rebases `crew/<id>` onto the base branch, removes the links made from
    `[worktree].symlink`, fast-forwards the base branch, then removes the worktree and the
    branch. On a rebase conflict it aborts the rebase; if a later check or the
    fast-forward fails it puts the links and the task branch back. Both exit 1.
  - It never forces, never pushes and never deletes an unmerged branch, and refuses with
    exit 4 inside a worker. Git removes ignored files with the worktree. Merge before
    `archive`, which takes the task out of the list.
- **archive**: moves done tasks out of the list into an archive file.

Task statuses are `pending`, `working`, `review`, `done` and `blocked`. Commands and the
daemon change a task file under `<file>.lock`: re-read, apply their own change, write with
2-space indent and the file's existing mode.

## JSON

`--json` prints an envelope:

```json
{
  "schema": 1,
  "version": "0.2.0",
  "generatedAt": "2026-11-03T16:30:00.000Z",
  "scope": "all",
  "workspace": null,
  "summary": { "total": 4, "working": 2, "idle": 1, "blocked": 1, "done": 0, "unknown": 0, "totalCost": 4.2 },
  "panes": []
}
```

Every pane keeps `paneId`, `name`, `agentName`, `displayName`, `role`, `about`, `status`, `statusFor`, `task`, `effort`, `advisory`, `ctx`, `tokens`, `cost`, `model` and `budget`. Each value is `{ "v": value, "src": "exact|screen|crew|unknown" }`. `totalCost` is `null` when no cost is known, never `0`.

`--json-rows` prints only the panes array, byte compatible with the older shape. When both flags appear, the later one wins. `--json` never writes tags, tokens or memory.

## Setup config

`~/.roostr/config.json` as primary (override with `ROOSTR_CONFIG`), with fallback to `~/.crew-board/config.json` / `CREW_BOARD_CONFIG`, mode `0600`:

```json
{
  "version": 1,
  "tools": ["claude", "opencode"],
  "customTools": [],
  "defaultTool": "claude",
  "headName": "auto",
  "headLanguage": "en",
  "models": { "fast": "fast-model", "balanced": "balanced-model", "reasoning": "reasoning-model" },
  "disabledModels": [],
  "taskKinds": {
    "docs": { "tool": "", "model": "", "fallbacks": [], "effort": "" },
    "review": { "tool": "", "model": "", "fallbacks": [], "effort": "" },
    "tests": { "tool": "", "model": "", "fallbacks": [], "effort": "" },
    "tooling": { "tool": "", "model": "", "fallbacks": [], "effort": "" },
    "complex": { "tool": "", "model": "", "fallbacks": [], "effort": "" },
    "feature": { "tool": "", "model": "", "fallbacks": [], "effort": "" }
  },
  "roles": {
    "head-honcho": { "tool": "claude", "model": "reasoning-model", "effort": "high", "args": [] },
    "worker": { "tool": "claude", "model": "balanced-model", "effort": "medium", "args": [] },
    "reviewer": { "tool": "claude", "model": "balanced-model", "effort": "medium", "args": [] }
  },
  "grillSkill": { "mode": "recommended", "command": "" },
  "memory": {
    "enabled": false,
    "url": "",
    "token": "",
    "bank": "",
    "recallTimeoutMs": 2000,
    "retainTimeoutMs": 10000,
    "maxMemories": 5,
    "maxChars": 1200,
    "retainMaxChars": 600,
    "spoolFile": ""
  },
  "notify": {
    "url": "",
    "tokenCommand": [],
    "userCommand": [],
    "linkUrl": ""
  }
}
```

`notify` sends one push when any `big-decision` approval is created (`src/notify.js`). It
is off until `url`, `tokenCommand` and `userCommand` are all set, and there is no default
host. The request is a Pushover-compatible `application/x-www-form-urlencoded` POST with
`token`, `user`, `title`, `message`, `url` and `url_title`. `url` is the endpoint, for
example a Pushover-style `/1/messages.json`. `tokenCommand` and `userCommand` are argv
arrays run with `execFile` (never a shell) at send time; each one's trimmed stdout is the
secret, so a secrets manager CLI can print it and nothing is written to disk. Secrets are
never logged, stored or put in an error message. `linkUrl` is the dashboard address the
notification opens, such as your Approvals view. The message carries only the kind of
approval and, for a plan, its task count: no command, title or path, so it is safe on a
lock screen. A send is one attempt with a 5 second limit; a failure or a slow endpoint
never fails or delays the approval beyond that, and a 200 is never retried. `notify` is
read from this user file only, never from a repo crew file.

The setup screen writes it. `headLanguage` defaults to `en` and accepts `en`, `es`, `pt` and `fr`. `roostr recommend` (or `crew-board recommend`) reads `models` as the tier map unless `ROOSTR_MODELS` or `CREW_BOARD_MODELS` is set. A model in `disabledModels` is never recommended. A task kind may pin `tool`, `model`, `fallbacks` and `effort`; an empty value means auto. The board never silently substitutes a disabled preferred model: it returns the ordered fallbacks and asks for a choice.

The OpenCode TUI on the tested version rejects `--variant`. The role `args` are the escape hatch, and the board never passes `--variant` to OpenCode. The effort is recorded in the report, not claimed as an internal variant.

## Wiki

`roostr wiki init [--dir <path>]` scaffolds `docs/wiki/index.md` and
`docs/wiki/conventions.md`, appends a two-line pointer to `docs/wiki/index.md` in
`AGENTS.md`, and writes `CLAUDE.md` with `@AGENTS.md` when it is absent. Existing files are
kept, so a second run changes nothing. `--json` prints the created and kept files.

`roostr wiki lint [--dir <path>]` is the deterministic gate. It exits non-zero when a
relative markdown link in `docs/wiki/` does not resolve, when a backticked repo path such as
`src/tasks.js:320` no longer exists, or when a page is not linked from `index.md`. A page
with no `YYYY-MM-DD` date warns but still exits 0. `--json` prints the findings.

## Memory (MuseSight)

Dispatch can carry project memory into every worker brief and keep what a task learned. It is
off unless a base URL is configured: set `memory.url` in `~/.roostr/config.json`, or
`ROOSTR_MUSESIGHT_URL` (and optionally `ROOSTR_MUSESIGHT_TOKEN`). `ROOSTR_MEMORY=off`
disables it for one shell. When the URL is set, `memory.enabled` defaults to true; an
explicit `"enabled": false` keeps it off.

### The bank

The bank is `memory.bankPrefix` (default `coding-agent::`, at most 40 characters, no
whitespace, empty allowed) followed by the git repo name. A linked worktree maps to the repo
it belongs to. An explicit `memory.bank` wins unchanged. roostr never creates a bank: before
recalling or retaining it reads `/v1/default/banks/<bank>/stats`, and a `404` means no
recall, no write and no spool entry, plus a ledger note naming the bank to create. The answer
is cached per process for 10 minutes when the bank exists and 1 minute when it does not. Any
other answer counts as unknown and nothing is cached.

### Recall

Recall runs on `/v1/default/banks/<bank>/memories/recall` with a 4 s timeout
(`memory.recallTimeoutMs`; the existence read has the same budget) and the lean request shape
(`budget: "low"`, `max_tokens: 1000`, `prefer_observations: true`, entities off). The query
is the task title plus the first non-empty line of its brief, at most 300 characters. At most
5 memories and 1,200 characters are appended to the worker prompt under a `Relevant memory:`
heading. Any error or timeout yields no block and a `memory_recall` ledger note; dispatch is
never failed by it. Every prompt also gets `Repo wiki: <worktree>/docs/wiki/index.md` when
that file exists.

### Retain

While memory is on, the worker prompt asks for a `## Memory` section in the report when the
task learned something a later task must know. A task that reaches `done` retains only that
section's bullets (at most 3, 600 characters), and nothing when the section is absent. A
blocked owns gate always retains the reason and the head of the report. Retains are sent with
`"async": true` (`memory.retainTimeoutMs`, default 10 s) and tagged `project:<repo>`,
`agent:roostr`, `source:roostr-dispatch`, `task:<id>`, `kind:<kind>`, `outcome:<status>` and
`model:<model>` when known. `"hostTag": true` adds `host:<hostname>`; it is off by default.

A failed write appends a line to `~/.roostr/memory-spool.jsonl` (override with
`memory.spoolFile` or `ROOSTR_MEMORY_SPOOL`). The next retain replays at most 20 entries and
stops at the first sign the server is down. Entries older than 14 days, the oldest beyond 500
lines and entries for a missing bank are dropped.

### Status

```sh
roostr memory status [--json]
```

Prints whether memory is on and why, the server host, the resolved bank and whether it
exists, one timed recall, the spool size and age, and the `memory_recall` and `memory_retain`
ledger notes of the last 7 days. It exits 0 when memory is off or healthy, and 1 when memory
is on but the bank is missing or the server does not answer. It writes nothing.

## Resource governor

`roostr governor` prints the limits and whether this host can take another worker right
now. Every local spawn clears the same gate: `roostr run`, `roostr tasks dispatch`, the
board and the daemon (`src/runner.js` `spawnHeadless`, `src/governor.js` `checkCapacity`).
A full host refuses with the number and the limit, for example
`host is full: 500 MB RAM available (need 1024 MB)`. `tasks dispatch` holds the rest of
the wave instead of failing it and exits 0; the tasks stay `pending`.

```json
{ "governor": { "macMaxLivePanes": 3, "swapThresholdPct": 80, "idleReapMinutes": 30,
                "minAvailableMb": 1024, "maxLoadPerCpu": 4 } }
```

A mac placement is not gated locally (the RAM is on the other machine), and waking a
hibernated worker after an approval is never gated. `--ignore-governor` (on `run` and
`tasks dispatch`) or `ROOSTR_GOVERNOR=off` skips the check. The idle reaper uses
`idleReapMinutes`.

## Backups

On each refresh the board saves a backup of every workspace that has an agent, in `~/.roostr/backups/<workspace id>/` (with fallback to `~/.crew-board/backups`). A backup holds every tab, each tab's split tree, every pane's directory and label, and for agent panes the kind, name, task, effort, exact model and session id. A layout, directory, agent kind or session change makes a new version, and the last 4 are kept.

Press `R` to review them. `↑` `↓` pick a workspace, `←` `→` a version, `r` then `y` rebuilds it as a new workspace named `<label> *restored`. The old workspace is never touched. A restore needs explicit confirmation before it starts any agent.

## Respawn

Press `X` and confirm with `y` to rebuild the board's own workspace in place. A detached child takes a backup, closes the old workspace, rebuilds the saved layout, resumes every session and reopens the board in the new workspace, so the key press itself is safe to let go of. From the CLI, `roostr respawn --workspace <id|label> --yes` does the same without reopening the board.

## Log

Press `L` to see recent conversations from the agent's own session store, newest first, scoped to the current workspace's directories. `a` switches to every directory, `r` reloads, and `enter` opens the selected session in a new pane of the current workspace using its own resume flag. `roostr log` prints the same list and `roostr log --resume <id>` opens one. Unlike a backup, the log needs no layout: the session id is enough.

## Ledger, attempts and summary

The feedback loop has three stores: the per-pane report, the durable attempt ledger and the aggregate summary. All three are local. None stores prompts, transcripts, pane screens or secrets.

### The attempt ledger

`roostr spawn` (or `crew-board spawn`) writes one attempt to `~/.roostr/orchestration.jsonl` (override with `ROOSTR_LEDGER` or `CREW_BOARD_LEDGER`, with fallback to `~/.crew-board/orchestration.jsonl`). The parent directory is `0700`, the file is `0600`, and every line is one JSON object. The file is append only: an attempt is never rewritten. The store is bounded by automatic rotation when exceeding 5 MB or the retention days setting.

```sh
roostr spawn --pane <id> --task "<task>" [--role worker] [--name <name>] [--kind <kind>] [--tier fast|balanced|reasoning] [--effort low|medium|high] [--model <name>] [--crew <file>]
```

`spawn` calls `roostr recommend` on the task and fills a missing `tier`, `effort` and `model` from the recommendation. It prints the `runId`, tier, effort, model, tool, fallbacks and rationale. It writes the record only. It does not start, rename or prompt an agent. The recommendation merges the project `.roostr.toml` (or `.crew-board.toml`) `[tasks.<kind>]` overrides by finding the file from the current directory.

## Task list

The Head Honcho writes `docs/orchestration/tasks.json` next to the plan and briefs:

```json
{
  "version": 1,
  "plan": "docs/orchestration-plan.md",
  "tasks": [
    {
      "id": "board-settings",
      "title": "Add task settings",
      "kind": "feature",
      "brief": "docs/orchestration/tasks/board-settings.md",
      "report": "docs/orchestration/reports/board-settings.md",
      "owns": ["src/board.js"],
      "depends_on": [],
      "status": "pending",
      "tool": "opencode",
      "effort": "medium",
      "model": "primary-model",
      "fallbacks": ["backup-model"]
    }
  ]
}
```

`crew-board tasks` validates ids, kinds, paths, status, dependency names and optional overrides, then prints the recommended effort, tier, model, confidence and fallbacks per task. `--json` returns the same rows for the daemon. A broken file exits 2 and prints every error.

A spawn entry:

```json
{
  "at": "2026-11-03T16:30:00.000Z",
  "event": "spawn",
  "runId": "815bb0ad-dcd2-464c-8e02-3b00956f080f",
  "paneId": "w1:p2",
  "name": "Diego",
  "role": "worker",
  "kind": "feature",
  "task": "add pagination to the orders endpoint",
  "tier": "balanced",
  "effort": "medium",
  "model": "balanced-model",
  "recommendedTier": "balanced",
  "recommendedEffort": "medium",
  "outcome": null,
  "rework": 0,
  "cost": null,
  "durationMs": null,
  "note": null
}
```

- `runId` joins the outcome to this spawn.
- `kind` is the detected task archetype: `docs`, `review`, `tests`, `tooling`, `complex` or `feature`.
- `tier`, `effort` and `model` are what the run will use. A flag wins over the recommendation.
- `recommendedTier` and `recommendedEffort` keep the recommendation even when a flag overrides it.
- `outcome`, `rework`, `cost`, `durationMs` and `note` stay empty until the outcome.

`roostr outcome` (or `crew-board outcome`) closes one attempt:

```sh
roostr outcome --run <runId> --result pass|fail|blocked [--rework N] [--cost N] [--note "<text>"]
```

It finds the newest spawn with that run id and writes an outcome entry. An unknown run id is an error. A second outcome for the same run is refused. `durationMs` is measured from the spawn time. `rework` defaults to `0` and `cost` stays `null` when omitted.

```json
{
  "at": "2026-11-03T17:00:00.000Z",
  "event": "outcome",
  "runId": "815bb0ad-dcd2-464c-8e02-3b00956f080f",
  "outcome": "pass",
  "rework": 0,
  "cost": 0.42,
  "durationMs": 1800000,
  "note": "tests green first try"
}
```

### The team ledger bridge

`roostr summary --from <path>` (or `crew-board summary`) accepts the existing team ledger JSONL as well as the plugin ledger:

```sh
roostr summary --from ./team-ledger.jsonl
```

The global schema is one JSON object per line with these fields:

- `date`, `project`, `task`
- `model`, `effort`, `kind`
- `outcome`, `rework`, `cost_usd`, `notes`

Both schemas normalize into one row before aggregation. The plugin schema keeps `at`, `event`, `runId`, `paneId`, `name`, `role`, `kind`, `task`, `tier`, `effort`, `model`, `recommendedTier`, `recommendedEffort`, `outcome`, `rework`, `cost`, `durationMs` and `note`. A missing path is an error. A malformed line is skipped with a warning. `ROOSTR_LEDGER` or `CREW_BOARD_LEDGER` may point at the team ledger. The plugin never assumes a private path.

### Data quality

The team ledger is written by people, so the bridge normalizes synonyms and never guesses.

- `accepted` counts as `pass`.
- `abandoned` counts as `fail`.
- `partial` is not a first try pass.
- `blocked` is not a first try pass.
- Any nonempty `rework` makes the run not a first try pass. A rework of `0`, `null` or an empty value keeps the pass eligible.
- `rework` may be a number or free text such as `one retry` or `re-ran the tests twice`. Only a numeric rework feeds `avg_rework`. Text forces the run to not first try and is not parsed into a number.
- `cost_usd` feeds `avg_cost_usd` only when it is a number. A missing or unparsable cost stays `null`, never `0`.
- A spawn with no outcome is excluded from pass rates.
- A malformed line is skipped with a warning. A duplicate outcome is ignored after the first.
- Model names are matched exactly as written. Do not merge a variant into its family or carry a verdict from one model to another.

A first try pass means an accepted run with no rework. A run that needed a rework, was partial or was abandoned is a completed attempt, not a first try pass. The pass rate and the rework count answer different questions, so read both.

Do not describe a model as bad from one aggregate or from a similar name. A real team ledger records `deepseek-v4.1-flash-1017` at 95% first try over 22 tasks. That is not a bad code model. Another model with a similar name or another kind with a small sample can look much worse. Read the exact model name, kind, effort and sample count before drawing a conclusion.

### `roostr summary` (legacy alias: `crew-board summary`)

```sh
roostr summary [--json] [--days 30] [--from <path>] [--no-write]
```

`summary` reads the ledger, joins spawn and outcome by `runId`, and aggregates. A spawn without an outcome is excluded from pass rates. A duplicate outcome is ignored after the first and reported as a warning. The default window is 30 days, which bounds the aggregation, not the file. A ledger that does not exist returns zeros and leaves the advisor on its defaults.

`summary` writes `~/.roostr/summary.json` (with fallback to `~/.crew-board/summary.json`) unless `--no-write` is passed. Override the path with `ROOSTR_SUMMARY` or `CREW_BOARD_SUMMARY`. The file is `0600`.

`~/.roostr/summary.json` (primary):

```json
{
  "generated_at": "2026-11-03T17:05:00.000Z",
  "days": 30,
  "runs": 2,
  "by_kind": {
    "feature": {
      "count": 2,
      "first_try_pass_rate": 50,
      "avg_cost_usd": 0.36,
      "avg_duration_ms": 1800000,
      "avg_rework": 0.5,
      "best_model": "balanced-model",
      "by_effort": {
        "low": { "count": 0, "first_try_pass_rate": null },
        "medium": { "count": 2, "first_try_pass_rate": 50 },
        "high": { "count": 0, "first_try_pass_rate": null }
      },
      "by_tier": {
        "fast": { "count": 0, "first_try_pass_rate": null },
        "balanced": { "count": 2, "first_try_pass_rate": 50 },
        "reasoning": { "count": 0, "first_try_pass_rate": null }
      },
      "by_model": {
        "balanced-model": {
          "count": 2,
          "first_try_pass_rate": 50,
          "avg_cost_usd": 0.36,
          "avg_duration_ms": 1800000,
          "avg_rework": 0.5
        }
      }
    }
  },
  "by_kind_model": {
    "feature": {
      "balanced-model": {
        "count": 2,
        "first_try_pass_rate": 50,
        "avg_cost_usd": 0.36,
        "avg_duration_ms": 1800000,
        "avg_rework": 0.5
      }
    }
  },
  "by_kind_effort": {
    "feature": {
      "low": { "count": 0, "first_try_pass_rate": null },
      "medium": { "count": 2, "first_try_pass_rate": 50 },
      "high": { "count": 0, "first_try_pass_rate": null }
    }
  },
  "by_kind_model_effort": {
    "feature": {
      "balanced-model": {
        "low": { "count": 0, "first_try_pass_rate": null },
        "medium": { "count": 2, "first_try_pass_rate": 50 },
        "high": { "count": 0, "first_try_pass_rate": null }
      }
    }
  }
}
```

- `first_try_pass_rate` is a percent. A first try pass is an accepted run with no rework. A spawn without an outcome is not counted.
- `avg_cost_usd`, `avg_duration_ms` and `avg_rework` are `null` when no finished run supplied that value. Only numeric rework feeds `avg_rework`.
- `best_model` considers only the user's own ledger.
- `by_kind` nests effort, tier and model for each archetype kind.
- `by_kind_model`, `by_kind_effort` and `by_kind_model_effort` are the cross tables.

### Analytics and continuous usage

The analytics engine adds continuous per-pane usage time series, status-transition history, and cost attribution over the orchestration ledger.

Privacy line:
samples store numbers and names, never prompts, transcripts or screens.

#### Stores

1. `~/.roostr/usage.jsonl` (override with `ROOSTR_USAGE` or `CREW_BOARD_USAGE`, with fallback to `~/.crew-board/usage.jsonl`):
   Append-only compact samples `{at, pane, model, effort, tokens, input, output, cost, ctx, src}`. Written on every accepted pane report (`src: "report"`), and during live board ticks for panes without exact reports (`src: "screen"`).
2. `~/.roostr/transitions.jsonl` (override with `ROOSTR_TRANSITIONS` or `CREW_BOARD_TRANSITIONS`, with fallback to `~/.crew-board/transitions.jsonl`, where supported):
   Append-only status transitions `{at, pane, status}` recorded on every `pane.agent_status_changed` lifecycle event.
3. `~/.roostr/orchestration.jsonl` (override with `ROOSTR_LEDGER` or `CREW_BOARD_LEDGER`, with fallback to `~/.crew-board/orchestration.jsonl`):
   The spawn and outcome attempt ledger.

#### Store rotation

All three JSONL stores use a shared atomic rotation helper:
- Files exceeding 5 MB (or older than 30 days, configurable via `[analytics] rotation_days` in the crew file or options) are archived to `<file>.1`.
- Rotation uses atomic rename, guaranteeing zero lost writes across rotation boundaries.
- New appends automatically start in a fresh active file.

#### `roostr analytics` (legacy alias: `crew-board analytics`)

```sh
roostr analytics [--days N] [--by pane|model|kind|batch] [--tasks <path>] [--json]
```

Views:
- `--by model` (default): aggregates token usage, cost, sample counts, and confidence ratings per model. Missing costs are derived via model pricing rates when token splits are available, marked as estimates (`~$`). Missing costs that cannot be priced remain `null` end to end.
- `--by pane`: shows sample counts, token volumes, costs, completed runs, and pass rates per pane.
- `--by kind`: aggregates runs, pass/fail outcomes, average rework, and cost grouped by task archetype kind.
- `--by batch`: constructs a batch timeline correlating tasks in `tasks.json` with spawn events, outcome events, lifecycle status transitions, and usage samples.

Epistemics:
- Pattern confidence follows sample volume: 10 or more samples is high, 3 or more is medium, fewer than 3 is low.
- A missing cost stays `null` (never 0).
- `--json` emits clean machine-readable output for programmatic queries.
- The advisor never uses a global effort average. A global low pass rate can look better because low effort is assigned to easier tasks.

### Two attempts, one pass and one rework

```sh
roostr spawn --pane w1:p2 --task "add pagination to the orders endpoint" --effort medium --model balanced-model
# run 815bb0ad-dcd2-464c-8e02-3b00956f080f
roostr outcome --run 815bb0ad-dcd2-464c-8e02-3b00956f080f --result fail --rework 1 --cost 0.30 --note "tests red, second attempt needed"

roostr spawn --pane w1:p3 --task "add pagination to the orders endpoint" --effort medium --model balanced-model
# run eb7e89c5-25c7-465f-9fec-d68210fe3a1a
roostr outcome --run eb7e89c5-25c7-465f-9fec-d68210fe3a1a --result pass --cost 0.42 --note "tests green first try"
```

The resulting row for the `feature` kind in `~/.roostr/summary.json` (or `~/.crew-board/summary.json` fallback):

```json
{ "count": 2, "first_try_pass_rate": 50, "avg_cost_usd": 0.36, "avg_rework": 0.5 }
```

The two attempts produce four ledger lines: two `spawn` entries and two `outcome` entries. Only finished runs count, so the kind has `count: 2`, one pass and one rework.

### The advisor

`roostr recommend` (or `crew-board recommend`) uses `by_kind_effort` for the task's kind, never the global effort average:

- The archetype tier and effort stay the default until the kind has at least 5 finished runs.
- With 5 or more, it chooses the lowest effort in the kind with a first try pass rate of at least 80%. `low` maps to `fast`, `medium` to `balanced`, `high` to `reasoning`.
- If no effort reaches 80%, it chooses the highest pass rate and marks the recommendation as low confidence.
- If the chosen effort is below 60% with at least 5 runs, it bumps one level.
- It never recommends above `reasoning` or below `fast`.
- It returns `samples`, `confidence` (`low` under 3, `medium` under 10, `high` at 10 or more), `source` (`default` or `ledger`) and `effortStats` for the chosen kind.
- `modelStats` reports the configured model and the best recorded model for the kind, with count, pass rate, average cost and average rework.
- `recommendedModel` still comes from the setup config or the explicit env map. The ledger informs tier, effort and the model note, not the user's model choice.
- A model in `disabledModels` is never recommended. The advisor returns `recommendedModel: null` and `modelWarning: "configure an available model"`. It never silently switches to a model from the ledger.
- The board and `roostr recommend` (or `crew-board recommend`) show `recorded: fast-model 12 runs, 83% first try, $0.12 avg` only when the sample count is at least 3.

Workers report their effort and model at the start with `roostr report --pane "$HERDR_PANE_ID" --effort <effort> --model <model>` (`crew-board report` remains supported). The head reads `roostr summary` before writing the next plan. The Head Honcho or the human records outcomes. The worker does not grade itself.

## Troubleshooting

- **No exact numbers**: wire the statusline or plugin. A pane with no report shows `?`.
- **`roostr` (or `crew-board`) not on PATH**: link the plugin bin as the README shows.
- **Crew file ignored**: press `a` to allow a new or changed file. The file is code.
- **Read only state dir**: the board still renders; it cannot write reports, memory or backups.
- **Update check**: off with `--no-update-check` or `ROOSTR_NO_UPDATE_CHECK=1` (`CREW_BOARD_NO_UPDATE_CHECK=1` remains supported).

## Glossary

- **board**: the live pane that lists every agent pane with its status and task.
- **pane**: one Herdr pane, named by a pane id such as `w1:p3`.
- **task line**: the one line description of what an agent pane is doing now.
- **colour tag**: the coloured mark the board assigns to a pane. In the default `label` mode it is the leading emoji in the pane name.
- **exact report**: a value an agent or its statusline reported with `roostr report` (`crew-board report` remains supported).
- **screen read**: a value read from the pane's own footer when no exact report exists.
- **unknown**: a value the board could not establish, shown as `?` and never guessed.
- **crew file**: the optional `.roostr.toml` (or `.crew-board.toml`) with per pane extras and checks.
- **trust**: the content hash you allowed for a crew file. A changed file runs nothing until you allow it again.
- **backup**: a saved workspace layout under `~/.roostr/backups/` (with fallback to `~/.crew-board/backups/`).
- **restore**: building a new workspace from a backup, named `<label> *restored`.
- **agent name**: the lowercase Herdr name, for example `diego`.
- **display name**: the capitalized pane label, for example `Diego`.
- **head language**: the language the Head Honcho uses with the user. Worker names are drawn from it. Default `en`, with `es`, `pt` and `fr` supported.
- **role**: the stable core job, for example `board core and CLI`.
- **about**: one line describing what the agent does in this crew.
- **head-honcho**: the heavy reasoning role. It owns the plan, draws worker names from the head language and does not implement.
- **task kind**: `docs`, `review`, `tests`, `tooling`, `complex` or `feature`. It selects the settings row and the ledger bucket.
- **fallbacks**: the ordered backup models for a task kind or task. The board never uses them silently.
- **task list**: `docs/orchestration/tasks.json`, the machine readable plan. `roostr tasks` (or `crew-board tasks`) validates it and prints a recommendation per task.
- **name history**: `~/.roostr/names.json` (with fallback to `~/.crew-board/names.json`), the recent-name list used to avoid repeats.
- **worker**: one work package in a fresh context. It never changes the plan, its role or its about.
- **flock**: the whole crew of one Head Honcho, workers and optional reviewers.

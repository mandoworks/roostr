# roostr

[![verify](https://github.com/mandoworks/roostr/actions/workflows/verify.yml/badge.svg)](https://github.com/mandoworks/roostr/actions/workflows/verify.yml)
[![release](https://img.shields.io/github/v/release/mandoworks/roostr)](https://github.com/mandoworks/roostr/releases)
[![node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-blue)](herdr-plugin.toml)
[![license: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

**Headless multi-agent coding orchestration with git-worktree isolation and empirical model routing.**

Zero-dependency Node >= 22 control plane that works standalone with `claude`, `opencode`, `kilo`, `agy`, `codex`, `dsh`, and `t3`. [Herdr](https://herdr.dev) is strictly an optional terminal viewer via `roostr attach --herdr`; the daemon, registry, worktree dispatch, approvals, and board all run headless without it.

```
🐓ROOSTR🐓  example crew                                                  14:30  load 1.50 1.25 1.00
[tags: label] [view: auto] [scope: all] [edit task] [R backups] [d today] [? keys]
● tests
◼ 1 BLOCKED: copy 30s
────────────────────────────────────────────────────────────────────────────────────────────────────
   name                     id    model    state          ctx tokens  cost  ram task line
▾ ━━━━━━ example-app ━━━━━━  4 panes
🟦 Diego · board core    w1:p1 opus M   ○ idle 4m      17%    34K $2.03 1.5G write the API guide
🟩 Valeria · api and tests w1:p2 sonnet H ● working 27m  18% 208.4K $2.17 640M fix the login timeout bug
🟨 Ines · test triage    w1:p3 gpt-6    ● working ≥41m 34% 340.9K     ?    ? flaky suite triage
🟪 Tomas                 w1:p4 kilo     ✓ done 1h05      ?      ?     ?    ? ?
5 panes  ● 2 working  ○ 1 idle  ◼ 1 blocked  ✓ 1 done  ? unknown
```

Node 22 or newer, zero npm dependencies, no build step. Linux and macOS.

## 60-Second Standalone Quickstart

```sh
# 1. Initialize .roostr.toml and detect installed agent CLIs
roostr init

# 2. Start the background daemon and register as orchestrator
roostr daemon ensure
roostr registry register --id <name> --role orchestrator --cwd "$PWD"

# 3. Dispatch a standalone worker or task batch in isolated git worktrees
roostr run --kind opencode --task "fix login timeout" --json
# or dispatch ready tasks from docs/orchestration/tasks.json:
roostr tasks dispatch --owner "<name>"

# 4. Wait for workers to finish or block (0-token sleep)
roostr wait --owner "<name>" --any --json

# 5. Refresh empirical pass-rate data and route the next task
roostr summary
roostr route "<next task>" --kind opencode
roostr recommend "<next task>" --kind opencode --json
```

## Installation (Standalone & Optional Herdr)

### 1-Line Install (Automatic)

Installs the Herdr plugin, symlinks `roostr` onto your PATH, and configures the `prefix + r` keybinding automatically:

```sh
curl -fsSL https://raw.githubusercontent.com/mandoworks/roostr/main/scripts/install.sh | bash
```

### Manual Install

If you prefer installing directly with Herdr:

```sh
herdr plugin install mandoworks/roostr
```

Bind a shortcut in `~/.config/herdr/config.toml`:

```toml
[[keys.command]]
key = "prefix+r"
type = "plugin_action"
command = "roostr.toggle-board"
description = "roostr: toggle live board"
```

Reload Herdr config:
```sh
herdr server reload-config
```

### Keeping Devices on the Same Build

The right corner of line 0 shows the build this device runs: `v0.2.0` for a
release, `v0.2.0@3f9a2c1` for a git checkout. Two devices showing the same label
run the same code; an amber `⬆` means a newer release is available.

`scripts/update.sh` moves a device onto the fleet's build:

```sh
scripts/update.sh --ref main                                    # plugin only, from a branch
scripts/update.sh --skills-repo git@github.com:org/skills.git   # plugin + skills
```

A device can keep those flags in `~/.roostr/update.conf` (`ROOSTR_REF`,
`ROOSTR_SKILLS_REPO`, `ROOSTR_SKILLS_DIR`) and then just run `scripts/update.sh`.
Without `--ref`, the plugin comes from the latest release tag.

## Opening the Board

Once installed, open the board in any of three ways:
* **Keybinding**: Press `prefix + r` to toggle the board beside your current work.
* **Terminal**: Type `roostr` in any Herdr shell.
* **Command Palette**: Press `Cmd+K` / `Ctrl+P`, type `roostr: toggle board`, and hit Enter.

## What you see

- **`?`** means unknown. The board never guesses a number.
- **tinted** values were read from the pane's screen, not reported exactly.
- **≥** marks a status start the board did not watch, so the time is a lower bound.
- **colour tag**: assigned by the board, never typed by you. The default `label` mode puts the matching emoji in the pane name, for example `🟦 Diego · board core`.
- **click**: one click selects a row. Double click the same row to jump to its pane. Clicking a pane id copies it.
- **`◼` blocked** rows sort first in their workspace, and the banner shows the blocked and over budget panes.

See the live board preview at [roostr.mando.works](https://roostr.mando.works/). Press `?` in the board for the key list.

## Multi-Agent Orchestration & Empirical Routing (`[O orchestrate]`)

Roostr includes a data-driven orchestration engine and canonical agent skill ([`skills/roostr/SKILL.md`](skills/roostr/SKILL.md)) for planning, routing, and supervising multi-agent crews in a terminal or a T3 thread:

- **4-Tab `[O orchestrate]` TUI Hub (`O` or `T` key)**:
  1. **`1 tasks · advisor`**: Bind your active plan (`docs/orchestration-plan.md` + `docs/orchestration/tasks.json`), inspect per-task tool/effort/model recommendations backed by historical pass rates, override effort (`Space`) or model (`Enter`) in place, and copy ready-to-run `roostr spawn` commands (`c`).
  2. **`2 analytics · summary`**: Track spend, tokens, first-try pass rates, rework rates, and delegation efficiency (`>=80%` worker token share target) by `model`, `pane`, `kind`, or `batch` across `1d`, `7d`, and `30d` windows.
  3. **`3 daemon · plan`**: The plan next to the deterministic supervisor's live state: tracked panes, wake budget, queued escalations and the configured ladder.
  4. **`4 setup`**: Configure enabled coding tools (`claude`, `opencode`, `kilo`, `agy`, `codex`, `gemini`), speed tiers (`fast`, `balanced`, `reasoning`), and per-kind defaults.
- **CLI Subcommands**:
  ```sh
  roostr init                               # create & trust a starter .roostr.toml and detect installed agent CLIs
  roostr route "<task>" --kind <kind>       # route a task using empirical pass-rate data
  roostr recommend "<task>" --kind <kind>   # empirical model, tier, and effort recommendation
  roostr tasks                              # validate docs/orchestration/tasks.json and recommend per task
  roostr tasks archive                      # archive completed tasks from docs/orchestration/tasks.json
  roostr summary                            # refresh first-try pass rates in ~/.roostr/summary.json
  roostr analytics --days 7 --by model      # cost, token, and pass-rate breakdown (--share for leaderboard card)
  roostr arena --share                      # print & copy your 30-day pass-rate + effort leaderboard card
  ```

See the [wiki](docs/wiki/index.md) and [skills/roostr/SKILL.md](skills/roostr/SKILL.md) for the complete worker, approval and T3 workflow.

## Backups and Workspace Recovery

Roostr saves workspace layouts (panes, working directories, active models, split ratios) under `~/.roostr/backups`.

* **From the board**: Press `R` or click `[R backups]` in the menu bar to open the interactive backups view.
* **Inspect and preview**: Use arrow keys to cycle through saved workspaces and versions.
* **Restore safely**: Press `r` to restore the selected snapshot. Roostr builds a fresh workspace (`*restored`) without altering or touching your active panes.
* **Respawn a workspace**: press `X` in the board to rebuild the current workspace and reopen the board in it, resuming every agent's conversation, so new agents pick up plugin or config changes. From the CLI use `roostr respawn --workspace <id|label> --yes`. It refuses while an agent is working or when a session cannot be found; `--force` overrides both.
* **Session log**: press `L` (or run `roostr log`) to see recent opencode, kilo and dsh conversations. `enter` reopens one in the current workspace, so a closed tab is not a lost conversation.
* **CLI usage**:
  ```sh
  roostr backups
  roostr backups show <label|id>
  roostr backups restore <label|id> --yes
  roostr respawn --workspace <id|label> --yes
  ```

## Where each value comes from

| Column | Source, best first |
| --- | --- |
| colour tag | assigned by the board, stable for the pane's life |
| name | the capitalized display name from the pane label, then the Herdr agent name |
| role, about | an exact `--role` and `--about` report; the role is stable and the about is one line |
| id | the Herdr pane id (`w1:p3`); click or press `y` to copy it |
| task line | an exact `--task` report, then the terminal title |
| model | an exact report, then the crew file, then the screen footer |
| eff | an exact report, then the screen footer |
| state, time | Herdr's status; the board times each change itself |
| ctx, tokens, cost | an exact report, then the agent's footer; Gemini costs are API estimates until a report gives the exact number |
| ram | resident memory of the pane's process tree, one `ps` call every 10 seconds |
| badges | the crew file |
| usage limits | the Claude Code, agy and Codex reports; Experiential Labs when opted in |
| today's spend | [tokscale](https://github.com/junhoyeo/tokscale) by Junho Yeo, when installed |

Full detail, including the JSON envelope and every flag, is in [docs/reference.md](docs/reference.md).

## The crew file

`roostr` finds `.roostr.toml` (or legacy `.crew-board.toml`) above each pane's cwd. It is code: it runs checks, so the board ignores it until you allow its content hash.

```toml
[board]
name = "example-app"
budget = 20
tags = "tokens"
tag_scope = "here"

[[check]]
name = "tests"
run = "npm test"

[[pane]]
name = "Diego"         # the display name, matched against the pane label
model = "sonnet"
report = "agents/docs/report.md"
checks = ["GREEN: npm test"]
```

The full schema, including `[worktree].symlink` (to symlink gitignored assets like `.venv`, `node_modules`, and `.env` into dispatched worktrees), `[checks]`, and `[providers.explabs]`, is in [docs/reference.md](docs/reference.md#the-crew-file).

## Headless Claude workers

`roostr run --kind claude` runs with `--permission-mode acceptEdits` and streams events into the run log (`--output-format stream-json --verbose`). By default it may use Read, Edit, Write, Glob, Grep and, in Bash, `tsc`, `vitest`, `npm test`, `git add/commit/diff/status/log`, `grep`, `rg`, `ls`, `cat`, `sed -n` and `mkdir`. `git push`, `docker`, `rm -rf` and `systemctl` are denied.

Replace either list in `~/.roostr/config.json`. A list you set replaces the default one, so repeat the entries you want to keep:

```json
{ "claude": { "allowedTools": ["Read", "Edit", "Bash(make:*)"], "disallowedTools": ["Bash(git push:*)"] } }
```

These rules match command prefixes and are not a sandbox: `npm test` runs whatever the repo's scripts say, and the worker can edit them.

## Security

- The crew file is code. Anyone who can edit it can run commands as you, so a new or changed file runs nothing until you press `a` to allow its content hash.
- Check commands are split into an argv array and run with `execFile`, never through a shell.
- Unknown values show `?`. The board never invents a number.
- No secrets. The board reads no `.env` file and no home directory key file. Third party keys come from the environment only.

## Privacy

The board shows task lines, project names and costs. A screenshot shared in public shows them too.

- **Public leaderboard & telemetry sharing is opt-in.** Sharing is off by default; run `roostr share enable` to opt in. Only metrics are shared, never prompts.
- **Update check.** A live board asks GitHub for release tags at most once a day with `git ls-remote`. No pane data, usage data or reports are sent. `--no-update-check`, `ROOSTR_NO_UPDATE_CHECK=1` or `CREW_BOARD_NO_UPDATE_CHECK=1` turns it off. `--once` and `--json` never start it.
- **Experiential Labs is opt in.** It is off until you set `EXPLABS_ENABLED=1` with `EXPLABS_API_KEY` or `EXPLABS_COOKIE`, or enable `[providers.explabs]` in a trusted crew file. The key and cookie come from the environment only, with no home directory file discovery. No pane data leaves the machine.
- **Codex.** Codex has no statusline, so the board reads only the last `rate_limits` entry near the end of its newest session file, at most 64 KiB of it, and nothing else.

## Troubleshooting

- **A field shows `?`.** Wire the statusline or plugin for that agent, or press `r` to refresh.
- **`roostr` not found.** Link the plugin bin onto your `PATH`, as in the quickstart.
- **The crew file is ignored.** Press `a` to allow a new or changed file.
- **A read only state dir.** The board still renders. It cannot write reports, memory or backups.
- **The board changed a label.** Tag mutations are limited to the home workspace by default. Use `--tags-scope all` only when you mean it.

## Optional dependencies

Core `roostr` has zero npm runtime dependencies and runs on Node.js builtins alone.

- **[tokscale](https://github.com/junhoyeo/tokscale)** (optional CLI on `PATH`): powers exact per-session token/cost attribution (for the board and ledger outcomes) and daily/hourly spend views (`--today`).
- **Clean fallback**: when `tokscale` is not installed, `roostr` continues working normally and leaves unreported token/cost fields as `?` / `null` (unless the worker CLI itself reports them, such as `claude --output-format json` or T3 usage).

## Documentation

Start with [docs/wiki/index.md](docs/wiki/index.md). It maps the architecture, the design
records, the runbooks and the recurring problems. Then:

- [docs/roadmap.md](docs/roadmap.md): what ships now, what is in the unreleased train, and
  what is still open.
- [docs/reference.md](docs/reference.md): the full CLI, config and crew-file reference.
- [docs/history/](docs/history/): point-in-time records kept for context, never current
  instructions.

## Development

```sh
./verify.sh       # syntax check, tests, manifest, dependency and hygiene audit
node --test test/*.test.js
```

Tests use node:test with sample footers for every adapter, TOML reader cases, and a render snapshot (`UPDATE_SNAPSHOTS=1` rewrites it). Every Herdr CLI call lives in `src/viewers/herdr.js`; `src/herdr.js` is a non-throwing compatibility re-export.

## Acknowledgements

* [Herdr](https://herdr.dev): The modern terminal multiplexer and runtime platform roostr is built for.
* [tokscale](https://github.com/junhoyeo/tokscale) by Junho Yeo: Powers optional daily spend tracking (`--today`) with clean fallback when absent.
* [grill-with-ui](https://github.com/jasonku09/grill-with-ui) by jasonku09: Inspiration for future orchestration intake; not supported in v0.2.0.

## Licence

MIT. A community contribution by Mando Works.

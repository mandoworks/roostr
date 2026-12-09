# Roostr Schemas, Configuration & CLI Reference

Reference for `.roostr.toml` (or `.crew-board.toml`), `docs/orchestration/tasks.json`, worker brief/report templates, and CLI commands.

---

## 1. `.roostr.toml` Configuration Schema

Validated by `src/crewfile.js` (plus `[worktree]` read by `src/tasks.js`). A crew file must be owned by the current user and not writable by group or others (`chmod 0644 .roostr.toml`). Only the keys below are read:

```toml
name = "my-project"
orchestrator = "my-orchestrator"

[board]
tags = "label"          # "tokens" | "label" | "metadata" | "off"
tag_scope = "here"      # "here" | "all"
budget = 5.00           # default per-worker cost warning threshold (USD)
daily_budget = 40.00    # daily spend threshold (USD, via tokscale)

[checks]
concurrency = 3         # 1..8
timeout_seconds = 2     # 1..10

[analytics]
rotation_days = 30

[providers.explabs]
enabled = false

[grill]
runner = "recommended"  # "recommended" | "none" | "custom"
# skill = "grill-with-ui"
# command = "my-custom-grill"   # required when runner = "custom" (unless skill is set)

[daemon]
wake_counting = "per-event"     # "per-event" | "per-digest"

[daemon.ladder]
nudge_seconds = 300
recycle_seconds = 900
escalate_seconds = 1800

[worktree]
symlink = [".venv", "node_modules", ".env"]

[tiers.fast]
tool = "kilo"
model = "xiaomi/mimo-v2-pro"
effort = "low"

[tiers.balanced]
tool = "opencode"
model = "xiaomi/mimo-v2-pro"
effort = "medium"

[tiers.reasoning]
tool = "claude"
model = "claude-opus-4-7"
effort = "high"

# Task-kind overrides (kinds: docs, review, tests, tooling, complex, feature)
[tasks.tooling]
tool = "opencode"
model = "xiaomi/mimo-v2-pro"
effort = "medium"
fallbacks = ["deepseek/deepseek-chat"]

[tasks.review]
tool = "kilo"
model = "nvidia/nemotron-3-super-120b-a12b:free"
effort = "low"

[[check]]
name = "TESTS"
run = "./verify.sh"
```

---

## 2. `docs/orchestration/tasks.json` Schema

Validated and enriched by `roostr tasks` (`src/tasks.js`). Named `tasks.json` or `<name>-tasks.json` when used with `roostr tasks approve --request`.

```json
{
  "version": 1,
  "plan": "docs/orchestration/batch-plan.md",
  "tasks": [
    {
      "id": "pkg-a",
      "title": "Add rate-limit parser for OpenCode adapter",
      "kind": "tooling",
      "brief": "docs/orchestration/tasks/pkg-a.md",
      "report": "docs/orchestration/reports/pkg-a.md",
      "status": "pending",
      "tool": "opencode",
      "effort": "medium",
      "model": "",
      "fallbacks": ["deepseek/deepseek-chat"],
      "skills": ["context-budget"],
      "owns": ["src/adapters/opencode.js", "test/adapters.test.js"],
      "depends_on": [],
      "verify": "npm test -- test/adapters.test.js",
      "placement": "ovh"
    },
    {
      "id": "pkg-b",
      "title": "Audit adapter regex edge cases and test coverage",
      "kind": "review",
      "brief": "docs/orchestration/tasks/pkg-b.md",
      "report": "docs/orchestration/reports/pkg-b.md",
      "status": "pending",
      "owns": ["docs/orchestration/reports/pkg-b.md"],
      "depends_on": ["pkg-a"],
      "verify": "test -s docs/orchestration/reports/pkg-b.md"
    }
  ]
}
```

### Valid Task Fields (`src/tasks.js`)
- **Required**: `id` (`^[a-z0-9][a-z0-9-]{0,79}$`), `title`, `kind`, `brief`, `report`.
- **Optional plan fields**: `status` (`pending | working | done | blocked`, default `pending`), `owns` (array of paths/globs, alias `owners`), `depends_on` (array of task ids, alias `dependsOn`), `verify` (shell command run by `tasks verify`, required unless the repo has `./verify.sh`), `tool`, `effort` (`low | medium | high | xhigh | max`), `model`, `fallbacks` (up to 5), `skills` (up to 3 verified skill slugs), `placement` (`ovh | mac`, alias `host`).
- **Written by `roostr` (never hand-edit)**: `approval` (top-level approval hash and metadata), and per-task `runId`, `attempt`, `parentRunId`, `worktree`, `baseSha`, `reworkCount`, `acceptedAt`, `acceptedSha`, `keeperId`.

### Valid Task Kinds (`config.TASK_KINDS`)
| Kind | Default Effort | Default Tier | Typical Scope |
| :--- | :--- | :--- | :--- |
| `docs` | `low` | `fast` | READMEs, runbooks, comments |
| `review` | `medium` | `balanced` | Diff audits, regression checks |
| `tests` | `medium` | `balanced` | Unit and integration test suites |
| `tooling` | `medium` | `balanced` | Scoped bugfixes, CLI/scripts, single-module features |
| `feature` | `medium` | `balanced` | Multi-file features, UI views, refactors |
| `complex` | `high` | `reasoning` | System architecture, concurrency, deep debugging |

---

## 3. Worker Brief & Report Templates

### Brief (`docs/orchestration/tasks/<id>.md`)
```markdown
# Work Package: <id> · <title>

## Scope & Owned Files
- Worktree: `.worktrees/<id>` (branch `crew/<id>`)
- Owned files (touch ONLY these):
  - `path/to/file.js`
- Off-limits: all other files.

## Objective
<1-3 sentences stating the exact change required and why.>

## Acceptance & Verification
1. Run `<exact test command>` and confirm 0 failures.
2. Write your completion report to `docs/orchestration/reports/<id>.md` ending with `<UPPERCASE_ID>_DONE` (or `<UPPERCASE_ID>_BLOCKED` if blocked after 3 attempts).
```

### Completion Report (`docs/orchestration/reports/<id>.md`)
```markdown
# Report: <id>

- **Worker**: `<id>` (`<run-id>`)
- **Commit / Branch**: `crew/<id>` (`<sha>`)
- **Files Changed**: `path/to/file.js`
- **Verification Output**: `<test command>` -> PASS (N tests)
- **Notes / Risks**: None

<UPPERCASE_ID>_DONE
```

---

## 4. `roostr` CLI Reference

### Task Plan, Dispatch, Gate, Merge, and Archive
```bash
# Validate and inspect the task list
roostr tasks [--file <path>] [--crew <file>] [--json]

# Approve a plan (human-only; refused inside workers). Interactive TTY hashes
# plan fields and all briefs; --request files a dashboard big-decision approval.
roostr tasks approve [--file <path>] [--by <name>] [--owner <name>] [--crew <file>] [--request] [--json]

# Preview and launch ready pending tasks into .worktrees/<id>
roostr tasks dispatch --dry-run [--file <path>]
roostr tasks dispatch --owner "<orchestrator>" [--file <path>] [--root <dir>] [--max <n>] [--keep-going] [--ignore-governor] [--json]

# Gate step 1: check owns against baseSha and run task `verify` (or ./verify.sh)
roostr tasks verify <task-id> [--file <path>] [--cwd <dir>] [--json]

# Gate step 2 (orchestrator or human; refused inside workers):
# accept requires a passing `tasks verify` on the current runId; reject resets to pending.
roostr tasks accept <task-id> [--file <path>] [--rework N] [--cost N] [--note "<text>"] [--json]
roostr tasks reject <task-id> [--file <path>] [--rework N] [--note "<text>"] [--json]

# Land an accepted task (orchestrator or human; refused inside workers):
# rebases crew/<id> onto the base branch, fast-forwards, removes worktree and branch.
roostr tasks merge <task-id> [--file <path>] [--root <dir>] [--json]

# Move done tasks to docs/orchestration/archive/<YYYY-MM-DD>.json
roostr tasks archive [--file <path>] [--json]
```

### Approvals and Policy
```bash
# Worker asks for clearance and hibernates until decided
roostr approval request --agent <id> --action <text> [--risk routine|big-decision] [--host ovh|mac] [--command <cmd>] [--argv <json-array>] [--cwd <dir>] [--context <text>] [--owner <name>] [--ttl-ms <n>] [--json]
roostr approval wait <id> [--timeout-sec 60] [--worker <id>] [--poll-ms 1000] [--json]
roostr approval list [--status pending|all] [--json]

# Routine ovh approvals may be decided with a resident-operator token the human issued;
# big-decision and non-ovh approvals require a human passkey session in the dashboard.
roostr approval decide <id> --decision approved|denied --auth token --role resident-operator [--token-label <label>] [--host-scope ovh|mac] [--note <text>] [--json]

# Auto-approval policy rules for routine ovh commands (human-only)
roostr approval policy list [--json]
roostr approval policy add <match> [--prefix] [--allow-denylisted]
roostr approval policy remove <id>
roostr approval policy enable|disable <id>
```

### Probes, Waiting, Board, Advisory Routing, Skills, and Sharing
```bash
# Standalone one-off probes (never for planned tasks)
roostr run --kind <opencode|kilo|claude|agy|codex|dsh|t3|custom> --task "<text>" [--cwd <dir>] [--owner <name>] [--model <m>] [--effort <e>] [--json]
roostr run logs <id> [--lines 40]
roostr outcome --run <id> --result pass|fail|blocked   # standalone non-task runs only; never for dispatched tasks

# Wait and board inspection
roostr wait [<id>...] [--owner <name>] [--any | --all] [--active] [--timeout <sec>] [--interval <ms>] [--json]
roostr board [--here | --all] [--view auto|line|wrap|cards] [--orchestration]
roostr --json [--here | --all]
roostr daemon <serve|ensure|status|stop>
roostr registry register --id <name> --role orchestrator --cwd "$PWD"
roostr report --worker <id> --role worker --about "<scope>" --task "<task>" [--ctx N] [--tokens N] [--cost N]
roostr attach [--herdr|--t3] <worker-id>
roostr sessions [--json]

# Advisory routing and evidence
roostr summary [--json] [--days 30]
roostr recommend "<task>" [--kind <kind>] [--effort <effort>] [--model <model>] [--json]
roostr route "<task>" [--kind <k>] [--owns <p1,p2>] [--explain] [--json]   # advisory only
roostr analytics [--days N | --today] [--by pane|model|kind|batch] [--json]

# Skills library (verify/trust refused inside workers)
roostr skills import <path|https-url> [subdir] [--actor <name>] [--replace] [--json]
roostr skills sync <dir> [--trust] [--replace] [--actor <name>] [--json]
roostr skills queue [--json]
roostr skills verify <name> <hash> [--note <text>] [--actor <name>] [--json]
roostr skills verify --all <name...> [--note <text>] [--actor <name>] [--json]
roostr skills index [--json]
roostr skills recommend --task "<text>" --kind <kind> [--json]
roostr skills dry-run <task-id>
roostr skills list [--json]
roostr skills diff <name> <hash>
roostr skills enable|disable <name>

# Opt-in sharing (off by default; taskLabels off by default)
roostr share status [--json]
roostr share enable | disable
roostr share enable-labels | disable-labels
roostr share private <run-id> | unprivate <run-id>
roostr share sync [--dry-run] [--limit N] [--json] [--if-enabled]
roostr share export [--json]
```

---

## 5. T3

- Local: `roostr run --kind t3 --t3-provider opencode --model <provider/model> --t3-option <id=value>` after enabling a provider in T3 Settings > Providers (check with `roostr t3 capabilities`).
- Resume: `roostr attach <id>` prints the resume command or thread link. Killing the CLI only detaches.
- T3 questions are mirrored as routine approvals and closed if answered in T3.
- `placement: "mac"` needs `t3Remote.sshHost` (or `ROOSTR_T3_REMOTE_HOST`), `t3Remote.cwdMap` and an SSH or MCP link. An offline host keeps the task `pending`; it never falls back to `ovh`.

## 6. Sharing and the leaderboard

- Off by default: `share.mode` is `off` and `share.taskLabels` is `false`. Enable only on request.
- Only sanitized run metrics leave the machine. Tasks travel as a SHA-256 hash; an 80-character title prefix is sent only when task labels are on. Never prompts, paths or transcripts.
- Public buckets rank by the Wilson lower bound. Under 20 runs a bucket is `provisional` and unranked. Blocked runs are shown apart from failed ones but still count in the run total behind the pass rate.
- Routes: `/leaderboard`, `/patterns`, `/skills`, `/user/`, `/m/<tool>/<model>`.

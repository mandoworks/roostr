# Task: pkg-oss-roostr-docs — Standalone OSS README and SKILL.md alignment

You are working in an isolated git worktree of `/home/ubuntu/workspace/roostr`. Work ONLY inside this worktree and ONLY modify your owned files.

## Owned Files
- `README.md`
- `skills/roostr/SKILL.md`
- `docs/orchestration/reports/pkg-oss-roostr-docs.md`

## Requirements

1. **Reposition `README.md` for standalone open-source adoption:**
   - Lead with: **Headless multi-agent coding orchestration with git-worktree isolation and empirical model routing** (zero-dependency Node >= 22, works standalone with `claude`, `opencode`, `kilo`, `agy`, `codex`, `t3`; Herdr is strictly an optional terminal viewer via `roostr attach --herdr`).
   - Remove the opening claim that Herdr 0.9.1+ is required.
   - Add a crisp **60-Second Standalone Quickstart** showing:
     - `roostr init`
     - `roostr daemon ensure`
     - `roostr registry register --id <name> --role orchestrator --cwd "$PWD"`
     - `roostr run` / `roostr tasks dispatch` + `roostr wait`
     - `roostr summary` + `roostr route` / `roostr recommend`
   - Ensure leaderboard/telemetry sharing is clearly documented as **opt-in** (`roostr share enable`), never opt-out.
   - Mention `.roostr.toml` `[worktree].symlink` for gitignored assets (`.venv`, `node_modules`, `.env`) and `roostr tasks archive`.

2. **Update `skills/roostr/SKILL.md`:**
   - Add YAML `tags:` frontmatter (e.g. `tags: [orchestration, workers, routing, worktrees, tasks]`) so `node bin/roostr skills lint` passes with zero warnings on `roostr`.
   - Fix line 32 so it accurately states that public leaderboard sharing is **opt-in** (`roostr share enable` opts in; default is off).
   - Document `roostr route` alongside `roostr summary` and `roostr recommend`, and mention `roostr tasks archive` and `[worktree].symlink`.

3. **Verification:**
   - Run `node bin/roostr skills lint` (verify zero warnings for `roostr`) and `./verify.sh`.
   - Commit your changes cleanly inside this worktree and write a concise report to `docs/orchestration/reports/pkg-oss-roostr-docs.md`.

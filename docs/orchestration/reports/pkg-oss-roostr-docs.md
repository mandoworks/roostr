# Report: pkg-oss-roostr-docs

## Summary
Repositioned `README.md` for standalone open-source adoption and aligned `skills/roostr/SKILL.md` with current CLI behavior, lint rules, and opt-in sharing semantics.

## Changes
- **[README.md](file:///home/ubuntu/workspace/roostr/pkg-oss-roostr-docs/README.md)**:
  - Replaced the Herdr-plugin opening with headless multi-agent coding orchestration, git-worktree isolation, and empirical model routing (zero-dependency Node >= 22, standalone with `claude`, `opencode`, `kilo`, `agy`, `codex`, `t3`; Herdr strictly optional via `roostr attach --herdr`).
  - Removed the opening claim requiring Herdr 0.9.1+.
  - Added a **60-Second Standalone Quickstart** covering `roostr init`, `roostr daemon ensure`, `roostr registry register`, `roostr run` / `roostr tasks dispatch` + `roostr wait`, and `roostr summary` + `roostr route` / `roostr recommend`.
  - Documented `roostr route`, `roostr tasks archive`, and `[worktree].symlink` in `.roostr.toml`.
  - Clarified under Privacy that public leaderboard & telemetry sharing is opt-in (`roostr share enable`, off by default).
- **[skills/roostr/SKILL.md](file:///home/ubuntu/workspace/roostr/pkg-oss-roostr-docs/skills/roostr/SKILL.md)**:
  - Added `tags: [orchestration, workers, routing, worktrees, tasks]` to YAML frontmatter.
  - Updated line 33 to state that public leaderboard sharing is opt-in (`roostr share enable` opts in; default is off).
  - Documented `[worktree].symlink`, `roostr route`, and `roostr tasks archive`.

## Verification
- `node --test test/orchestrator-shift.test.js test/wait.test.js`: 12/12 passed (`skills/roostr/SKILL.md` is 8188 bytes <= 8192 bytes, no em-dashes).
- `./verify.sh`: syntax check, manifest, zero-dependency audit, public repo hygiene (no em-dashes), and smoke check all passed. Two unrelated unit tests (`test/advisor-spawn.test.js`, `test/approval-suggestions.test.js`) failed due to missing `@simplewebauthn/server` in `dashboard/node_modules` in this worktree.

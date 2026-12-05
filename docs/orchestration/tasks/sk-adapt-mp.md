# sk-adapt-mp

## Goal
Bring in the useful mattpocock/skills procedures, routed through roostr instead of Claude-only subagents and GitHub issues.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

This task runs in the skills repo (mandoworks/skills). Dispatch from that checkout with `roostr tasks dispatch --file <roostr>/docs/orchestration/skills-consolidation-tasks.json`; brief and report paths resolve against the roostr checkout.

## Owns
- `writing-for-agents/`
- `code-review/`
- `retro/`
- `wiki-keeper/`
- `domain-modeling/`
- `skill-authoring/`

## Requirements
1. Source: github.com/mattpocock/skills at commit 4536c43 (MIT). Credit upstream in each SKILL.md footer.
2. `code-review`: replace the Herdr version. Standards axis and Spec axis run as two separate `roostr run --kind review` workers with fresh context; the orchestrator reports them side by side, never merged into one score. Spec source = the task brief in the roostr tasks file.
3. `retro`: inputs are a roostr task id, its report, and its ledger rows; outputs are candidate pointer, check or steering changes. Suggest running it on about 1 in 5 tasks, failures first.
4. `wiki-keeper`: the keeper worker's procedure, following roostr's `docs/wiki/conventions.md`.
5. `writing-for-agents`: keep close to upstream; link it from `skill-authoring`.
6. `domain-modeling`: GLOSSARY.md and `docs/adr/` created lazily.
7. Every description at or under 300 chars. Mark `retro` and `domain-modeling` as manual-invocation if the harness supports it.

## Acceptance
All five pass roostr `scripts/skill-checker.js --evaluate` with no budget warnings.

# sk-t3-default

## Goal
No always-loaded skill steers work into Herdr panes after the move to T3.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

This task runs in the skills repo (mandoworks/skills). Dispatch from that checkout with `roostr tasks dispatch --file <roostr>/docs/orchestration/skills-consolidation-tasks.json`; brief and report paths resolve against the roostr checkout.

## Owns
- `model-routing/`
- `ram-cleanup/`
- `agent-crew/`
- `piorelay-send/`
- `grill-with-ui/`
- `herdr/`

## Requirements
1. In each owned skill, replace "spawn/reuse a Herdr pane" steps with `roostr run` / `roostr tasks dispatch` / T3 threads, keeping Herdr only as the optional viewer (`roostr attach --herdr`).
2. Keep the `herdr` skill itself but narrow its description so it triggers only when Herdr is named.
3. Descriptions at or under 300 chars.

## Acceptance
`grep -il herdr */SKILL.md` hits only `herdr/` and lines that say "optional viewer".

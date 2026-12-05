# sk-ssot

## Goal
One repo edits skills; everything else is derived from it.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

This task runs in the skills repo (mandoworks/skills). Dispatch from that checkout with `roostr tasks dispatch --file <roostr>/docs/orchestration/skills-consolidation-tasks.json`; brief and report paths resolve against the roostr checkout.

## Owns
- `REGISTRY.yaml`
- `README.md`
- `skills_manager.py`

## Requirements
1. Run from the skills repo checkout. Inventory skills in the other locations named in the roostr audit (pio-skills, custom-skills, the loose workspace skills folder, the musesight skill dist). For each skill not already here, or newer elsewhere, migrate it in with a note in the report.
2. Port pio-skills' `REGISTRY.yaml` format and its lean-SKILL.md rules (target under 10 KB, depth in `references/`) into this repo's README.
3. Make `roostr/SKILL.md` here the edited original; record in the report that roostr's in-repo copy is synced from here.
4. Do NOT delete the other repos. Add an `ARCHIVED.md` note in each pointing here, listed in the report for the human to push.
5. Confirm `skills_manager.py sync` still links every harness folder.

## Acceptance
Report lists every migrated skill and every archive note; `python3 skills_manager.py list` shows them.

# wu-wiki-keeper

## Goal
Keep each repo's wiki current without asking every worker to edit it.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

## Owns
- `src/wiki.js`
- `src/tasks.js`
- `src/config.js`
- `test/wiki-keeper.test.js`
- `skills/roostr/SKILL.md`

## Requirements
1. After `roostr tasks` merges a batch (find the merge path in `src/tasks.js`; touched paths come from the merge-base logic near `src/tasks.js:444`), queue one keeper task of kind `docs`, effort `low`, whose brief lists the merged task ids, their reports, and the touched paths.
2. Skip the keeper when every touched path is under `test/`, `docs/wiki/`, or is a lockfile.
3. Config: `wiki.keeper.enabled` (default true), `wiki.keeper.maxPerDay` (default 6). Over the cap: record a ledger warning, do not dispatch.
4. Model choice goes through the existing router/recommend path for kind `docs`. No hard-coded model.
5. Keeper brief text must tell the worker: update or add pages per `docs/wiki/conventions.md`, date every claim, cite paths, run `roostr wiki lint`, never touch code.
6. Add one line to `skills/roostr/SKILL.md` saying the keeper runs automatically after merges.

## Acceptance
Tests cover queue-on-merge, the skip rule, and the daily cap; `./verify.sh` passes.

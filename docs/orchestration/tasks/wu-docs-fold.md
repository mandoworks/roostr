# wu-docs-fold

## Goal
One place to start; no stale page that says the opposite of the code.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

## Owns
- `docs/wiki/`
- `docs/roadmap.md`
- `PLAN.md`
- `FABLE.md`
- `OPUS-SAYS.md`
- `README.md`

## Requirements
1. Rewrite `docs/roadmap.md` against the current code and CHANGELOG: move shipped items (web dashboard, empirical routing, reviewer dispatch, T3 backend) out of the roadmap and date the page.
2. For `PLAN.md`, `FABLE.md`, `OPUS-SAYS.md`: decide live or historical by checking git log and the code. Move historical ones under `docs/history/` with a one-line dated header; list them in `docs/wiki/decisions.md`.
3. Write wiki pages for routing, approvals, T3 integration and the managed library (listed as not yet written in `docs/wiki/index.md`), each linking to its design doc rather than copying it.
4. Document which daemon is canonical (`src/daemon.js` vs `src/roostrd.js`) in `docs/wiki/architecture.md` (audit finding 12).
5. Skim `docs/orchestration/reports/` and add a "Lessons" page with recurring problems only, each citing the report it came from.
6. Keep `./verify.sh --public` hygiene words out of every page.

## Acceptance
`roostr wiki lint` and `./verify.sh` pass; index lists every page.

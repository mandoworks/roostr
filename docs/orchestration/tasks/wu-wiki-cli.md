# wu-wiki-cli

## Goal
Give every repo a scaffolded `docs/wiki/` and a deterministic, zero-cost lint gate.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

## Owns
- `src/wiki.js`
- `test/wiki.test.js`
- `bin/roostr`
- `verify.sh`
- `docs/reference.md`

## Requirements
1. `roostr wiki init [--dir <repo>] [--json]`: create `docs/wiki/index.md` and `docs/wiki/conventions.md` (copy roostr's conventions page as the template) if absent; create or append a 2-line pointer to `docs/wiki/index.md` in `AGENTS.md`; create `CLAUDE.md` containing `@AGENTS.md` if no CLAUDE.md exists. Idempotent: a second run changes nothing.
2. `roostr wiki lint [--dir <repo>] [--json]`: exit non-zero on (a) relative markdown links in `docs/wiki/` that do not resolve, (b) backticked repo paths like `src/x.js` or `src/x.js:120` that no longer exist, (c) pages in `docs/wiki/` not linked from `index.md`. Warn only (exit 0) on pages with no `YYYY-MM-DD` date anywhere.
3. Add a `wiki lint` step to `verify.sh` after the unit tests.
4. Node builtins only. Tests in `test/wiki.test.js` against temp dirs for every rule, including idempotent init.
5. Document both commands in `docs/reference.md`.

## Acceptance
`./verify.sh` passes with the new step against roostr's own `docs/wiki/`; `roostr wiki init` on a fresh temp git repo yields a wiki that lints clean.

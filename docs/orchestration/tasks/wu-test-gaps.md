# wu-test-gaps

## Goal
The trust core for skills and workflows should be tested on its own, not only through wrappers.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

## Owns
- `test/managed-library.test.js`
- `test/supervise.test.js`

## Requirements
1. `src/managed-library.js`: import, re-import with identical bytes (no new revision), a hash change resets trust to `unverified`, disable/enable, file modes `0600`, lock contention between two writers.
2. `src/supervise.js`: exit-code mapping for success, failure and signal.
3. Tests only; if a test exposes a bug, report it rather than fixing source.

## Acceptance
New tests pass under `./verify.sh`.

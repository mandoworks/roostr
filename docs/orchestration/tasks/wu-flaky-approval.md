# wu-flaky-approval

## Goal
`./verify.sh` must be deterministic; a flaky gate teaches agents to ignore red.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

## Owns
- `test/approvals.test.js`
- `src/approvals.js`

## Requirements
1. `waitForApprovalFile observes a decision written by another process` fails about 1 in N full-suite runs under load and passes alone. Find the race (likely a fixed timeout or a poll interval racing child-process startup).
2. Fix with an event or readiness handshake, not a longer sleep. If the bug is in `src/approvals.js` rather than the test, fix it there.
3. Prove it: run the full suite 5 times in a row with no failure and paste the counts into the report.

## Acceptance
5 consecutive clean full runs, recorded in the report.

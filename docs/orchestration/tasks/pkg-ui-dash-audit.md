# Package Brief: `pkg-ui-dash-audit`

## Objective

Audit the private control dashboard panels that the HANDOFF names but that do
not have a written finding yet: Skills import and verify, Approvals, Models and
Sessions. Produce an evidence-backed report that the next wave can dispatch
without guessing. This is a read-only package; do not change product code.

## What to inspect

Read `dashboard/public/control/index.html`, `app.js` and `style.css`, and the
bridges under `dashboard/src/`. Use the running dashboard if it helps, but do
not perform a write action that needs a passkey unless you are only reading.

For each panel, record:

- the visible states: empty, loading, ready, error, blocked;
- the primary action and whether its next step is obvious;
- keyboard and focus order, and any control without an accessible name;
- what happens at 375px, 768px and 1440px;
- any place that shows a raw id, JSON blob, epoch time or unlabelled number;
- any place where a destructive action lacks a confirmation or a clear
  consequence;
- any place where orchestrator and worker are visually indistinguishable.

### Skills panel

- Directory scan, multi-select import, single import, verify, disable, diff.
- Does the UI explain the 8 KB default and the new `--max-bytes` import option?
  The CLI now supports it; the panel may not.
- Is the review queue state clear before a step-up?
- Does a failed import show which file and why?

### Approvals panel

- Queue order, age, decision buttons, note field, policy suggestion.
- Is the actor and auth type visible before a decision?
- Does a blocked or expired approval explain itself?

### Models panel

- Pin and disable actions, recommendation evidence, empty state.
- Does it distinguish configured, observed and provisional evidence?
- Are model names and costs readable without the tooltip?

### Sessions panel

- Saved sessions, backups, orchestration tasks, resume and restore.
- Is the resume command copyable and tied to the right session?
- Does a failed restore or resume leave a visible trace?

## Owns

- `docs/orchestration/reports/pkg-ui-dash-audit.md` (new, report only)

Do not edit `dashboard/`, `web/`, `src/` or any test file.

## Report shape

Rank findings by consequence, not by screen order:

- `P1`: a control is misleading, a write can hit the wrong target, or a blocked
  state is invisible.
- `P2`: the next action is unclear, a value is unreadable, or mobile breaks.
- `P3`: polish.

Each finding needs:

- `id` such as `DASH-1`;
- screen and `file:line` evidence;
- what a person sees now;
- the smallest fix;
- a proving check that can be automated or inspected;
- an `owns` suggestion for the next package.

End with a proposed next-wave table of at most three packages, each with a
one-sentence objective and file ownership. Prefer merging tiny fixes into one
package over spawning one package per finding.

## Verification

- `node --test dashboard/test/*.test.js` must still pass; you changed no code.
- `npm test --prefix dashboard` must still pass.
- `env -u HERDR_ENV ./verify.sh --public` may fail for concurrent `src/board`
  work; record the failure and confirm it is outside this package.

## Constraints

- Zero em-dashes.
- No code changes and no new files outside the report.
- Do not publish secrets, session ids or approval contents in the report.
  Redact ids to a short prefix where the value is not needed to prove a point.

## Report

Write `docs/orchestration/reports/pkg-ui-dash-audit.md`. The first paragraph is
the verdict: which panel is healthiest, which is riskiest, and the single
highest-value next package.

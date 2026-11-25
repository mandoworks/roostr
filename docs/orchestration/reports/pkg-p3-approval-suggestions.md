# Package Report: `pkg-p3-approval-suggestions`

## Status
Complete. All required suites and `./verify.sh` pass.

## What shipped
Allowlist suggestions derived from the append-only decision history, surfaced in
the approvals screen so the operator can accept a routine command as a policy
rule instead of typing it.

- `src/approval-suggestions.js` (new): reads `decisions.jsonl`, filters to
  `event: "decision"`, `riskClass: "routine"`, `host: "ovh"`, and a `cwd` inside a
  git worktree, then groups by normalized command. A group is suggested at three
  approvals, no denial in the last 30 days, and a 3:1 approval:denial ratio.
  Commands covered by an enabled exact or prefix rule are excluded; denylisted
  commands need every decision approved. Returns
  `{ match, approvals, denials, lastDecidedAt, confidence }` with a clamped
  confidence that rises with the approval count. Read-only: never auto-adds.
- Ignore list at `~/.roostr/approval-suggestions-ignored.json` (0600, atomic
  writes), hidden until cleared or accepted. A missing or corrupt log or ignore
  file yields an empty list, never an error.
- `GET /agents/api/approvals/suggestions` behind the passkey session;
  `POST .../suggestions/accept` writes an exact rule through the existing policy
  module (opting in with `allowDenylisted` when needed) and returns it;
  `POST .../suggestions/ignore` hides the match. Both writes require the passkey
  session, CSRF header, and exact Origin, and are audited.
- TUI `[A approvals]`: a `Suggested allows` section at the bottom of the queue.
  The cursor moves through approvals and suggestions, `a` accepts and `x`
  ignores the selected suggestion, and click regions are exposed. Existing
  approval keys and layout are unchanged.
- Web approvals panel: the same section at the bottom with the approval/denial
  count, confidence, and Accept/Ignore buttons.

## Decisions
- Accept still works for a match that has since dropped out of the suggestion
  list (for example after being ignored), because the button body only carries
  the match; an accepted match is cleared from the ignore file.
- `denied` and `denied-timeout` both count as denials. `answered` counts as
  neither approval nor denial.
- Confidence is `min(1, approvals / 10)` rounded to two decimals, shown as a
  percentage. The threshold makes it start at 0.3.
- Suggestions are computed from `src/approve-policy.js` primitives
  (`normalizeCommand`, `matchesRule`, `denylisted`, `isInsideWorktree`,
  `loadPolicy`, `addRule`) so the rule semantics cannot drift between suggestion
  and enforcement.

## Tests
`test/approval-suggestions.test.js` covers: below and at the threshold, a recent
denial blocking, an old denial with a failing and passing ratio, non-routine /
non-ovh / non-worktree filtering, enabled exact and prefix coverage with a
disabled-rule counterexample, denylisted handling and opt-in, accept writing an
exact rule, ignore persistence and clearing, corrupt inputs, TUI section render
plus hit region and accept, and both API routes with an injected passkey session
(unauthenticated 401 and missing CSRF 403 included).

Results:
- `node --test test/approval-suggestions.test.js`: 14/14 pass.
- `node --test test/approvals.test.js test/board.test.js test/approval-suggestions.test.js`: 166/166 pass.
- `(cd dashboard && npm test)`: 35/35 pass.
- `env -u HERDR_ENV ./verify.sh`: ALL CHECKS PASSED.

## Files touched
- `src/approval-suggestions.js` (new)
- `test/approval-suggestions.test.js` (new)
- `src/board/views.js`
- `src/board/index.js`
- `dashboard/src/approvals-bridge.js`
- `dashboard/src/app.js`
- `dashboard/public/control/app.js`

## Follow-ups
- `dashboard/public/control/style.css` was not in `owns`, so the suggestion rows
  reuse existing classes and have no dedicated styling yet.
- The browser has no clear-ignored control; an ignored match is only restored by
  accepting it or editing the ignore file. A small "Show ignored" list would be a
  natural next package.

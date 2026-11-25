# Package Brief: `pkg-p3-approval-suggestions`

## Objective
Turn the decision history into allowlist suggestions. Once a command is routinely approved and never denied, offer it as a policy rule from the approvals screen instead of making the operator write one.

## Owned Files (`owns`)
- `src/approval-suggestions.js` (new)
- `src/board/views.js`
- `dashboard/src/approvals-bridge.js`
- `dashboard/public/control/app.js`
- `test/approval-suggestions.test.js` (new)
- `docs/orchestration/reports/pkg-p3-approval-suggestions.md`

## Suggestion rules
- Source is `decisions.jsonl`. Only `event: "decision"`, `riskClass: "routine"`, `host: "ovh"`, and commands whose `cwd` is a worktree.
- Group by normalized command string. A group becomes a suggestion when it has at least 3 approvals, zero denials in the last 30 days, and total approvals outnumber denials 3:1.
- Exclude commands already covered by an enabled exact or prefix rule, and any command on the policy denylist unless every decision explicitly approved it.
- Return `{ match, approvals, denials, lastDecidedAt, confidence }` where confidence rises with the approval count. Never auto-add.
- An `ignored` list in `~/.roostr/approval-suggestions-ignored.json` hides a match until it is cleared.

## API and UI
- `GET /agents/api/approvals/suggestions` (passkey session) returns the list.
- `POST /agents/api/approvals/suggestions/accept` body `{ match }` adds an exact policy rule and returns it.
- `POST /agents/api/approvals/suggestions/ignore` body `{ match }` hides it.
- TUI `[A approvals]` gains a `Suggested allows` section at the bottom with `a` to accept and `x` to ignore on the selected suggestion; keep the existing approval keys intact.
- Web approvals panel gains the same section with Accept and Ignore buttons and the approval count.

## Tests
Threshold below and at 3, a recent denial blocking the suggestion, ratio failure, already-covered exclusion, ignored list, accept writing an exact rule, ignore persistence, and both API routes with injected auth. Render tests for the TUI section.

## Verification
- `node --test test/approval-suggestions.test.js`
- `node --test test/approvals.test.js test/board.test.js test/approval-suggestions.test.js`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies.
- A missing or corrupt decision log yields an empty list, never an error page.
- Keep every existing approvals key and layout stable.

# Package Brief: `pkg-p3-approval-policy`

## Objective
Let a small, deterministic allowlist auto-approve routine OVH commands inside a worktree so the operator is not the bottleneck for `npm test` and `git status`, while big decisions stay manual. Every auto-approval is logged as a policy decision.

## Owned Files (`owns`)
- `src/approve-policy.js` (new)
- `src/approvals.js`
- `bin/roostr`
- `test/approval-policy.test.js` (new)
- `docs/orchestration/reports/pkg-p3-approval-policy.md`

## Policy file
`~/.roostr/approve-policy.json`, `0600`, `{ version: 1, rules: [...] }`. A rule is `{ id, match, kind: "exact" | "prefix", riskClass: "routine", hostScope: "ovh", cwdScope: "worktree", enabled, createdAt, createdBy, stats: { approved, denied, lastUsedAt } }`. Read and write atomically through `src/state.js`; a corrupt file is an empty policy, never a crash.

## Matching
- Normalize a command array to one whitespace-collapsed string. `exact` compares whole strings; `prefix` matches a leading run of tokens at a token boundary.
- All of these must hold: rule enabled, approval `riskClass === "routine"`, `host === "ovh"`, and the approval `cwd` resolves inside a git worktree (`.git` file or directory).
- Hard denylist of substrings that stay manual even when a rule would match: `git push`, `git reset --hard`, `rm -rf`, and any `systemctl` restart. A rule may opt in with `allowDenylisted: true`.
- Rules never match `big-decision`.

## Behavior in `cmdRequest`
After `createApproval`, evaluate the policy. On a match: decide immediately with `decision: "approved"`, `authType: "token"`, `actor: "policy:<rule>"`, `actorRole: "resident-operator"`, `note: "auto-approved by policy <id>"`, record `auto: true` in the decision log, bump rule stats, and do not mark the worker waiting or hibernated. On no match, behave exactly as today.

## CLI
`roostr approval policy list [--json]`, `add <match> [--prefix] [--allow-denylisted]`, `remove <id>`, `enable/disable <id>`. `add` refuses a match that would hit the denylist without the flag. Print the policy path in `list`.

## Tests
Exact and prefix boundary matching, non-worktree cwd refused, big-decision skipped, disabled rule skipped, denylist refusal and override, corrupt file, auto decision logged with `auto: true`, worker not hibernated, and each CLI subcommand.

## Verification
- `node --test test/approval-policy.test.js test/approvals.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero external npm dependencies.
- A policy failure never blocks a real approval request.

# Report: pkg-p3-approval-policy

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p3-approval-policy.md`.

## What changed

Scope is exactly the owned files plus this report.

- `src/approve-policy.js` (new): policy storage, deterministic matching, the
  hard denylist, worktree detection, stat recording, and the `policy` CLI.
- `src/approvals.js`: `cmdRequest` evaluates the policy after `createApproval`,
  `decideApproval` can record `auto: true`, and `main` routes `policy`.
- `bin/roostr`: the header lists `roostr approval policy`.
- `test/approval-policy.test.js` (new).
- `docs/orchestration/reports/pkg-p3-approval-policy.md` (this file).

A routine command that a rule clears is approved inside `request`. The operator
is only asked for commands outside the allowlist or on the hard denylist.

## Storage (`src/approve-policy.js`)

The file is `~/.roostr/approve-policy.json`, resolved like every other state
file (`ROOSTR_APPROVE_POLICY`, then `ROOSTR_STATE_DIR`, then the state dir) and
overridable with a `dir`/`file` option for tests.

- Reads and writes go through `src/state.js` (`readJson`, `writeJson`,
  `updateJson`), so each write is a temp file plus rename with mode `0600` and a
  `.bak` is kept.
- A missing, unreadable, or corrupt file returns an empty policy. `readJson`
  logs a warning and falls back to the `.bak`, and `loadPolicy` catches anything
  else, so a bad policy never crashes a request.
- Every loaded rule is normalized to the full schema
  (`id`, `match`, `kind`, `riskClass: "routine"`, `hostScope: "ovh"`,
  `cwdScope: "worktree"`, `enabled`, `allowDenylisted`, `createdAt`,
  `createdBy`, `stats`), so a hand-edited file cannot drift.
- Unknown fields on a rule are dropped on save; the stored shape is always
  `{ version: 1, rules: [...] }`.

## Matching

`normalizeCommand` joins an argv array (or a raw string) and collapses
whitespace to one string. `exact` compares the whole string. `prefix` splits
both sides into space-separated tokens and requires the rule tokens to equal a
leading run, so `npm test` matches `npm test --watch` but not `npm testing`.

`evaluate` returns a match only when all of these hold:

- the rule is enabled;
- the approval `riskClass` is `routine` (a `big-decision` always falls through);
- the approval `host` is `ovh`;
- the approval `cwd` resolves inside a git worktree, found by walking parents
  for a `.git` file or directory;
- the command is non-empty and a rule matches it.

The hard denylist is applied to the normalized command after a rule matches:
`git push`, `git reset --hard`, `rm -rf`, and any `systemctl` restart (matched
with a regex so `systemctl --user restart nginx` is caught too). A refused rule
does not shadow a later rule that opts in with `allowDenylisted: true`.

## Auto decision (`cmdRequest`)

After `createApproval`, the policy is evaluated inside a `try/catch`. On a
match it calls `decideApproval` with `decision: "approved"`, `authType:
"token"`, `actor: "policy:<id>"`, `actorRole: "resident-operator"`, and
`note: "auto-approved by policy <id>"`. `decideApproval` writes `auto: true`
onto the approval and the `decisions.jsonl` entry. The rule's `stats.approved`
is incremented and `stats.lastUsedAt` stamped through `state.updateJson`.

The worker is **not** passed to `markWorkerWaitingApproval`, so no
`waiting-approval` row appears and nothing is hibernated. Any policy error is
swallowed, the request stays pending, and the worker is parked exactly as
before. `--json` prints the decided record.

## CLI

`roostr approval policy` is routed from `approvals.main` to the policy module:

- `list [--json]` prints the policy path, then the rules (`--json` includes
  `path`, `version`, and the full rules);
- `add <match> [--prefix] [--allow-denylisted]` prints the new id, defaults to
  `exact`, and exits `2` when the match hits the denylist without the flag;
- `remove <id>`, `enable <id>`, `disable <id>` print the result, and an unknown
  id exits `1`.

## Tests (`test/approval-policy.test.js`)

Eighteen hermetic tests with no live daemon:

- exact whole-string matching and whitespace normalization;
- prefix matching at a token boundary (`npm test --watch` yes, `npm testing`
  no);
- worktree detection for the root, a nested directory and a plain directory;
- an end-to-end auto approval with `auto: true` in the decision log, no registry
  row, a bumped stat, and a `0600` policy file;
- a no-match request that stays pending and parks the worker as before;
- refusals for a non-worktree cwd, a `mac` host, and a `big-decision`;
- a disabled rule skipped and then used after enabling;
- every denylist entry refused by a rule without the flag, and the same command
  approved once a later rule opts in;
- corrupt and unreadable policy files still letting the request through;
- each CLI subcommand, the missing-argument exits, and the path printed by
  `list`.

## Verification

- `node --test test/approval-policy.test.js test/approvals.test.js`: 34 passed,
  0 failed (18 new, 16 existing).
- `env -u HERDR_ENV ./verify.sh`: exited 0, `ALL CHECKS PASSED` (syntax, full
  suite, manifest, zero-dependency audit, hygiene, shell guard, smoke).
- Manual smoke through `bin/roostr` with an isolated state dir confirmed an
  auto approval, the `auto: true` log entry, the stat bump, and the denylist
  `add` refusal.

The worktree had no `dashboard/node_modules`, so the verify run used a symlink
to the main checkout's ignored install.

## Notes and follow-ups

- `stats.denied` exists in the schema but only `approved` and `lastUsedAt` move
  today; a denial comes from the denylist, which by definition never matched.
- Matching is intentionally literal: no shell parsing, globbing, or environment
  expansion, so an argv array and the same string behave identically.
- Prefix rules are the practical unit for `npm test`-style commands; an `exact`
  rule is safest for anything that takes no arguments.

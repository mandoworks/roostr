# Package Brief: `pkg-p7-policy-argv`

## Objective
The routine policy must decide the command that actually runs, not a client
string. Close the spelling gaps in the denylist.

## Owned Files (`owns`)
- `src/approve-policy.js`
- `src/approvals.js`
- `test/approval-policy.test.js`
- `docs/orchestration/reports/pkg-p7-policy-argv.md`

## Work
1. A request may carry `argv` (array). The policy matches every token, including
   `bash -c`, `sh -c`, `env`, absolute paths, `sudo`, and shell operators, against
   the denylist patterns. Without `argv`, the parsed command string is still
   matched but the decision is never treated as proof of the argv.
2. A command string whose argv cannot be established never auto-approves a
   risky verb; it stays pending. Routine safe commands keep approving.
3. The decision note records whether the match was on argv or text.
4. Tests: `bash -c "rm -rf /"`, `/usr/bin/rm`, `sudo rm`, `git push --force`,
   `curl | sh` stay pending; `ls`, `cat file`, `git status` approve.

## Verification
- `node --test test/approval-policy.test.js test/approval-integrity.test.js`
- `env -u HERDR_ENV ./verify.sh`

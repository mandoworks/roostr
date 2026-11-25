# Report: pkg-p5-approval-role-cli

- Branch: `crew/pkg-p5-approval-role-cli`
- Status: Complete

## Changes Made

1. **`src/approvals.js`**
   - `assertAuthority` keeps the name-only `hermita` fallback strictly for callers that supply no role; any supplied role, including `worker`, wins over the actor name.
   - Added `tokensFile(options)` and `findTokenLabel(label, options)`. The lookup accepts the same array and `{ tokens: [...] }` token-file shapes the registry writes, normalizes an absent role to `worker`, and returns `null` for an unknown label. Both helpers are exported.
   - `cmdDecide` now resolves token authority before deciding. With `--auth token` it looks up `--token-label` and adopts the stored role (and stored host scope, unless `--host-scope` is explicit), and uses the label as the audit actor when `--actor` is absent. An explicit `--role` always wins.
   - Token calls for a routine `ovh` approval with neither `--role` nor `--token-label` fail with a 403 reason. Mac and big-decision approvals still surface their existing passkey rejection instead of the missing-role message. An unknown label fails with `unknown token label: <label>`.
   - `USAGE` documents `--token-label`.
   - The default `--auth passkey` path is untouched.

2. **`bin/roostr`**
   - Help comment notes that token decisions need `--role` or `--token-label`.

3. **`test/approval-role.test.js`** (new)
   - Covers the name-only `hermita` fallback at the `assertAuthority` layer, an explicit `resident-operator` role, an explicit `worker` role beating the `hermita` name, the CLI missing-role rejection, a resident label supplying its stored role, a worker label 403, an unknown label 403, label use on mac and big-decision approvals, and the unchanged passkey path including the passkey `mac` case.

## Verification

- `node --test test/approval-role.test.js test/approvals.test.js`: 26 tests, 0 failed, exit 0.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`, exit 0.
  - `dashboard/node_modules` is absent in a fresh worktree while root `test/*.test.js` imports dashboard auth; linked the main checkout's `dashboard/node_modules` into the worktree to run the suite. The directory is gitignored.
- No em dashes added. No commit or push performed.

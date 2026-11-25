# Package Brief: `pkg-p6-approval-integrity`

## Objective
Close the approval P0s: no silent self-approval from the CLI, one resume per decision, a denial that reaches the worker, hibernated rows that still notice death, and a passkey gate on skill verification.

## Owned Files (`owns`)
- `src/approvals.js`
- `bin/roostr`
- `src/roostrd.js`
- `dashboard/src/skills-bridge.js`
- `dashboard/src/app.js`
- `test/approval-integrity.test.js`
- `docs/orchestration/reports/pkg-p6-approval-integrity.md`

## Work
1. **CLI auth**: `roostr approval decide` requires `--auth passkey|token`. `token` needs `--token-label` (role looked up) or `--role resident-operator`; `passkey` needs `--actor <name>` and records `actorAuth: "cli-passkey"`. The log says which was claimed. No default.
2. **One resume**: before `resumeHibernatedWorker`, signal the stored pid when it is alive, wait up to 2s, then spawn. Record `resumedAt`, and if the new pid equals the old, one warning.
3. **Resume failure**: retry once after 3s, then mark the worker `failed` with `resumeError`; never leave a silent hibernated row.
4. **TTL denial**: on expiry, the worker is resumed with the denial text (or marked failed for a t3 thread with no link) so `denied-timeout` is not invisible.
5. **Hibernated death**: roostrd still inspects a hibernated row's pid; a dead pid with no t3 session becomes `failed` with `died while hibernated`, not skipped forever.
6. **Skill verify**: `/agents/api/skills/verify` requires the passkey session plus a fresh step-up nonce; a token call is 403. Record actor and hashes.
7. Duplicate mirrored T3 approval: reuse and dedupe, do not create twice (coordinate with the T3 package; it may land first).

## Verification
- `node --test test/approval-integrity.test.js test/approvals.test.js test/roostrd.test.js`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`

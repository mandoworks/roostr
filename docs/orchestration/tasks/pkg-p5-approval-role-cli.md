# Package Brief: `pkg-p5-approval-role-cli`

## Objective
Close the legacy label bypass: a token call must carry an explicit role, and the CLI must resolve the stored role instead of assuming one.

## Owned Files (`owns`)
- `src/approvals.js`
- `bin/roostr`
- `test/approval-role.test.js`
- `docs/orchestration/reports/pkg-p5-approval-role-cli.md`

## Behaviour
1. `assertAuthority` no longer treats the actor name `hermita` as resident when `actorRole` is present; it already requires `resident-operator` when a role is supplied.
2. `roostr approval decide --auth token` requires `--role resident-operator` or looks up the token entry by `--token-label` and takes its stored role. Add `--token-label`.
3. A worker token or unknown label is 403 with a readable reason.
4. CLI passkey (`--auth passkey`, default) is unchanged.
5. Tests cover name-only hermita, explicit resident role, worker label, unknown label, and the passkey path.

## Verification
- `node --test test/approval-role.test.js test/approvals.test.js`
- `env -u HERDR_ENV ./verify.sh`

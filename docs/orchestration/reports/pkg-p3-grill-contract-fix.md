# Report: `pkg-p3-grill-contract-fix`

## Objective

Repair the approval-to-Chicken-Grill escalation end to end while keeping Chicken-Grill a
separate service: bearer auth, a valid `GrillRequest` payload, a reachable session URL, a
signed completion callback, and the missing return path into `/decide`.

## Result

All six contract points are implemented and covered. The bridge no longer posts the old
`{action, command, context, meta}` schema, no longer trusts the dead `/coop/<id>` URL, and
approval decisions now carry a cooked spec path into the resume task.

## Changed files

- `dashboard/src/approvals-bridge.js`
  - Reads `GRILLD_TOKEN_FILE` or `~/.chicken-grill/token`, trims it, and sends
    `Authorization: Bearer <token>`. A missing/empty token file fails before any network
    call with `502 grill token is not configured`.
  - Builds a full `GrillRequest` in a pure `buildGrillRequest` helper: prefixed and
    truncated title, `namespace: roostr/approvals`, `branch: main`, `agent_harness: roostr`,
    an action/command/cwd/context `goal_summary`, the single required `DecisionSeedItem`,
    must-level `hard_constraints`, a compact `context_pack` with no prompt/diff content,
    and `request_id: roostr:<approvalId>` for idempotent retries.
  - Generates a fresh 32-byte hex `callback_secret`, stores it on the approval before the
    request, and sends `<origin>/agents/api/approvals/<id>/grill-callback`.
  - Maps upstream failures to readable `502`s including the grilld status and `detail`
    (`204` and `422` both surface), with a network failure also a `502`.
  - Returns `grillUrl` from `GRILLD_PUBLIC_URL` or the grilld host as `/?session=<id>`, and
    keeps `coopBoardUrl` as the same value for the existing control panel.
  - Adds `grillCallback`, which verifies `X-Grill-Signature` (optional `sha256=` prefix) as
    HMAC-SHA256 over the raw bytes with the stored secret, accepts
    `{ session_id, status, spec_path? }` (plus `X-Grill-Session` and grilld's native
    `lifecycle_status`/`event` shapes), stores `grillSessionId` only when absent, stores
    `grillSpecPath` only on a cooked status, records `grillStatus`, and never decides.
- `dashboard/src/app.js`
  - Adds a raw-body reader so the HMAC covers exactly the signed bytes, with a 1 MiB cap
    for whole-spec callbacks.
  - Adds `POST /agents/api/approvals/:id/grill-callback` ahead of the CSRF gate, audited,
    returning `401` for a bad signature and `404` for an unknown approval.
  - Passes `config.origin` to the bridge as the callback origin.
  - Forwards `grillSpecPath` from the decide body into `approvalsBridge.decide`.
  - Returns `grillUrl` alongside the legacy field on the grill route.
- `dashboard/test/approval-grill.test.js` (new): local `GrillRequest`-shaped validator,
  token/secret/URL assertions, missing-token `502`, `401`/`422`/`204`/network surfacing,
  HMAC accept and reject, spec storage, no `grillSessionId` overwrite on a repeat callback,
  no auto-decision, `grillSpecPath` forwarding on decide, and the HTTP callback route.
- `dashboard/test/app.test.js`: updated the mocked grilld response assertions to the new
  contract and supplied an injected token.
- `src/approvals.js`: allow `grillCallbackSecret` and `grillStatus` through
  `updateApproval`, and seed both fields on new approvals.

## Tests run

```
node --test dashboard/test/approval-grill.test.js   # 9 pass
(cd dashboard && npm test)                          # 44 pass
env -u HERDR_ENV ./verify.sh                        # ALL CHECKS PASSED
```

`npm install` was run in `dashboard/` only to obtain the pre-existing
`@simplewebauthn/server` dependency in this worktree; no dependency was added.

## Notes and limits

- The callback is authenticated by HMAC only, so it works from grilld's loopback without a
  session cookie, matching the grilld outbox (`X-Grill-Signature`).
- Grill completion still leaves the approval `pending`; a passkey decision remains required.
- `grillStatus` values are stored verbatim as received (`cooked`, `fully_cooked`, or the
  grilld lifecycle name) so the field is useful for later UI work.
- Upstream grilld errors are uniformly `502` at the dashboard edge, with the real status
  and `detail` in the message for the operator.

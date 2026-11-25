# Package Brief: `pkg-p3-grill-contract-fix`

## Objective
Repair the approval-to-grill escalation end to end. It is currently 100 percent non-functional: no bearer auth, the wrong payload schema, a dead fallback URL and no return path. Chicken-Grill stays a separate service.

## Owned Files (`owns`)
- `dashboard/src/approvals-bridge.js`
- `dashboard/src/app.js`
- `dashboard/test/approval-grill.test.js` (new)
- `docs/orchestration/reports/pkg-p3-grill-contract-fix.md`

## Contract

1. **Auth**: read `GRILLD_TOKEN_FILE` or `~/.chicken-grill/token`, trim it, and send `Authorization: Bearer <token>`. A missing token file is a clean `502` with `grill token is not configured`.
2. **Payload** must validate as `GrillRequest`:
   - `title` (max 140) from the approval action, prefixed `Approval: `
   - `namespace: "roostr/approvals"`, `branch: "main"`, `agent_harness: "roostr"`
   - `goal_summary` naming the action, command, cwd and the approval context summary
   - `decision_list` with one `DecisionSeedItem`: `decision_id: "approve"`, `topic: "Approve or deny"`, `why_it_matters` from the approval, `candidate_options: ["approve", "deny with changes"]`, `recommended_option: "approve"`
   - `hard_constraints`: the command must run exactly as shown, nothing outside the cwd
   - `context_pack`: compact, no prompt or diff content
   - `callback_url`: `<origin>/agents/api/approvals/<id>/grill-callback`, and `callback_secret`: a fresh 32-byte hex stored on the approval before the call
3. **URL**: `GRILLD_URL` or `http://127.0.0.1:7433`. Return a `grillUrl` the operator can open: `GRILLD_PUBLIC_URL` or the same host, `/?session=<id>`.
4. **Callback route** `POST /agents/api/approvals/:id/grill-callback`: verify `X-Grill-Signature` as HMAC-SHA256 hex over the raw body with the stored secret, accept `{ session_id, status, spec_path? }`, store `grillSessionId`, and on `cooked` store `grillSpecPath`. Reject a bad signature with 401 and an unknown approval with 404.
5. **Decide path**: `POST /agents/api/approvals/:id/decide` must forward `grillSpecPath` from the body into `approvalsBridge.decide` (it is currently dropped).
6. **Status on the approval**: `204` and `422` from grilld become readable errors; a network failure is `502`. Never mark the approval decided from the callback.

## Tests
Mapping produces a payload that passes a local `GrillRequest`-shaped validator, missing token is 502, 401 and 422 surfaced, callback HMAC accept and reject, spec path stored and then forwarded on decide, and no `grillSessionId` overwrite on a repeat callback.

## Verification
- `node --test dashboard/test/approval-grill.test.js`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero new npm dependencies, `execFile` or injected `fetch` only.
- No secret in a URL or a log line.

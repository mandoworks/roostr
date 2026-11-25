# Package Brief: `pkg-p4-web-foundation`

## Objective
Stand up the public read-only leaderboard: the PostgreSQL schema, a dependency-light Node server, signed contribution ingest, and the leaderboard page and JSON. No accounts yet.

## Owned Files (`owns`)
- `web/schema.sql`
- `web/server.js`
- `web/lib/caps.js`
- `web/lib/ingest.js`
- `web/lib/leaderboard.js`
- `web/lib/render.js`
- `web/public/style.css`
- `web/package.json`
- `web/test/ingest.test.js`
- `web/test/leaderboard.test.js`
- `docs/orchestration/reports/pkg-p4-web-foundation.md`

## Contract
`docs/orchestration/public-routing-contract.md` is fixed. Follow it exactly.

## Schema
Tables `keys` (id uuid pk, secret_hash bytea, handle text unique, display_name, verified bool, created_at, last_at), `contributions` (id uuid, key_id fk, at, host, tool, model, effort, kind, outcome, rework int, duration_ms int, cost_usd numeric, task_hash, tokens jsonb, source, private bool, anomaly bool, created_at, pk (key_id, id)), `daily_counts` or a count query for the cap, `delete_requests`. Indexes on `(tool, model, effort)` and `at`. A generated handle from the key id (readable, base32-ish, never the raw id).

## Server (`web/server.js`, Node http, only the `pg` dependency)
- Bind `127.0.0.1:8970`; `ROOSTR_WEB_DB_URL` from env or `ROOSTR_WEB_DB_URL_FILE`.
- `GET /` redirect to `/user/`; `/user/` is the leaderboard in v1 with a beta banner.
- `GET /api/leaderboard` per contract, `GET /api/healthz`.
- `POST /api/contribute` with HMAC verification, self-registering key, bounds, dedupe and flags per contract.
- Server-rendered HTML: table with Run count, Pass rate, Cost/pass, Verified share, Last run, confidence; effort filter, tool filter, min runs; provisional block after; empty state; mobile readable. No client framework.
- Content-Security-Policy, no inline script, no external assets.

## Tests (hermetic; no live DB)
- Signature accept/reject and timestamp window.
- Envelope validation, unknown fields ignored, bounds and anomaly flags, duplicate short-circuit, daily cap.
- Ranking: provisional last, pass rate desc, cost tiebreak, verified share, minRuns.
- Render snapshot of columns and beta banner.
- Inject a fake query layer so no Postgres is needed.

## Verification
- `node --test web/test/*.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- `web/` may use `pg`; core stays zero-dep. Add a `web/` test run to `verify.sh` guarded by `web/node_modules`.
- No prompt or diff column.
- Every dynamic HTML value escaped.

# Report: pkg-p4-web-foundation

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p4-web-foundation.md`.
Status: Complete.

## Summary

Stood up the public read-only leaderboard as a self-contained `web/` package:
PostgreSQL schema, dependency-light Node server, HMAC-signed contribution
ingest, server-rendered page, JSON twin and health probe. There is no account
flow, no client framework, no inline script and no external asset. `pg` is the
only dependency and it stays inside `web/`, so the core remains zero-dep.

## Contract interpretation

The contract fixes the transport but leaves the exact signing secret implicit.
It says the first upload self-registers the key, stores `sha256(secret)` and
treats the key id as the public half of the secret. A self-registering endpoint
never receives the secret, so it cannot verify an HMAC keyed by it. Resolution:

- v1 signs with the key id as the HMAC key. That is the only material present on
  a first upload, and the id is generated locally, so a forgery needs the id.
- A registered key also verifies if it is signed with the stored
  `sha256(key id)` bytes or their hex, so a client that follows the
  "server stores sha256(secret)" sentence literally still verifies.
- `secret_hash` is stored as `sha256(key id)` and `verified` stays false for the
  later account work.

If the share client lands on a different scheme, the two candidate keys above
are the compatibility surface, and a follow-up can widen it.

## Owned files

- `web/schema.sql` (new): `keys`, `contributions`, `delete_requests`, a
  `public_contributions` view, the handle function and the two contract indexes.
- `web/lib/caps.js` (new): the 500 per key per UTC day cap, counted from
  midnight of the accept day.
- `web/lib/ingest.js` (new): signature parsing and verification, the timestamp
  window, envelope validation, anomaly flags, dedupe and cap handling.
- `web/lib/leaderboard.js` (new): raw aggregate to row, ratios, confidence,
  provisional split and the contract sort order.
- `web/lib/render.js` (new): escaping, table, filters, beta banner, empty state,
  provisional block and the mobile labels.
- `web/public/style.css` (new): responsive table that becomes labelled blocks
  under 46rem, light and dark schemes, no fonts or images.
- `web/server.js` (new): the five routes, CSP, body cap, store and pool wiring.
- `web/package.json` (new), plus `web/package-lock.json` from the install.
- `web/test/ingest.test.js` (new): 20 tests over a fake store.
- `web/test/leaderboard.test.js` (new): 15 tests for ranking, filters, render
  and the HTTP surface.
- `verify.sh`: web test run, guarded by `web/node_modules` like the dashboard run.
- `docs/orchestration/reports/pkg-p4-web-foundation.md` (this file).

## Schema

`keys.id uuid` is the client key id. `handle` is a generated column calling
`roostr_key_handle(id)`, which hashes the id into eight Crockford letters
(lookalikes `i l o u` removed) split `xxxx-xxxx` and made `unique`, so the raw
id is never the public handle. `contributions` carries exactly the contract
columns, the `(key_id, id)` primary key for dedupe, an outcome check, non
negative checks and `private` plus `anomaly` flags. Indexes cover
`(tool, model, effort)`, `at` and `(key_id, created_at)` for the cap. The view
drops private rows, so aggregate SQL cannot forget the filter.

Handle collisions are deterministic, so a collision would need a new id rather
than a retry. Eight base-32 characters leave that at roughly one in 32^8 per
pair.

## Ingest

- Signature header is `v1,<base64>` over `<key-id>.<timestamp>.<raw body>`,
  compared with `timingSafeEqual`. A bad or stale signature is always `401`.
- Timestamp is integer seconds with a 300 second window either way.
- Body is capped at 64 KiB (`413`), key must be a uuid v4 (`400`), content type
  must be `application/json` (`415`).
- Only contract fields are read. Unknown fields, including a prompt or diff, fall
  away after parsing.
- `schema` must be 1, `outcome` is the three-value set, strings are trimmed,
  length-bounded and refused if they contain control characters. `taskHash` must
  be a sha256 hex digest, `costUsd` and `tokens` are optional and bounded.
- Dedupe runs before the cap so a repeat at the cap still answers
  `200 { duplicate: true }` and is not counted.
- `durationMs` under 1000 or over 24h, or `rework` over 20, is stored with
  `anomaly = true`, never rejected.
- Success is `201 { accepted, id, anomaly }`.

The cap is count-then-insert, so concurrent requests can overshoot by the
number in flight. Repeats are checked first, as the contract requires.

## Leaderboard and render

`GET /api/leaderboard` returns `{ filters, rows, provisional }`. Rows are built
from a `count(*) filter` aggregate: `passRate` and `verifiedShare` are fractions,
`costPerPass` is total cost over first-try passes (`null` when there are none),
`confidence` is the same low/under-3, medium/under-10, high label the local
model stats use. Sort is non-provisional first, pass rate desc, cost per pass
asc with `null` last, runs desc, then model. Rows under `minRuns` (default 20)
always land in the provisional block and never take a rank.

`GET /user/` renders the same split: beta banner, effort and tool selects, a min
runs input, the ranked table with Rank, Model, Tool, Effort, Run count, Pass
rate, Cost/pass, Verified share, Last run and Confidence, then the provisional
section, then the empty state when nothing matches. Every dynamic value goes
through `escapeHtml`, including filter values, option lists, dates and the
generated stamp. `GET /` redirects to `/user/`.

## Server

Binds `127.0.0.1:8970`. `ROOSTR_WEB_DB_URL` wins, otherwise
`ROOSTR_WEB_DB_URL_FILE` is read. `pg` is loaded inside `start()` only, so the
modules import without it. Every response carries a CSP of
`default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'`,
plus nosniff, DENY framing and no referrer. `/api/healthz` probes `select 1` and
answers `{ ok, db, queued }` with `503` when the database is down; `queued` is 0
because v1 has no retry queue.

## Verification

- `node --test web/test/*.test.js`: 35 tests, 35 pass, 0 fail.
- Schema applied clean against a throwaway `postgres:16-alpine` container:
  every statement ran, handles came out as `szs9-av5s` and `3fdy-jne3`, the
  view filtered correctly.
- Live end-to-end against that database: first signed `POST /api/contribute`
  returned `201`, the replay `200 { duplicate: true }`, a bad signature `401`,
  `/api/leaderboard` returned the ranked row, `/api/healthz` was `200` with
  `db: "up"`, `/user/` contained the model and the banner, `/` answered `302`
  to `/user/`, `/style.css` served.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`, including the new web
  test step and the existing zero-dep, hygiene and no-em-dash gates.

`dashboard/node_modules` was absent in the worktree, so it was installed to let
step 2 reach the dashboard suite; both nested `node_modules` stay ignored.

## Notes

- No account, export, private-toggle or delete route yet. `delete_requests` and
  `keys.verified` are in place for them.
- The leaderboard is all time; there is no window parameter in the contract.
- The `public_contributions` view is the one place private rows are filtered, so
  a later query that forgets `private` cannot leak.

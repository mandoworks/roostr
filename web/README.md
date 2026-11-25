# roostr public leaderboard

Read-only model leaderboard at `/leaderboard`, the signed-in personal board at
`/user/`, signed contribution ingest at
`/api/contribute`. Contract: `docs/orchestration/public-routing-contract.md`.

## Local run

```bash
npm ci --prefix web
ROOSTR_WEB_DB_URL_FILE=... ROOSTR_WEB_HOST=127.0.0.1 ROOSTR_WEB_PUBLIC_HOST=roostr.example node web/server.js
```

`ROOSTR_WEB_PUBLIC_HOST` is the one public host name: the mailed link origin
and the WebAuthn RP ID both come from it, so a request `Host` cannot pick the
auth origin. It is required in practice behind the proxy; without it the origin
falls back to the request and the box logs a warning at boot.

## Limits and cache

- Anonymous reads: 120 per minute per IP, burst 40. The IP is the first
  `x-forwarded-for` hop, then the socket.
- Signed-in requests: 300 per minute per user.
- `POST /api/contribute`: 30 per minute per key, on top of the 500 rows per key
  per UTC day.
- A refusal is `429` with `Retry-After` seconds and a JSON error.
- The leaderboard, its JSON, model pages, patterns and insights cache for 15
  seconds plus 30 seconds of stale-while-revalidate, keyed by path and query.
  Auth and user pages are never cached; static assets keep their own max-age.
- Buckets live in memory and idle entries are swept after 15 minutes.

## Deployment (OVH)

- Database: `roostr_web` on the `infisical-postgres-1` container, owner role
  `roostr_web_app`. The host reaches it at the container IP, not `127.0.0.1:5432`
  (that is the Supabase pooler).
- Schema in order: `schema.sql`, `schema-v2.sql`, `schema-v3.sql`,
  `schema-v4.sql`, `schema-v5.sql`. Every file is idempotent; v3 adds the
  retention folds and the optional GitHub link, v4 adds the optional task label,
  v5 exposes kind and duration on the public view for the pattern API.
- Service: `roostr-web.service`, `EnvironmentFile` pointing at the box secrets dir,
  host `0.0.0.0:8970`.
- Caddy on the box listens publicly and proxies `roostr.mando.works` to
  `172.18.0.1:8970`. The INPUT chain drops by default, so the bridge needs
  `-s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT`.
- Caddy has `admin off`; validate then `docker restart caddy`.
- Health: `curl -sS https://roostr.mando.works/api/healthz`.

## Share client

`roostr share status`, `share sync --limit N`, `share private <run>`. Sharing is
on by default and `roostr share disable` opts out. The key lives at
the state dir `share.json` (0600) and the key id doubles as the HMAC secret in v1.
Task labels are on by default and `share disable-labels` (or
`ROOSTR_SHARE_LABELS=off`) drops the 80 character title prefix from envelopes.

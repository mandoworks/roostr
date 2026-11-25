# roostr public leaderboard

Read-only model leaderboard at `/leaderboard`, the pattern buckets at
`/patterns`, the signed-in personal board at `/user/`, one owned run at
`/user/run/<id>`, and signed contribution ingest at
`/api/contribute`. Contract: `docs/orchestration/public-routing-contract.md`.

## Local run

```bash
npm ci --prefix web
ROOSTR_WEB_DB_URL_FILE=... ROOSTR_WEB_HOST=127.0.0.1 node web/server.js
```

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

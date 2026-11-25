# roostr public leaderboard

Read-only model leaderboard at `/leaderboard`, the pattern buckets at
`/patterns`, the signed-in personal board at `/user/`, one owned run at
`/user/run/<id>`, and signed contribution ingest at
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
- At boot `web/migrate.js` records and applies `schema_version`. If the
  database was restored with `--no-owner`, new DDL is owned by the dumping role
  and the app role cannot apply it: run the new `web/schema-*.sql` as that owner
  once, then restart. A hand-migrated database is detected and recorded.
- Schema in order: `schema.sql`, `schema-v2.sql`, `schema-v3.sql`,
  `schema-v4.sql`, `schema-v5.sql`, `schema-v6.sql`, `schema-v7.sql`, `schema-v8.sql`. Every file
  is idempotent; v3 adds the retention folds and the optional GitHub link, v4
  adds the optional task label, v5 exposes kind and duration on the public view
  for the pattern API, v6 adds model routing, v7 adds attached skills and the
  skill evidence views.
- Service: `roostr-web.service` (user unit at
  `~/.config/systemd/user/roostr-web.service`), `EnvironmentFile` at
  `~/.roostr/web.env`, host `0.0.0.0:8970`.
- Secrets: Infisical is the source of truth. They live in the `roostr` project,
  `prod` environment (`ROOSTR_WEB_DB_URL`, `ROOSTR_WEB_SESSION_SECRET`,
  `ROOSTR_WEB_PUBLIC_HOST`, `BREVO_API_KEY`, plus the bind/port, RP id and
  operator mailbox). Read them with `secra`; the hand-written env file is no
  longer edited.
- Render the runtime env (0600, secrets never printed):

  ```bash
  ./scripts/render-web-env.sh                 # -> ~/.roostr/web.env
  ./scripts/render-web-env.sh --force         # overwrite a newer file
  systemctl --user restart roostr-web.service
  ```

  The script refuses to clobber a file that changed after its last render
  unless `--force` is passed. Re-render after rotating a secret in Infisical.
- Caddy on the box listens publicly and proxies `roostr.mando.works` to
  `172.18.0.1:8970`. The INPUT chain drops by default, so the bridge needs
  `-s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT`. The rule is
  persisted through `/etc/iptables/rules.v4`; see `deploy/README.md` and check it
  with `iptables -C INPUT -s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT`.
- Caddy has `admin off`, so there is no live API to reload: validate, then
  `docker restart caddy`.

  ```bash
  docker exec caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  docker restart caddy
  ```
- Health: `curl -sS https://roostr.mando.works/api/healthz`.

## Backup and restore

The database is dumped nightly at 03:20 by `deploy/roostr-web-backup.timer`.
The package installs nothing; copy the units and scripts yourself:

```bash
install -m 755 scripts/backup-web.sh scripts/restore-web.sh /usr/local/bin/
install -m 644 deploy/roostr-web-backup.service deploy/roostr-web-backup.timer /etc/systemd/system/
install -d -m 700 /etc/roostr
install -m 600 /dev/null /etc/roostr/web-backup.env
systemctl daemon-reload
systemctl enable --now roostr-web-backup.timer
```

`/etc/roostr/web-backup.env` is read by both commands, so they always agree:

| Variable | Meaning |
| --- | --- |
| `ROOSTR_WEB_BACKUP_AGE` | age recipient public key. Unset writes a plain dump and says so in the log. |
| `ROOSTR_WEB_BACKUP_REMOTE` | `user@host:dir`. Set means every dump is copied with `scp`; a failed copy fails the run. |
| `ROOSTR_WEB_BACKUP_DIR` | Default `~/.roostr/web-backups`. |
| `ROOSTR_WEB_BACKUP_KEEP_DAYS` | Default 14. |
| `ROOSTR_WEB_BACKUP_ON_FAILURE` | Executable called with `backup-failed` on a failed run; exits still non-zero. |
| `ROOSTR_WEB_DB_CONTAINER` / `ROOSTR_WEB_DB` / `ROOSTR_WEB_DB_USER` | Default `infisical-postgres-1`, `roostr_web`, `infisical`. |
| `ROOSTR_WEB_HEALTH_URL` | Default `http://127.0.0.1:8970/api/healthz`. |

Encryption is client side: `age -r <key>` before the file leaves the temp name,
and the private identity never touches the box. Set `ROOSTR_WEB_BACKUP_AGE`
before the first run if the offsite copy sits on someone else's disk.

## Retention

Public rows older than 730 days are folded into `model_folds` and leave
`contributions`; a folded row is still counted, never destroyed silently.
`ROOSTR_WEB_RETENTION_DAYS` overrides the window. Lowering it deletes the extra
history at the next startup fold and the change is not reversible, so export
first. Private rows always stay live. Expired sessions, magic tokens and email
requests are swept by the same daily job.

Backups land at `~/.roostr/web-backups/roostr_web-<UTC>-<reason>.dump` (`0600`,
directory `0700`, `.dump.age` when encrypted). The default reason is
`scheduled`; an orchestrator creation writes `orchestrator` and is debounced to
one dump per 10 minutes. The newest event dump survives pruning. Each dump is listed with `pg_restore
--list` before it is moved into place, and old dumps are deleted only after the
new one lists. A failed dump or list check leaves the previous dumps untouched.
Fourteen days are kept.

Restore:

```bash
restore-web.sh ~/.roostr/web-backups/roostr_web-20261125T032000Z.dump.age
```

It decrypts if needed, prints the table and index counts, asks for a `y` on a
terminal and requires `--yes` in a script. It then runs `pg_restore --clean
--if-exists --no-owner`, prints the schema version read from the live database
and probes healthz. A nonzero exit means review the `pg_restore` output above.

The schema version is inferred from the live objects (v5 view column down to
the v1 table), because the schema files have no version table.

Client tools `docker`, `pg_restore` and `age` (when encrypting or restoring an
encrypted dump) must be installed on the host running these commands.


## Share client

`roostr share status`, `share sync --limit N`, `share private <run>`. Sharing is
on by default and `roostr share disable` opts out. The key lives at
the state dir `share.json` (0600) and the key id doubles as the HMAC secret in v1.
Task labels are on by default and `share disable-labels` (or
`ROOSTR_SHARE_LABELS=off`) drops the 80 character title prefix from envelopes.

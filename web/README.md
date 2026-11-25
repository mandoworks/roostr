# roostr public leaderboard

Read-only model leaderboard at `/leaderboard`, the signed-in personal board at
`/user/`, signed contribution ingest at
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
| `ROOSTR_WEB_DB_CONTAINER` / `ROOSTR_WEB_DB` / `ROOSTR_WEB_DB_USER` | Default `infisical-postgres-1`, `roostr_web`, `postgres`. |
| `ROOSTR_WEB_HEALTH_URL` | Default `http://127.0.0.1:8970/api/healthz`. |

Encryption is client side: `age -r <key>` before the file leaves the temp name,
and the private identity never touches the box. Set `ROOSTR_WEB_BACKUP_AGE`
before the first run if the offsite copy sits on someone else's disk.

Backups land at `~/.roostr/web-backups/roostr_web-<UTC>.dump` (`0600`, directory
`0700`, `.dump.age` when encrypted). Each dump is listed with `pg_restore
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

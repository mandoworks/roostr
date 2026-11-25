# Package Brief: `pkg-p5-backup-restore`

## Objective
Give the hosted database a real backup and restore path: nightly dump, encrypted and permissioned, bounded retention, one restore command with a confirmation, and an optional offsite hook.

## Owned Files (`owns`)
- `scripts/backup-web.sh`
- `scripts/restore-web.sh`
- `deploy/roostr-web-backup.service`
- `deploy/roostr-web-backup.timer`
- `web/README.md`
- `test/backup-restore.test.js`
- `docs/orchestration/reports/pkg-p5-backup-restore.md`

## Backup
- `pg_dump --format=custom` through `docker exec infisical-postgres-1` for database `roostr_web`.
- File `~/.roostr/web-backups/roostr_web-<UTC>.dump`, mode `0600`, directory `0700`.
- Optional `age` encryption when `ROOSTR_WEB_BACKUP_AGE` is set to a public key; plain otherwise with a comment in the log.
- Keep 14 days, delete older only after the new dump succeeds.
- After the dump run `pg_restore --list` on it and fail if the list is empty.
- Optional `ROOSTR_WEB_BACKUP_REMOTE` (`user@host:dir`) copies with `scp` and fails loudly.

## Restore
`scripts/restore-web.sh <file> [--yes]`:
- Verify the archive lists, print counts, require `--yes` when not interactive.
- `pg_restore --clean --if-exists --no-owner` into `roostr_web`.
- Print the schema version and a `healthz` curl after.

## Units
A daily timer at 03:20 with `Persistent=true` and `OnBootSec=15min`, oneshot service with the same env file. The package installs nothing; `deploy/README.md` says where to copy them.

## Tests
The scripts are shell, so the test shells out against a fake `docker`/`pg_restore` on PATH and asserts: dump path, mode, retention deletion order, list check failure, remote hook, restore confirmation and `--clean` flags.

## Verification
- `node --test test/backup-restore.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- No secret in the dump path.
- A failed list check keeps the previous dumps untouched.

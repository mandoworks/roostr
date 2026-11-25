# Report: pkg-p5-backup-restore

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p5-backup-restore.md`.
Status: Complete.

## Summary

The hosted database now has a nightly backup path and one restore command.
`scripts/backup-web.sh` dumps `roostr_web` in custom format through
`docker exec infisical-postgres-1`, writes it to `~/.roostr/web-backups` with
`0600` in a `0700` directory, optionally encrypts it with `age`, lists it with
`pg_restore --list` before it goes live, prunes dumps past 14 days only after a
verified dump, and optionally copies the result offsite with `scp`.
`scripts/restore-web.sh` lists the archive, prints its object counts, needs a
confirmation or `--yes`, restores with `--clean --if-exists --no-owner`, then
prints the schema version and a healthz probe.

No secret goes into the dump path: the age recipient is a public key, the
private identity never exists on the box, and the offsite target is only a host
and a directory.

## Owned files

- `scripts/backup-web.sh` (new): the nightly dump, verification, optional age
  encryption, retention and offsite hook below.
- `scripts/restore-web.sh` (new): the restore command with confirmation,
  decryption, listing and the two post-checks.
- `deploy/roostr-web-backup.service` (new): oneshot service with the shared
  `EnvironmentFile=-/etc/roostr/web-backup.env`, ordered after Docker.
- `deploy/roostr-web-backup.timer` (new): `OnCalendar=*-*-* 03:20:00`,
  `OnBootSec=15min`, `Persistent=true`.
- `web/README.md`: the install steps, the environment table and the restore
  usage.
- `test/backup-restore.test.js` (new, 18 tests).

The package installs nothing. The README shows the four copy commands, the env
file mode `0600` and the `systemctl enable --now roostr-web-backup.timer` step.

## Backup behaviour

- Settings come from the environment file both scripts read (overridable with
  `ROOSTR_WEB_BACKUP_ENV`), so the timer and a manual restore cannot drift.
- The dump is written to a hidden temporary name in the backup directory and
  only moved to `roostr_web-<UTC>.dump` after it is non-empty and lists.
- `ROOSTR_WEB_BACKUP_AGE` set: the listing runs on the plaintext, then `age
  --encrypt --recipient <key>` writes `roostr_web-<UTC>.dump.age` (`0600`) and
  the temporary plaintext is removed. Unset: the log says the dump is
  unencrypted and the plaintext is moved into place.
- Retention is `-mtime +14` on `roostr_web-*.dump` and `*.dump.age`, run after
  the new file is in place. A hidden temporary file from a killed run is removed
  once older than a day.
- `ROOSTR_WEB_BACKUP_REMOTE` set: `scp -q <file> <remote>/` runs last and a
  failure exits nonzero with `offsite copy to ... failed`.
- Every failure before the move keeps the previous dumps and removes the
  temporary file through the exit trap.

The exit trap needed `return 0`: a failing last statement in the trap was
overwriting the script's real exit status (first noticed as a successful run
ending in 1).

## Restore behaviour

- `restore-web.sh <file> [--yes]`, `.age` files are decrypted to a `0600`
  temporary file and that temporary is removed on exit.
- `pg_restore --list` runs before anything is dropped; an unreadable file, a
  failed list or an empty list exits 1 untouched. Table-data and
  index/constraint lines are counted and printed.
- No `--yes` and no terminal: exit 1 with the re-run hint. A terminal gets one
  `[y/N]` prompt and anything but `y`/`yes` aborts.
- The restore itself pipes the archive into `docker exec -i <container>
  pg_restore --clean --if-exists --no-owner --username ... --dbname ...`. A
  nonzero `pg_restore` still prints the two post-checks and sets exit 1.
- The schema version is derived from live objects (v5 view column, v4 column,
  v3 fold table, v2 session table, v1 table), because the schema files have no
  version table. Then `curl` reports the healthz status code; curl is optional
  and its failure does not mask the restore status.

## Tests

`node --test test/backup-restore.test.js` runs the real scripts with a fake
`docker`, `pg_restore`, `age`, `scp` and `curl` on `PATH` and a private `HOME`.

Covered: dump path and filename, file `0600` and directory `0700`, encrypted
output plus plaintext removal, the unencrypted log line, a failed dump leaving
old dumps, an empty list leaving old dumps and pruning nothing, retention
deleting only after success, a recent dump surviving, an old temporary removed,
the offsite copy and its loud failure, the non-interactive confirmation gate,
the list-before-restore order, the three flags, decryption, an empty archive, a
damaged archive, a reported restore failure, argument handling, and the unit
contents (`Type=oneshot`, the env file, the boot delay, `Persistent`, the
03:20 calendar and the `timers.target` install).

Result: 18 tests, 18 pass, 0 fail.

## Verification

`node --test test/backup-restore.test.js`: pass 18, fail 0.

`env -u HERDR_ENV ./verify.sh`: ALL CHECKS PASSED, exit 0. That includes the
full `node --test test/*.test.js` suite, dashboard tests, web tests, syntax,
manifest, zero dependency audit, public hygiene and the standalone smoke.

The worktree initially had no `dashboard/node_modules` or `web/node_modules`,
which made the root suite fail on `@simplewebauthn/server` before any of this
work. They are now symlinked to the main checkout so the suites actually run.

## Notes

- `pg_restore` runs on the host for the listing and decryption checks, so the
  host needs the Postgres client tools. The dump path only uses `docker exec`,
  matching the brief.
- Restore trusts the operator's `--yes`; there is no automatic pre-restore
  safety dump. Running `backup-web.sh` first is the documented way to get one.
- The health probe default is loopback `http://127.0.0.1:8970/api/healthz`,
  overridable with `ROOSTR_WEB_HEALTH_URL`.

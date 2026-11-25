# Package Brief: `pkg-p5-backup-on-spawn`

## Objective
Take an event backup whenever an orchestrator is created, and before a dispatch wave that follows one, without letting a spawn storm hammer pg_dump.

## Owned Files (`owns`)
- `scripts/backup-web.sh`
- `src/orchestrator.js`
- `test/backup-trigger.test.js`
- `docs/orchestration/reports/pkg-p5-backup-on-spawn.md`

## Behaviour
1. `backup-web.sh --reason <tag>` writes the reason into the filename (`roostr_web-<UTC>-<tag>.dump`) and one log line. Default reason `scheduled`.
2. After a successful `roostr spawn` with `role: orchestrator`, call the script detached with `--reason orchestrator`. A failure only logs.
3. Debounce: skip if an event backup ran in the last 10 minutes, tracked by `~/.roostr/web-backups/.last-event`. The scheduled run ignores the debounce.
4. Skip silently when the DB container is absent (Mac or a checkout without the web DB).
5. Retention stays 14 days for all reasons; never delete the newest event dump.
6. Tests: filename tag, debounce skip and forced run, detached call on orchestrator role only, worker role does not trigger, missing container no-op.

## Verification
- `node --test test/backup-trigger.test.js test/backup-restore.test.js`
- `env -u HERDR_ENV ./verify.sh`

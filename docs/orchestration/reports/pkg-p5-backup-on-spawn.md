# Report: pkg-p5-backup-on-spawn

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p5-backup-on-spawn.md`.
Status: Complete.

## Summary

Creating an orchestrator now takes an event backup of the hosted database,
after the spawn succeeds, through a detached `backup-web.sh --reason
orchestrator` call. A spawn storm is held to one dump per ten minutes by a
marker file, while the nightly timer keeps its unconditional run. A checkout
without the database container does nothing and stays quiet.

The event reason is part of the dump name (`roostr_web-<UTC>-<tag>.dump`), so
the origin of every dump is visible and the newest event dump can be excluded
from retention. Scheduled dumps keep the same 14 day window as before.

## Owned files

- `scripts/backup-web.sh`: `--reason <tag>` and `--force`, reason sanitising,
  the reason in the filename, the debounce marker, the absent container no-op,
  retention that preserves the newest event dump, and one `reason=` log line.
  Default reason is `scheduled`, so the existing systemd unit needs no change.
- `src/orchestrator.js`: `triggerOrchestratorBackup(role, deps)`, called after a
  successful fresh or reuse spawn when `onboard.isOrchestratorRole(role)` is
  true (`orchestrator` and `head-honcho`). It spawns `bash <script> --reason
  orchestrator` detached with `stdio: 'ignore'` and `unref()`. A synchronous
  throw or a child `error` event is written to stderr and nothing else changes.
  The `spawn`, `backupScript` and `stderr` hooks are injectable through `deps`.
- `test/backup-trigger.test.js` (new, 15 tests): the script contracts and the
  trigger wiring.
- `docs/orchestration/reports/pkg-p5-backup-on-spawn.md` (this file).

## Behaviour details

- `--reason` goes through a small slug normaliser (`Pre Deploy/Urgent` becomes
  `pre-deploy-urgent`); an empty reason falls back to `scheduled`.
- The debounce is checked only for a non-`scheduled` reason, only when
  `~/.roostr/web-backups/.last-event` exists, and only when its mtime is inside
  ten minutes. `--force` bypasses it. Any successful run, scheduled included,
  refreshes the marker, so a spawn right after the nightly dump skips.
- The container probe is `docker container inspect <container>`. A missing
  docker binary and a missing container both log one line and exit 0.
- Retention still uses `-mtime +14` for every reason. Before deleting, the script
  finds the newest tagged non-`scheduled` dump (plain or `.age`) and excludes
  its path from the prune. Untagged legacy dumps are not treated as events.
- Filenames, modes, encryption, listing, temporary-file handling and the offsite
  hook are otherwise unchanged.

## Tests

`node --test test/backup-trigger.test.js test/backup-restore.test.js` runs the
real scripts against fake `docker` and `age` binaries with a private `HOME`.
Covered: the reason tag in the filename, the default reason, slug normalising,
the single reason log line, the skip on a recent marker, `--force`, an expired
marker, the scheduled run ignoring the marker, the absent container no-op, the
newest event dump surviving retention (plain and encrypted) while older events
are pruned, the detached trigger with the right argv and options on an
orchestrator and a head-honcho spawn, no trigger for a worker, the reuse path,
and a spawn failure that only logs.

The only edit to an existing test is the exact filename regex in
`test/backup-restore.test.js`, from `<UTC>.dump` to `<UTC>-scheduled.dump`, which
is the naming the brief requires. Its retention test keeps passing because an
untagged old dump is not protected as an event.

Result: 33 tests across the two files, 33 pass, 0 fail.

## Verification

- `node --test test/backup-trigger.test.js test/backup-restore.test.js`: pass 33,
  fail 0.
- `node --test test/orchestrator.test.js`: pass 17, fail 0.
- `HOME=/tmp/opencode/empty-home env -u HERDR_ENV ./verify.sh`: ALL CHECKS
  PASSED, exit 0, including the full root suite, dashboard and web suites,
  syntax, manifest, zero dependency audit, public hygiene and the standalone
  smoke.

The isolated `HOME` is needed only because this machine now has a
`~/.roostr/t3-mcp-token`, and `test/t3mcp.test.js` expects no token; without the
isolation that pre-existing test selects MCP and fails. The worktree also has
`dashboard/node_modules` and `web/node_modules` symlinked to the main checkout
so both suites run, the same arrangement the backup-restore package used.

## Notes

- The backup starts after the spawn's own prompt is sent. For an orchestrator
  that prompt is the plan request, so the dump and the first dispatch wave can
  overlap; the debounce prevents a longer storm from queueing more dumps.
- The debounce is marker based, not a lock. Two events that both pass the check
  within the same instant can both dump; a full lock was not required by the
  brief.
- The systemd unit keeps `ExecStart=/usr/local/bin/backup-web.sh` with no
  argument, so the nightly dump is `scheduled` and the event marker is refreshed
  by it.

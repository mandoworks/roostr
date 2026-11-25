# Report: pkg-p4-web-truth-pass

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p4-web-truth-pass.md`.
Status: Complete.

## Summary

Brought the hosted side to the settled truth rules. Rows older than 24 months
now fold into a permanent aggregate instead of being lost, anomaly counts are
visible on the leaderboard, the verified column is renamed and explained as a
per-key signed share, a GitHub login can be linked from settings and appears on
the rows of verified keys, and the share client has a silent daily mode.

No prompt, diff, task hash or id moves into a fold. A fold keeps only the
counters the leaderboard already derived from those rows.

## Owned files

- `web/schema-v3.sql` (new): `users.github_login`, `model_folds`,
  `retention_state`, the public-row age index. Idempotent, including a
  back-fill `alter` for the one column added while testing.
- `web/lib/retention.js` (new): window parsing, cutoff, 24h guard, the count,
  fold, delete and state SQL, and the one-transaction `foldOnce`.
- `web/lib/leaderboard.js`: `combineWithFolds` sums a live group and its fold
  group before any ratio is derived; `rank` accepts `folds`; rows carry
  `githubLogins`.
- `web/lib/render.js`: `Signed share` column, the legend paragraph, the amber
  anomaly badge with its tooltip, and the optional GitHub link.
- `web/lib/user.js`: `cleanGithubLogin` (`^[A-Za-z0-9-]{1,39}$`, `@` tolerated,
  empty clears) and `setGithub`.
- `web/server.js`: the fold-aware aggregate and fold store methods, the daily
  startup job, `/api/user/github`, the settings panel, and the GitHub logins in
  the aggregate.
- `web/public/user/settings.html`: unchanged structurally; the GitHub panel is
  server-rendered inside `{{main}}`.
- `web/public/user/settings.js`: the GitHub form action.
- `web/test/retention.test.js` (new, 11 tests).
- `web/test/truth.test.js` (new, 11 tests).
- `src/share.js`: `sync --if-enabled`.
- `docs/orchestration/reports/pkg-p4-web-truth-pass.md` (this file).

Incidental, outside the owned list: `web/public/style.css` and
`web/public/user/settings.css` gain the badge and link styles, `web/README.md`
names schema v3 in the apply order, and `web/test/leaderboard.test.js` changes
the one expected column name. No behaviour they already tested changed.

## Retention fold

- Window: 730 days by default, `ROOSTR_WEB_RETENTION_DAYS` overrides with any
  positive integer and otherwise falls back to 730.
- `foldOnce` opens one client and runs `begin`, count, insert-aggregate, delete,
  state-write, `commit`. Any throw is `rollback` plus rethrow. The delete is the
  same predicate the count used, so a partial fold cannot drop an uncounted row.
- The insert upserts on `(tool, model, effort)` and adds every counter, so a
  later fold extends a group instead of replacing it. Re-running is a no-op:
  deleted rows no longer match the cutoff and the exact second fold reports
  `folded: 0`. The real-database check below folded 4, folded 0 again, and left
  the fold counters and remaining rows identical.
- Only `not private` rows fold. A private row is still owned, still exported, and
  still hidden from the page, so it stays live.
- `verified_runs` is a snapshot at fold time. A key claimed after its rows fold
  changes the live share but not the folded share.
- `github_logins` is copied per group so a folded key keeps its link.
- `combineWithFolds` adds runs, first-try passes, anomaly runs, cost rows, cost
  sum, verified runs and the latest `at` for live and folded rows of the same
  triple, then `buildRow` derives the ratios over the combined counts. The
  equality is tested both in memory and against Postgres.
- Startup runs the job once, then a 24h timer (unref'd, cleared on stop). The
  guard is `dueForFold`: no state row, an unreadable date or a last fold 24h old
  or older runs; anything newer skips. A missing table or a failed fold is
  printed and the server keeps serving.
- `retention_state` holds one row: the newest committed cutoff and the last
  attempt time.

## Badge, anomaly and GitHub

- The column is `Signed share`, computed as verified runs over all runs of the
  combined group. The legend says it is the share of runs from a verified key,
  per key and not per person, and that a shared install puts several people on
  one key.
- The legend is one short paragraph above the table and covers first-try pass,
  provisional, signed share, anomaly and the effort split.
- Anomalies get their own column. A non-zero count is an amber pill with the
  exact tooltip `duration or rework outside the normal range`; zero is a muted
  `0`. No row is filtered or reordered.
- `users.github_login` is nullable with the same shape check as the app. The
  settings panel shows the field and either `Linked @login` or `Not linked.`;
  saving a valid login sets it, an empty value clears it, anything else is
  `400` and keeps the old value. Everything is escaped in the text and in the
  `href`.
- The aggregate collects the distinct GitHub logins of the users who claimed a
  key in that group, and the model cell renders `@login` links only when the
  array is non-empty. Folded groups carry the logins forward.
- The fold table has no `github_login` join target left, so it stores the array;
  live and folded groups union on the way back.

## Daily sync trigger

`roostr share sync --if-enabled` resolves the effective mode (stored config,
`ROOSTR_SHARE` wins), and returns `0` before touching the network or printing
anything when the mode is off or `pendingEnvelopes` is empty. With the mode on
and work pending it runs the normal sync and prints its normal summary.

Deployment unit, not added to the repo:

```ini
# /etc/systemd/system/roostr-share-sync.service
[Unit]
Description=Roostr daily share sync
After=network-online.target

[Service]
Type=oneshot
User=roostr
ExecStart=/usr/local/bin/roostr share sync --if-enabled
```

```ini
# /etc/systemd/system/roostr-share-sync.timer
[Unit]
Description=Run the Roostr share sync daily

[Timer]
OnBootSec=15min
OnUnitActiveSec=24h
Persistent=true

[Install]
WantedBy=timers.target
```

Enable with `systemctl enable --now roostr-share-sync.timer`. `Persistent=true`
catches up a missed run; `--if-enabled` keeps the journal quiet on an opted-out
machine or a day with nothing to send.

## Tests

`web/test/retention.test.js` (11): default and override window, exact cutoff,
guard edges, fold leaves new and private rows, an in-memory row-by-row equality
between the combined aggregate and the never-folded aggregate (including the
signed share, anomaly count and GitHub logins), second fold no-op, rollback on
a delete failure, the job skipping inside 24h and running after, a returned fold
error, a returned missing-table error, and the merge of a split group.

`web/test/truth.test.js` (11): Signed share column and the per-key legend,
amber badge plus tooltip with the row still ranked, JSON stability across a fold,
the recent-fold guard, GitHub set / escaped render / clear, 401 and shape
rejection, the leaderboard link only when set, and the three `--if-enabled`
paths (off, empty, pending).

Existing `web/test/leaderboard.test.js` needed only `Verified share` changed to
`Signed share`.

## Verification

- `node --test web/test/retention.test.js web/test/truth.test.js`: 22 tests, 22
  pass.
- `(cd web && npm test)`: 77 tests, 77 pass (22 new, 55 existing).
- `node --test web/test/*.test.js`: 77 pass.
- Schema v1, v2, v3 applied to a throwaway `postgres:16-alpine`; v3 re-applied
  clean (only the expected `already exists` notices).
- Real fold against that database with 4 old public rows, 1 old private row and
  1 fresh row: folded 4, left 2; a second fold folded 0; the combined row was
  byte-for-byte equal to the pre-fold row on runs, first-try pass, pass rate,
  anomalies, cost per pass, signed share and GitHub logins.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`.
- `web/node_modules` and `dashboard/node_modules` were installed in the worktree
  so both suites run; both stay ignored.

## Decisions and notes

- Folded GitHub logins are a snapshot and union with live ones. Unlinking
  removes the live contribution and, on the next fold, the array the fold
  carries; it cannot rewrite an already folded array, so an old folded link can
  outlive an unlink until new rows for that group fold again. Display names stay
  account-side; the GitHub link is the one public identity the brief asks for.
- The fold is public-only on purpose. Folding private rows would need a second
  store to keep them exportable.
- A fold with zero matching rows still writes the state row inside the
  transaction, so starting the server twice a day does not fold twice.
- `first_at` is stored for operators but is not rendered.
- `docs/orchestration/tasks.json` is left at `pending` for the orchestrator.

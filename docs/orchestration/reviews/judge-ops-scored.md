# Judge: reliability and ops

Scope: deploy, units, database, retention, recovery. Read-only pass over the
repo at `1b75f9b` plus the working tree. No service was restarted and no code
was changed.

Inputs read: `docs/orchestration/reviews/RUBRIC.md`,
`docs/orchestration/reviews/analysis-2026-11-25.md`,
`docs/orchestration/public-routing-contract.md`, `web/README.md`, `verify.sh`,
`.github/workflows/*`, `web/server.js`, `web/lib/retention.js`,
`web/lib/leaderboard.js`, `web/lib/ingest.js`, `web/schema*.sql`,
`web/test/retention.test.js`, `src/restore.js`, `src/backup.js`, `src/rotate.js`,
`src/ledger.js`, `src/state.js`, `src/state-dir.js`, `src/roostrd.js`,
`scripts/install-backup-timer.sh`, `docs/orchestration/reports/pkg-backup.md`,
`docs/orchestration/reports/pkg-p4-web-truth-pass.md`,
`docs/orchestration/handoffs/latest-roosty.md`.

`docs/orchestration/reviews/judge-ops.md` did not exist, so this is a fresh
score, not a re-score.

## Verdict

**Fails at 1.90.** The serving path is careful code sitting on a deploy that
cannot be rebuilt from the repo: no database backup, hand-applied schema, and
the only copy of contribution history is deleted by the fold.

## Aggregate

| Dimension | Weight | Score | Anchor reason | Evidence |
|---|---|---|---|---|
| Data correctness | 25% | 2 | Works but fragile: the fold is arithmetically exact, but export silently drops folded rows and the insert/delete pair is not race-free. One P1 plus P2. | `web/lib/retention.js:3-9`, `:41-88`, `:118-119`; `web/server.js:1170` |
| Security and privacy | 20% | 3 | Sound, one P1: no exposure bug in the ops surface, but both database and session secrets live in one ad hoc env file with no manager or rotation path. | `web/README.md:23`; analysis P0 item 5; `grep secra` returns nothing |
| Reliability and ops | 20% | 1 | Unreliable: one P0 (no backup or restore path) plus several P1 (health cannot fail on schema, no migration runner, CI never runs the web suite, firewall rule dies on reboot). P0 caps this at 1. | `web/README.md:14-29`; `web/server.js:470`; `verify.sh:39-42`; `.github/workflows/verify.yml:20` |
| UX and accessibility | 15% | 2 | Several P2 on the readiness and error surface: generic 500 copy and a health payload that reports `queued: 0` unconditionally. Layout judged elsewhere. | `web/server.js:982`, `:1301`; analysis P2 item 17 |
| Verification quality | 10% | 1 | Two P1: the web suite is skipped in CI and at release, and the retention SQL is only exercised against a hand-written fake that re-implements the SQL semantics. | `verify.sh:39-42`; `.github/workflows/verify.yml:19-21`; `web/test/retention.test.js:28-31`, `:98-137` |
| Clarity and docs | 10% | 2 | Several P2: no backup or restore section, undocumented retention env var, unit contents only in prose, no note that export truncates after a fold. | `web/README.md:14-29`; `web/lib/retention.js:15-22`; contract `:65` |

Aggregate = 2(0.25) + 3(0.20) + 1(0.20) + 2(0.15) + 1(0.10) + 2(0.10) = **1.90**.
Pass mark 2.5. Failed review.

## Findings

### P0

**OPS-01. No backup or restore path for the only copy of public data.**
Severity P0. `web/README.md:14-29` documents host, schema order, service,
firewall and health, and never mentions `pg_dump`, a snapshot, or a restore.
`grep -rln "pg_dump\|pg_restore\|pg_basebackup"` over the repo returns nothing.
The data is not reclaimable from clients either: `share sync` clears its outbox
after upload, and the 730 day fold deletes rows outright
(`web/lib/retention.js:87-88`, `delete from contributions where at < $1 and not private`).
Consequence: one bad migration or lost container volume destroys the entire
leaderboard history, with no artifact to rebuild from. It also makes the fold
irreversible even while the DB is healthy.
Fix: a daily `pg_dump` of `roostr_web` to off-box storage with a 30 day chain,
a documented restore into a scratch database, and a restore drill in the deploy
notes.
Check: seed 100 rows across three states, dump, drop `contributions` and
`model_folds`, restore, then assert `sum(runs)` from `contributions` plus
`model_folds` equals the pre-drop total and the leaderboard page renders 200.

### P1

**OPS-02. Health reports green with the schema missing.**
Severity P1. `web/server.js:470` is `await pool.query('select 1');`. The
leaderboard needs `model_folds` and `public_contributions`
(`web/server.js:136-184`), both created only by v3 and v5. A deploy that has not
had `schema-v3.sql` applied returns `{"ok":true}` and 503-free `/api/healthz`
while `/leaderboard` and `/api/leaderboard` throw.
Consequence: the documented health check (`web/README.md:29`) cannot detect the
most likely broken deploy, so Caddy, systemd and the operator all believe the
service is fine.
Fix: make `health()` touch the objects the main path needs, for example
`select count(*) from model_folds` and `select 1 from public_contributions limit 1`,
and return a distinct `schema` field.
Check: on a scratch DB apply only `schema.sql` and `schema-v2.sql`, start the
server, assert `/api/healthz` is 503 with `schema: 'missing'` and a normal page
is still 500 (not 200 empty).

**OPS-03. Schema is applied by hand, versioned by filename order, unchecked at boot.**
Severity P1. `web/README.md:19-22` makes the operator apply five files in a
literal order. There is no `schema_version` table, no runner, and no startup
probe (`grep -rn "schema_version\|migrations"` returns nothing). An operator
who misses v5 gets a live site with 500s only on the pattern and model pages;
there is no way to ask the database which generation it is on.
Consequence: recovery and a second box both require reading prose and hoping
the order was followed. Partial migration is silent, which OPS-02 then hides.
Fix: one `migrate.js` that applies `schema*.sql` in order inside a transaction,
records the applied generation, and refuses to start above the code's known
version.
Check: run it twice from empty, assert one row in `schema_version` equal to 5,
then insert a sixth file and assert the second boot refuses until it is applied.

**OPS-04. CI never runs the web test suite.**
Severity P1. `.github/workflows/verify.yml:19-21` installs only dashboard deps
(`npm ci --prefix dashboard`) before `./verify.sh --public`. `verify.sh:39-42`
skips web tests when `web/node_modules` is absent and prints
`ok "web tests skipped (no web/node_modules)"`. The release job
(`.github/workflows/release.yml:25`) calls the same script with no web install.
Consequence: all ten `web/test/*.test.js` files, including auth, ingest and
retention, are reported "ok" while never running, on every push and every tag.
This already masks OPS-01, OPS-02 and OPS-07.
Fix: `npm ci --prefix web` beside the dashboard install, and make a missing
`web/node_modules` a failure rather than an `ok`.
Check: a PR that deletes an assertion in `web/test/retention.test.js` must go
red; `grep "web tests pass"` in the run log must be present.

**OPS-05. The firewall rule that makes the site reachable does not survive a reboot.**
Severity P1. `web/README.md:26-27` states the requirement
(`-s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT`) but the text
stops there, and the prefix is described as "the bridge needs", not as a
persisted rule. `grep -rn "iptables-save\|netfilter-persistent"` returns
nothing. With the INPUT chain dropping by default, a reboot leaves Caddy
proxying to a closed port.
Consequence: the public site is 502 after every reboot until someone re-adds
the rule by hand, and the failure looks like an application fault.
Fix: persist the rule (`iptables-save` into the netfilter-persistent set, or a
oneshot unit ordered before `caddy`), and say so in `web/README.md:26-28`.
Check: reboot, then `iptables-save | grep 8970` shows the rule and
`curl /api/healthz` is 200.

**OPS-06. Export silently truncates at the retention window.**
Severity P1. `/api/user/export` is `store.listContributions` (`web/server.js:1170`),
which selects from `contributions` only (`web/server.js:630-638`). Folded rows
leave that table by design (`web/lib/retention.js:3-9`). `exportable`
(`web/lib/user.js:35-49`) has no `folded` marker and the payload has no note,
while the contract promises "every contribution" (`public-routing-contract.md:65`).
Consequence: a two year old account downloads a file that looks complete and is
missing most of its history. This is the account's only copy and it has no
signal that it is partial.
Fix: add a `retention` block to the payload naming the window and the folded
count per group, and add `folded: true` on synthesized aggregate entries.
Check: fold a seeded account, export, assert the JSON declares the window and
that folded runs appear as aggregates rather than disappearing.

**OPS-07. The fold can delete rows it did not count.**
Severity P1. `foldOnce` runs `COUNT_SQL` (`web/lib/retention.js:109`), then
`FOLD_SQL` (`:118`), then `DELETE_SQL` (`:119`) under READ COMMITTED. Each
statement takes a fresh snapshot. `at` accepts anything back to the year 2000
(`web/lib/ingest.js:169`), so an upload of an old envelope landing between the
aggregate insert and the delete is removed without being added to
`model_folds`. `DELETE_SQL` matches by cutoff, not by the ids that were counted.
Consequence: silent, permanent loss of the just-uploaded run, with a leaderboard
that under counts. It needs a concurrent backdated upload, so it is narrow, but
there is no marker and no repair.
Fix: delete by `id` from the counted set, or fold `at < cutoff` inside a single
statement with `delete ... returning`, or take the fold at `REPEATABLE READ`.
Check: with the fold paused after the insert, upload an envelope with
`at = 2019-01-01`, resume, assert `sum(runs)` over `contributions` plus
`model_folds` equals the number of accepted envelopes, and repeat 100 times.

**OPS-08. Both production secrets sit in one unmanaged file.**
Severity P1. `web/README.md:23` says only "`EnvironmentFile` pointing at the box
secrets dir", and analysis P0 item 5 records that this file holds the DB password
and `ROOSTR_WEB_SESSION_SECRET` together. `grep -rn "secra\|infisical"` outside
node_modules finds only a container name, so nothing in the repo sources the
secrets. There is no rotation procedure and no second copy.
Consequence: losing the file logs everyone out and cuts the DB; it has to be
reconstructed from memory. The session secret has no `kid`, so rotation is an
all-at-once event.
Fix: move both values to `secra` under project `roostr` and render the 0600
runtime env, as analysis item 5 already specifies, with a one-line rotation
runbook.
Check: delete the rendered env, `secra` render it again, restart, and assert
`/api/healthz` 200 plus a fresh sign-in succeeds.

### P2

**OPS-09. The pg pool has no error listener.**
`new Pool({ ... })` at `web/server.js:1344` is not followed by
`pool.on('error', ...)`. `pg` re-emits an idle client error on the pool, and an
unhandled `error` event throws, so a Postgres restart or idle-connection reset
takes the process down. Fix: log and, on a lost client, keep serving. Check:
`docker restart` the database while idle and assert the service PID is unchanged.

**OPS-10. Expired sessions, magic tokens and email-request rows are never swept.**
The only session delete is on logout (`web/server.js:552`); `magic_tokens` is
marked used (`:508`) but never pruned, and `email_requests` (`:498`) has no
retention. The retention job handles contributions only
(`web/lib/retention.js:1-13`). The indexes `sessions_expires_idx` and
`magic_tokens_expires_idx` exist purely to support a sweep that never runs.
Fix: add a daily `delete from ... where expires_at < now()` to the fold job.
Check: seed a token and session expired yesterday, run the job, assert both gone.

**OPS-11. The retention window and its override are undocumented.**
`ROOSTR_WEB_RETENTION_DAYS` (`web/lib/retention.js:15-22`) changes how much
history is destroyed, yet `web/README.md` never names it and the contract only
says "7 days" for account deletion. An operator lowering it to 30 days deletes
700 days of rows at the next startup fold and nothing warns them. Fix: document
the default, the override and the irreversibility beside OPS-01. Check: the
README contains the variable name and an operator who greps "retention" finds
the fold window.

**OPS-12. The backup timer can fail forever in silence.**
`scripts/install-backup-timer.sh:57-63` writes a `Type=oneshot` service with no
`OnFailure=`, no journal alert and no `Environment=`, and relies on the user
manager staying alive (`loginctl enable-linger` appears nowhere). A failed
capture exits without notifying anyone, and there is no `Persistent=` catch-up
for a missed 5 minute slot. Fix: `OnFailure=` into the existing webhook emitter,
enable linger, and record the last success in the state dir. Check: point
`ExecStart` at a failing command and assert the alert fires; reboot without the
user session and assert the timer still triggers.

**OPS-13. No unit file exists in the repo.**
There is no `deploy/` directory and no `*.service` or `*.timer` under version
control; `roostr-web.service` is named once (`web/README.md:23`) and its body
appears nowhere. `ROOSTR_WEB_HOST` is required to be `0.0.0.0` by the README but
the code default is `127.0.0.1` (`web/server.js:24`), so the unit carries load
bearing config that git cannot show. Fix: commit the unit files with the env
kept external. Check: `git ls-files '*roostr-web.service'` is non-empty and a
fresh box can be built from the repo alone.

**OPS-14. Ledger rotation keeps one generation, and readers ignore it.**
`src/rotate.js:59` renames onto a fixed `.1` suffix, so the second rotation
overwrites the first archive. `ledger.readEntries` (`src/ledger.js:27-29`) reads
only the active file. `report.readUsage` does read an archive
(`src/report.js:198-201`), but also only the single `.1`. A comment still says
the ledger "grows without bound and must be rotated by hand"
(`src/ledger.js:7`) although `append` rotates it (`:60`). Fix: numbered or dated
archives, prune by age, and teach `readEntries` to read them in order. Check:
rotate twice, assert two archive files exist and a leaderboard count includes
rows from both.

**OPS-15. Shutdown has no deadline.**
`web/server.js:1371-1373` clears the fold timer and calls `server.close` with a
`pool.end()` callback, but arms no timeout. A slow in-flight query or a wedged
client holds `close`, so `systemctl restart` waits for the unit's stop timeout
and then SIGKILLs, which can kill the transaction mid-fold. Fix: a 10 second
timer that calls `process.exit(0)` after `pool.end()`. Check: hold a request
open, send SIGTERM, assert exit inside 10 seconds with code 0.

**OPS-16. The health payload lies about the queue, and errors are opaque.**
`web/server.js:982` returns a literal `queued: 0` although the contract lists
`queued` in the payload (`public-routing-contract.md:71`); there is no queue to
count yet, so a monitor cannot tell. The catch-all at `:1301` returns
`{ error: 'internal error' }` with no request id, and no access log is written
anywhere, so a 500 in production has no correlating line. Fix: `queued: 0` stays
but gains `schema`/`fold` fields, and one JSON log line per request with the
error id. Check: an induced 500 has a log line whose id matches the response.

## Strengths that must not regress

1. **The fold is one transaction with a real rollback and a durable guard.**
   `begin`/`commit` bracket count, insert and delete (`web/lib/retention.js:103-133`),
   a throw rolls back (`:123-129`), and a 24 hour guard is stored in the database
   so two restarts fold once (`:31-36`, `:142-143`). The empty case still commits
   and records the attempt (`:111-116`).
2. **Ingest is bounded on every axis that matters.** 64 KB body cap
   (`web/lib/ingest.js:8`), five minute timestamp tolerance, rejection before the
   year 2000 and beyond a day ahead (`:169-175`), per-key daily cap and idempotent
   dedupe. A misbehaving client cannot flood the table.
3. **State writes are crash safe.** Temp file plus rename with a `.bak` fallback
   (`src/state.js:76-87`), an O_EXCL lock with pid and staleness reclaim
   (`:113-165`), and backups are versioned and pruned to four (`src/backup.js:21`, `:267-284`).

## The single worst thing

**There is no backup, and the fold destroys the original.** OPS-01. The public
leaderboard is one Postgres database with no dump in the repo, no restore
instructions, and a startup job that deletes the oldest rows while keeping only
summed counters. Everything else on this list is recoverable in an afternoon;
this one is recoverable only if the volume survives.

The one check that proves a fix: run the OPS-01 drill, dump, drop both tables,
restore, and assert the combined run count and a 200 on `/leaderboard`.

## Unknowns

- Whether the box has a Postgres-level backup or WAL archive outside this repo.
  Unknown. If it does, OPS-01 drops to P1, not away, because no restore path is
  documented.
- The real content of `roostr-web.service` and its environment file: `Restart=`,
  `User=`, `ROOSTR_WEB_HOST`, and whether the session secret is present. Unknown
  because no unit is in the repo.
- Whether the iptables rule is currently persisted on the box. Unknown, and
  OPS-05 holds either way because the repo does not record it.
- Whether `loginctl enable-linger` is set for `ubuntu`. Unknown; OPS-12 is scored
  on the installer omitting it.
- Free space on the box and the size of `contributions` and `model_folds`.
  Unknown, so the growth findings are asserted on structure only.
- Caddyfile contents beyond `admin off`. Unknown; TLS and the STS/CSP headers at
  the edge are outside this paper review.
- Whether the operator has ever run the deploy end to end from these docs. No
  transcript of a dry build exists, so OPS-03 and OPS-13 are reasoned from the
  files, not from a failed run.

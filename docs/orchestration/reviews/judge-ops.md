# Judge: deploy, Caddy, units, timers, DB, retention, backup, recovery, logs, observability

Read-only pass at `097fb8d` plus the working tree. No code changed, nothing
restarted, no service touched.

Scope: how this thing is deployed, how its data survives, how it fails, and
whether anyone finds out. Two surfaces are in scope: the public leaderboard
(`web/`, `roostr.mando.works`) and the local control plane (`/agents`
dashboard, `roostrd`, workspace backups).

`docs/orchestration/reviews/judge-ops-scored.md` already exists and covers the
same area at an older commit. It is right about the big picture; this report
re-verifies at HEAD and adds what it missed (a dead backup timer, never-pruned
worker logs, unbounded public queries, a silently dead sign-in path, and a
retention hole for private rows). Where the earlier file and this one agree,
the line numbers here are the current ones.

Verdict: **the deploy cannot be rebuilt, the data cannot be restored, the
automatic backup timer is dead, and nothing reports any of it.**

## Findings, worst first

### P0

**OPS-01 (P0). There is no backup or restore path for the only copy of the public
data, and retention deletes the originals.**
`web/README.md:14-29` is the whole deployment doc: database, schema order,
service, Caddy, firewall rule, health curl. It never names `pg_dump`, a
snapshot, a volume, or a restore. `grep -rn "pg_dump\|pg_restore\|pg_basebackup"`
over tracked files (excluding `.worktrees/`) returns nothing but the earlier
review. The other backup path does not cover this: `scripts/install-backup-timer.sh`
and `src/backup.js` capture Herdr *layout* into `~/.roostr/backups`, i.e. onto
the same disk, and never touch `roostr_web`.

This is made permanent by the fold. `web/lib/retention.js:87-88` is
`delete from contributions where at < $1 and not private`, so after 730 days the
raw rows are gone and only summed counters in `model_folds` remain
(`retention.js:3-9`). A client-side rebuild is partial at best: `share` marks
rows `uploaded` (`src/share.js:334`) so a restore does not re-send them, and the
ledger it would re-derive from self-rotates at 5 MB (`src/rotate.js:13`).

Consequence: one bad migration, one lost container volume, or one
`drop table` and every contribution, account, passkey and GitHub link is gone
with no artifact to rebuild from. The fold makes it irreversible even on a
healthy box.

Fix: `pg_dump --format=custom roostr_web` daily to off-box storage with a 30 day
chain and a monthly kept restore, plus a documented restore into a scratch
database. Add the drill to `web/README.md`.

Check: seed 100 rows across public, private and folded states, dump, drop
`contributions` and `model_folds`, restore, then assert
`sum(runs) from contributions + model_folds` equals the pre-drop total and
`GET /leaderboard` is 200.

### P1

**OPS-02 (P1). The `pg` pool has no `error` listener, so a database blip kills the
web process.**
`web/server.js:1344` creates the pool. Nothing anywhere calls `pool.on('error')`
or registers `uncaughtException` / `unhandledRejection`; the only handlers are
`SIGTERM`/`SIGINT` (`server.js:1375-1376`). `pg` re-emits an idle-client error on
the pool, and an EventEmitter `error` with no listener throws. A Postgres
restart, a connection reset or an idle timeout therefore terminates the site,
not just the in-flight query. The unit that would restart it is not in the repo
(OPS-10), so `Restart=` is unverifiable.

Fix: `pool.on('error', (err) => log.error(...))` and keep serving; add the same
for `uncaughtException`/`unhandledRejection` with an exit after logging.

Check: `docker restart` the database while the service is idle, then assert the
service PID is unchanged and `/api/healthz` returns to 200 without a restart.

**OPS-03 (P1). The public pattern API scans the entire table, unauthenticated, on a
4-connection pool with no timeout and no cache.**
`PATTERN_SQL` (`web/server.js:194-233`) has no time predicate and no `LIMIT`:
it windows and `percentile_cont`s every row in the 730 day live window and
returns every bucket. `patternQuery` only adds equality filters
(`server.js:235-258`). `minRuns` is cosmetic, it only labels
(`web/lib/patterns.js:88-115`). Both `/api/patterns` and
`/api/patterns/insights` run it (`server.js:928`, `:943`) and insights runs the
same query a second time. The pool is `max: 4` with no `statement_timeout`
(`server.js:1344`), and every leaderboard render adds two full `select distinct`
scans via `filterOptions` (`server.js:459-468`, called at `:674`). Nothing is
cached: `sendJson`/`sendHtml` both set `no-store` (`server.js:52`, `:61`).

Consequence: four concurrent unauthenticated requests occupy all four
connections; `/api/healthz` then shares the same pool and starts returning 503,
which Caddy and any monitor read as "site down".

Fix: default the window to 90 days (`at >= now() - interval`), add `LIMIT` plus
keyset paging, set `statement_timeout=15s` on the role or pool, cache both
endpoints for 60s, and serve health from a dedicated second pool.

Check: with 500k seeded rows, `EXPLAIN (ANALYZE)` shows an index scan bounded by
`at`; eight parallel `curl /api/patterns` calls leave `/api/healthz` at 200.

**OPS-04 (P1). Private rows are never folded and never deleted, so retention is
opt-out and `contributions` grows forever.**
The fold is explicitly public-only (`web/lib/retention.js:8`, `:87-88`). Ingest
sets `private` straight from the envelope (`web/lib/ingest.js:204`), so a client
that always sends `"private": true` accumulates rows with no bound: 500/day/key
by the cap (`web/lib/caps.js:5`) is 182k rows a year per key. Nothing sweeps
them and no fold record keeps them exportable otherwise.

Consequence: the one table the fold exists to shrink is unbounded for any
private-heavy account, and the same account's export and settings page keep
growing (OPS-05).

Fix: add a per-key private fold table (same counters, keyed by `key_id`) and
include it in the delete, or fold private rows too and mark exported aggregates
`folded: true`.

Check: insert 5 old public and 5 old private rows, fold, then assert the public
rows are gone, the private rows are gone from `contributions`, and the export
still reports 10 runs.

**OPS-05 (P1). `/user/settings` loads and renders every contribution of the account
in one response.**
`listContributions` is `select c.* ... order by c.at desc, c.id` with no
`LIMIT` (`web/server.js:624-634`). It feeds the HTML page (`:1119-1127`) and
`dashboardMain` joins every row into one `<ul>` (`:758`). The settings page is
the post-sign-in landing, so this is the *first* authenticated render, not an
export.

Consequence: at the documented cap an active account passes 100k rows in under
a year; the page becomes megabytes of HTML and the `select c.*` drags `tokens`
JSON for all of them.

Fix: `LIMIT`/`OFFSET` or keyset at 200 rows with a total count, and a separate
`/api/user/contributions?before=` for paging. Export stays full but streams.

Check: seed 5k rows, load `/user/settings`, assert the HTML is bounded and the
count header reads 5k.

**OPS-06 (P1). Sign-in is silently impossible when `BREVO_API_KEY` is unset, and the
deploy doc never names it.**
`startEmail` awaits the mailer and discards the result
(`web/lib/auth.js:72`). `sendMagicLink` returns `{ sent: false, reason: 'no-key' }`
without throwing (`web/lib/mail.js:33-34`), and the handler answers
`200 { ok: true }` regardless (`auth.js:73`). `web/README.md:14-29` lists
neither `BREVO_API_KEY` nor `ROOSTR_WEB_ORIGIN` / `ROOSTR_WEB_RP_ID`, so a rebuilt
box can come up with a working site where no magic link is ever delivered and
nothing logs a warning.

Consequence: the whole account path is dead and every signal says it is fine.

Fix: log `reason` at warn, return `mail` in `/api/healthz`, and document every
required variable in a committed env template.

Check: unset `BREVO_API_KEY`, `POST /api/auth/email`, assert a warn line names
`no-key` and `/api/healthz` reports `mail: "down"`.

**OPS-07 (P1). The only automatic backup timer is dead in production, three ways.**
`scripts/install-backup-timer.sh:58-65` writes a `[Service]` with `Type=oneshot`
and one `ExecStart` and no `Environment=` at all. `capture` shells out to
`herdr` (shim `src/herdr.js` → `src/viewers/herdr.js:30`,
`process.env.HERDR_BIN_PATH || 'herdr'`), and a systemd **user** manager does not
inherit a login-shell `PATH`, so `herdr` in `~/.local/bin` resolves to `ENOENT`.
On top of that the installer never runs `loginctl enable-linger`, so the timer
stops when the last session logs out, and there is no `OnFailure=` anywhere, so
each failure is one journal line nobody reads.

Consequence: the "every 5 minute" safety net for pane layouts does not run,
including across reboot, and no surface reports it. It is also undiscoverable:
`grep -rn install-backup-timer` finds only its own usage text, the task file and
a report; neither `README.md` nor `docs/reference.md` tells an operator to run it.

Fix: bake `Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin` (or
`HERDR_BIN_PATH`) into the unit, run `loginctl enable-linger "$USER"`, add
`OnFailure=roostr-backup-alert.service` into the existing webhook emitter, and
write the last success time so a stale one is visible. Reference the installer
from `README.md`.

Check: reboot and log out, wait 10 minutes, assert a newer file under
`~/.roostr/backups`; then point `ExecStart` at `false` and assert the alert
fires.

**OPS-08 (P1). The fold can delete rows it never counted.**
`foldOnce` runs count (`web/lib/retention.js:109`), insert (`:118`) and delete
(`:119`) as three statements under READ COMMITTED, each with a fresh snapshot,
and the delete matches by cutoff rather than by the counted ids. `at` accepts
anything back to 2000 (`web/lib/ingest.js:10`, `:168`), so an upload with an old
`at` that lands between the insert and the delete is removed without being
added to `model_folds`. The 24h guard is in-memory (`server.js:1354-1357`) and
does not serialise a second process.

Consequence: permanent, silent undercount, and a double count if two instances
ever run the fold at once (each counter-add is a plain `+` on `model_folds`).

Fix: `delete from contributions where id in (select id from counted) returning
id`, or take the transaction at `REPEATABLE READ`, or `select ... for update`
the rows first.

Check: pause after the insert, upload an envelope with `at = 2019-01-01`,
resume, and assert `sum(runs)` over `contributions + model_folds` equals the
accepted envelope count, 100 times.

**OPS-09 (P1). CI and the release job never run the web test suite.**
`.github/workflows/verify.yml:20` installs only dashboard deps, then runs
`./verify.sh --public` (`:21`). `verify.sh:39-42` prints
`ok "web tests skipped (no web/node_modules)"` when the directory is absent, so
the skip is green. `release.yml:28` calls the same script with no web install
before publishing a tag.

Consequence: all of `web/test/*.test.js` (auth, ingest, retention, leaderboard,
model pages) never runs on any push or tag. This already masks OPS-01, OPS-02,
OPS-06 and OPS-08.

Fix: `npm ci --prefix web` beside the dashboard install and make a missing
`web/node_modules` a `bad`, not an `ok`.

Check: delete one assertion in `web/test/retention.test.js` on a branch and
assert the PR goes red with `web tests fail`.

**OPS-10 (P1). No unit file and no Caddyfile are in the repo, and the unit carries
load-bearing config.**
`git ls-files` matches no `*.service`, `*.timer`, `deploy/` or Caddyfile. The one
web unit is named once (`web/README.md:23`) and its body appears nowhere; the
share-sync unit is prose in a report
(`docs/orchestration/reports/pkg-p4-web-truth-pass.md:105-137`, "not added to the
repo"). Meanwhile `ROOSTR_WEB_HOST=0.0.0.0` is mandatory (README `:24`) while the
code default is `127.0.0.1` (`web/server.js:24`), so a lost env line silently
turns Caddy's target into a closed loopback port.

Consequence: a second box, or a unit recovery after a bad edit, is done from
memory. Nothing can be diffed or code-reviewed.

Fix: commit `deploy/roostr-web.service`, the timer units and a `deploy/Caddyfile.d/roostr.caddy`,
with secrets left in the external env file; default the host to `0.0.0.0`
explicitly in the unit.

Check: `git ls-files 'deploy/*'` is non-empty and a fresh box is built from the
repo plus the env file only.

### P2

**OPS-11 (P2). Health lies, and a 500 has no correlating line.**
`queued: 0` is a literal (`web/server.js:982`) although the contract lists
`queued` (`public-routing-contract.md:71`), and `health()` is `select 1`
(`:469-471`) so it is green with v3/v5 missing. The catch-all logs a stack
(`:1300-1301`) and answers `{ error: 'internal error' }` with no request id, and no
access log exists at all. Fix: return `schema`, `fold`, `mail` and real queue
depth; log one JSON line per request with an id echoed in the 500. Check: an
induced 500 returns an id that greps to exactly one log line.

**OPS-12 (P2). Expired sessions, magic tokens and email-request rows are never
swept.**
The only session delete is logout (`web/server.js:552`); `magic_tokens` is
marked used and kept (`:506-514`); `email_requests` is insert-only (`:497-499`).
The retention job covers contributions only (`web/lib/retention.js:3-9`). The
`*_expires_idx` indexes exist for a sweep that never runs. Fix: one daily
`delete ... where expires_at < now()` plus `email_requests where requested_at <
now() - 1 day` in the same job. Check: seed an expired session and token, run
the job, assert both gone.

**OPS-13 (P2). The web server trusts the first `X-Forwarded-For` hop; the dashboard
gets this right.**
`clientIp` takes `xff.split(',')[0]` with no loopback check
(`web/server.js:1314-1318`). Caddy appends, so element 0 is whatever the caller
sent. `dashboard/src/app.js:67-77` only trusts XFF when the peer is loopback and
takes the *last* element. The web rate limit this feeds is the five-per-hour
email cap (`web/lib/auth.js:61-62`). Fix: copy the dashboard's
`getClientIp` into `web/lib`, keep the last hop. Check: `POST /api/auth/email`
10 times with rotating `X-Forwarded-For` against one address and assert the
sixth is silently throttled.

**OPS-14 (P2). An over-cap body returns 400, not 413, and keeps reading.**
`readBody` stops pushing chunks once `size > MAX_BODY_BYTES`
(`web/server.js:94`) but never pauses or destroys the stream, so the buffer is a
truncated prefix. `JSON.parse` then fails and the caller answers
`400 body must be JSON` (`:110-112`); the 413 at `:107` is only reachable for
the small `readJson` cap. Fix: `req.pause()`/`req.destroy()` on the cross, and
keep a byte counter that returns 413. Check: POST 80 KB of valid JSON to
`/api/contribute` and assert 413.

**OPS-15 (P2). The dashboard audit log is append-only and fully re-read per poll.**
`fs.appendFileSync` with no rotation (`dashboard/src/audit.js:28`), and
`readRecent` does `readFileSync` of the whole file to take 20 lines (`:45`),
served from `/agents/api/audit` (`dashboard/src/app.js:809`). Fix: reuse
`src/rotate.js` or a size cap, and tail-read from the end. Check: 10k entries,
assert one audit poll reads a bounded byte count and a `.1` archive appears.

**OPS-16 (P2). Status transitions are hardcoded to the legacy directory and ignore
`ROOSTR_TRANSITIONS`.**
`transitionsPath` is `process.env.CREW_BOARD_TRANSITIONS ||
path.join(os.homedir(), '.crew-board', 'transitions.jsonl')`
(`scripts/status-event.js:16`). Every other store resolves through
`state-dir.resolvePath`, `transitions.jsonl` is in the migration list
(`src/state-dir.js:21`), and `docs/reference.md:507` documents
`~/.roostr/transitions.jsonl` with `ROOSTR_TRANSITIONS`. Analytics reads the
same wrong path (`src/analytics.js:390`), so it is self-consistent but every
other tool and the backup story is not. Fix: resolve through
`stateDir.resolvePath('transitions.jsonl', [...])`. Check:
`HERDR_PLUGIN_EVENT_JSON='{"data":{"pane_id":"w1:p1","agent_status":"working"}}'
ROOSTR_TRANSITIONS=/tmp/t.jsonl node scripts/status-event.js` writes
`/tmp/t.jsonl`.

**OPS-17 (P2). Account deletion is per key, has no operator tool, and cannot reach
folded rows.**
`requestDelete` inserts `delete_requests (key_id)` for every key the user
claimed (`web/server.js:644-658`). On a shared install one person deleting
queues the whole key for deletion, taking everyone's rows. There is no operator
command anywhere (`grep delete_requests` finds only `schema.sql` and
`server.js`), and a completed delete cascades `contributions` but leaves the
already-folded counters of that key in the leaderboard forever. The UI promises
the request is handled (`web/lib/user.js:70-80`). Fix: queue per user+key,
commit a small `roostr web delete-request` operator command, and state in the
contract that folded history survives deletion. Check: two users on one key,
one deletes, assert the other still sees their rows.

**OPS-18 (P2). `docker restart caddy` bounces every site on the box.**
`web/README.md:28` says "validate then `docker restart caddy`" but names no
validation command, and `admin off` (same line) rules out `caddy reload`. A
syntax error in the roostr fragment takes down every other virtual host on that
container with no rollback. Fix: `caddy validate --config` in CI or the deploy
step, then `docker exec caddy caddy reload` with the admin endpoint enabled on a
unix socket. Check: `caddy validate` on a deliberately broken fragment returns
non-zero and the running Caddy is untouched.

**OPS-19 (P2). Two smaller safety gaps on the serving path.**
No `Strict-Transport-Security` in the header set (`web/server.js:29-45`, applied
at `:40-45`), so the first plaintext hit is downgradable. And
`Cache-Control: public, max-age=300` is served for unhashed `style.css`/
`model.css`/`user/*.js` (`:81-87`), so a deploy serves mixed old and new assets
for five minutes. Fix: add `max-age=31536000; includeSubDomains` for HSTS and
either hash asset URLs or drop the public max-age. Check: response headers
contain STS; a deploy changes `model.css` and a fresh load is the new bytes.

**OPS-20 (P2). Graceful shutdown has no deadline, and retention depends on the web
process being up.**
`stop()` clears the timer and calls `server.close` then `pool.end`
(`web/server.js:1371-1373`) with no timer, so a wedged request makes the unit
sit out its stop timeout and get SIGKILLed mid-fold. The fold only ever runs
inside this process (`:1352-1369`), so a stopped service grows
`contributions` indefinitely and the fold age is not exposed anywhere. Fix: arm
a 10s `setTimeout(... process.exit(0))` after `pool.end()`, and expose
`last_fold_at` in `/api/healthz` with a stale warning. Check: hold a request
open, send SIGTERM, assert exit inside 10s; stop the service a day and assert
healthz reports a stale fold.

## Strengths that must not regress

1. Ingest is bounded on every axis that matters: 64 KB cap, five-minute
   timestamp tolerance, pre-2000 and future rejection, idempotent `(key_id, id)`
   dedupe, per-key daily cap (`web/lib/ingest.js`, `web/lib/caps.js`).
2. The fold is one transaction with a real rollback and a durable 24h guard
   (`web/lib/retention.js:104-133`, `begin` at `:108`, `:31-36`); the empty case
   still commits and records the attempt.
3. State writes are crash safe: temp plus rename with a `.bak` fallback and an
   `O_EXCL` lock with stale-pid reclaim (`src/state.js`); backup versions are
   pruned to four (`src/backup.js:21`).
4. Every Herdr call goes through one `execFile` wrapper with timeouts and an
   availability gate (`src/viewers/herdr.js`), so a stopped Herdr cannot wedge a
   render.

## The single worst thing

**OPS-01: the public database has no backup, and the fold deletes the rows that
would let anyone rebuild it.** Everything else here costs an afternoon. This one
is unrecoverable unless the container volume happens to survive, and it is
unrecoverable *by design* after 730 days.

One check proves the fix: run the OPS-01 drill end to end (dump, drop
`contributions` and `model_folds`, restore) and assert the combined run count
matches and `/leaderboard` returns 200.

## Unknowns

- Whether any Postgres-level backup, WAL archive or volume snapshot exists
  outside this repo. If it does, OPS-01 drops to P1 but does not clear, because
  no restore path is documented.
- The real `roostr-web.service` body: `Restart=`, `User=`, `TimeoutStopSec`,
  `ROOSTR_WEB_HOST` and whether `ROOSTR_WEB_SESSION_SECRET` survives a restart.
- Whether the 8970 firewall rule is persisted on the box, and whether
  `loginctl enable-linger` is set for the service user.
- Whether `BREVO_API_KEY` is actually present in the deployed env file.
- Free space on the box, and the current row counts of `contributions`,
  `email_requests`, `sessions` and `dashboard audit.jsonl`. Growth findings are
  structural, not measured.
- Caddyfile contents beyond `admin off` and one proxy line.

# Panel review — data correctness and provenance

Judge focus: aggregation, intervals, folds, de-duplication, provenance, scoping.
Read-only: no code edited, no service restarted. `docs/orchestration/reviews/judge-data.md`
does not exist, so this is a fresh score. `web` tests run green (144/144) before scoring.

Verdict: **fail — 1.55**. Rates are exact and null costs are handled, but one
published metric is silently biased and used as a rank key, and the fold can
delete uncounted rows. Folds are also invisible to every reader except the
leaderboard, so two public surfaces disagree about the same model.

## Aggregate

| Dimension | Score | Anchor reason |
|---|---|---|
| Data correctness (25%) | **1** | Two P0: cost/pass divides a partial-cost numerator by a full-run denominator and then drives order (`leaderboard.js:104,116`), and a fold can delete a row committed mid-transaction without counting it (`retention.js:118-119`). P0 caps at 1. Rates, clamping and fold addition are otherwise exact. |
| Security and privacy (20%) | **1** | Private rows are excluded in one place — the view (`schema-v5.sql:33`) — and the read paths that bypass it re-filter (`server.js:328,340,350`). Cookie flags are complete (`session.js:65-69`). One P0 caps it: a token labelled `hermita` with no role passes the legacy branch and acts as resident operator (`src/approvals.js:305-306`, reached from `bin/roostr:129`); the label is operator-chosen, so the role check can be skipped by naming. |
| Reliability and ops (20%) | **2** | Fold failure is caught and logged without killing the server (`retention.js:146-148`, `server.js:1358-1362`); health returns 503 on a down DB. Still fragile: the fold runs unbounded on `contributions` with no statement timeout, and the firewall rule that carries the site is not persisted (`web/README.md:26-27`). |
| UX and accessibility (15%) | **2** | Card mode exists with `data-label` reconstruction and a hidden thead (`public/style.css:297-360`), tables carry captions. No skip link and no `:focus-visible` rule anywhere in `public/style.css` or `lib/render*.js`. |
| Verification quality (10%) | **2** | Good pure-function coverage, including the fold/live property test, but **no test executes any SQL**. The retention fake dispatches on exact SQL strings and reimplements the arithmetic (`test/retention.test.js:46-84,120-137`), so a broken view or `group by` passes. |
| Clarity and docs (10%) | **2** | README documents deployment and migration order but defines no public metric. Neither legend defines cost, cost coverage or the interval (`render.js:101-111`, `render-model.js:237-246`). |

Weighted: 0.25 + 0.20 + 0.40 + 0.30 + 0.20 + 0.20 = **1.55**.

## Findings

### P0

**1. Cost/pass is biased low whenever cost coverage is partial, and it decides rank.**
`web/lib/leaderboard.js:104` — `costPerPass: firstTryPass && costRuns ? round(totalCost / firstTryPass, 6) : null`.
`totalCost` covers only `cost_runs`; `firstTryPass` covers every run. `web/lib/patterns.js:110`
has the same line. Cost is optional at ingest (`ingest.js:213`), so mixed coverage is the
normal state — the analysis itself says old rows stay `n/a` (item 7). Consequence: the
column understates, the correct `avgCostUsd` is computed and never rendered
(`leaderboard.js:103`), and the understated value is the second sort key
(`leaderboard.js:116-118`, `patterns.js:122-124`) and a published sentence
(`patterns.js:282-285`). Measured:

```
A: 100 runs, 50 first-try, cost on 10 runs totalling $0.30 -> shown $0.006
B: 100 runs, 50 first-try, cost on all 100 totalling $2.00 -> shown $0.040
honest A = 0.30 / 5 = $0.060  ->  A ranks #1 though it is dearer than B
```

Fix: carry `cost_first_try_pass` in both aggregates and divide by that; or scale the sum
by `runs / cost_runs` before dividing. Render `costRuns/runs` beside it.
Check: the fixture above must order `B, A` and A's value must equal
`totalCost / first_try_pass_among_costed`.

**2. A fold can delete a run it did not count.**
`web/lib/retention.js:109-120`. The transaction is READ COMMITTED: `COUNT_SQL` and
`FOLD_SQL` each take their own snapshot, `DELETE_SQL:119` takes a newer one. A run
committed into `contributions` after the `FOLD_SQL` snapshot but before the delete
(`server.js:386-414`) matches `at < cutoff` and is deleted uncounted — absent from live
and from `model_folds`, and its id, hash and tokens are unrecoverable. Backdated ingest
is allowed (`ingest.js:162-176` accepts any past time), so this is reachable. The comment
at `retention.js:98-102` claims a half fold "can never drop rows without counting them";
it can.
Fix: one statement — `with old as (delete ... returning *) insert into model_folds select ... from old group by ...` — or REPEATABLE READ plus a `created_at < tx_start` bound, or `for update` on the matching rows.
Check: in `test/retention.test.js`, insert a row between the `FOLD_SQL` and `DELETE_SQL`
calls and assert `runs(live) + runs(folds)` still equals the pre-fold count.

### P1

**3. Fold rows reach the leaderboard and nothing else, so public pages disagree.**
`web/server.js:279` (`MODEL_PATTERN_SQL` reads `public_contributions` only), `436-439`,
`570-604`, `625-634`; rows are deleted from `contributions` at `retention.js:87-88`.
A model's page silently reports fewer runs than its own leaderboard row; once every row
for a model is older than the window the page returns null and 404s
(`model-page.js:272`) while the leaderboard still links to it (`server.js:673`). The same
split runs through user totals, breakdown and export. Three different numbers for one
model on one site.
Fix: union `model_folds` into the model totals and 404 only when both sides are empty;
make user totals/export read live plus folds.
Check: fold fixture, then assert `/m/<tool>/<model>` is 200 and its `totals.runs` equals
the leaderboard row's `runs`.

**4. The leaderboard ranks by raw pass rate; the model page ranks by Wilson lower bound.**
`leaderboard.js:115` versus `patterns.js:121`. `model-page.js:4-6` claims the page
"agrees with `/api/patterns`", which is true of those two and false of the leaderboard.
Measured: A 20/20 has wilsonLow 0.8389, B 190/200 has 0.9104.
`rank` orders `[A, B]`; `rankBuckets` orders `[B, A]`. Same rows, opposite headline order.
Fix: rank with `wilsonLow` as `compareBuckets` does and keep pass rate as a display column.
Check: one fixture asserted through both functions must produce the same order.

**5. The export is silently a subset after a fold.**
`web/server.js:1166-1175` builds the export from `listContributions` (`625-634`), which
reads `contributions`; folds delete from it (`retention.js:87-88`). Nothing in the shape
(`user.js:35-56`) says a row was folded. Analysis item 13 says folded rows "appear only as
aggregate"; in code they do not appear at all. After 24 months a portability export
returns less than the user shared and gives no signal.
Fix: add a `folded` block carrying per-triple aggregate rows and the `folded_through`
boundary, plus a note that per-run detail predates it.
Check: export after a fold must contain the folded totals and account for every pre-fold run.

**6. Token provenance is accepted, stored, then dropped.**
`ingest.js:237-240` persists `tokens.provenance`; `user-board.js:62-73` reduces `tokens`
to a bare number and `render-user.js:169` prints only the number. There is no cost
provenance at all (`schema.sql:62` is a bare jsonb; no cost-source column). So no surface
can say whether a figure is measured or estimated, which is the point of the field.
Fix: return the whole object from `tokensFrom` and render a source tag; add a
`cost_source` alongside `cost_usd`.
Check: a row with `provenance: "measured"` renders that tag; a row without it renders
`unknown`, not blank.

### P2

- **Provisional label ignores the filter.** `render.js:172` and `143-145` hardcode
  `DEFAULT_MIN_RUNS` while `minRuns` is caller-controlled (`leaderboard.js:150-153`).
  With `minRuns=50`, 30-run rows render under "Provisional (under 20 runs)". Fix: use
  `filters.minRuns`. Check: render with `minRuns=50` asserts "under 50 runs".
- **Cost/pass is never defined.** The legend (`render.js:101-111`, `render-model.js:237-246`)
  explains first-try, provisional, signed share and anomalies but not cost, its coverage,
  or the interval. Fix: define cost/pass and show `costRuns/runs`.
- **Fold-only values vanish from the filters.** `server.js:459-468` lists options from
  `public_contributions`, so a tool or effort that exists only in folds cannot be selected
  even though its row still renders.
- **Stale GitHub logins persist forever.** `retention.js:55-63` and `78-81` snapshot and
  union logins; a rename shows the old handle beside the new one with no expiry.
- **"Last run" can be tomorrow.** `ingest.js:172-176` allows +24h and `render.js:34-38`
  prints whatever is stored.
- **PASS counts include rework passes.** `model-page.js:88-90` counts `outcome='pass'`
  beside a first-try rate, so PASS − FAIL − BLOCKED does not match the rate shown
  (`render-model.js:253-257`). Raw counts, but the legend only covers first-try.
- **The SQL contract is never executed.** `test/retention.test.js:120-137` matches exact
  SQL strings and `foldIn` (46-84) reimplements the fold in JS; no test runs
  `AGGREGATE_SQL`, `FOLD_SQL` or `MODEL_PATTERN_SQL` against Postgres. A mistyped view or
  group-by ships green.

## Strengths — do not regress

1. **Fold arithmetic is additive and property-tested.** `combineWithFolds` merges before
   any ratio (`leaderboard.js:77-84`), each counter is clamped (`88-94`), and
   `test/retention.test.js:221-245` asserts the combined result equals the never-folded
   result across counts, rate, cost, verified share and logins.
2. **Absent cost cannot read as $0.** The SQL counts priced rows separately
   (`server.js:140`), both builders gate on `costRuns` (`leaderboard.js:103-104`), and the
   formatter emits `n/a` (`render.js:31`).
3. **Privacy scoping is single-sourced.** `public_contributions` filters
   `where not c.private` (`schema-v5.sql:33`), folds skip private rows on count, insert and
   delete (`retention.js:39,69,88`), and the paths that bypass the view re-filter.

## Worst thing

Finding 1. It is the only metric that is wrong while looking authoritative, it sits on
every row of a public comparison, it decides order silently, and nothing on the page
hints that the denominator and the numerator cover different run sets.
The one check that proves a fix: the 100-run fixture where cost is present on 10 runs —
it must render `totalCost / passesAmongCosted` and rank the fully-priced row first.

## Unknowns

- **Live cost coverage is unknown.** No database was reachable from this sandbox. If every
  production row carries a cost, finding 1 is latent rather than live — the code path is
  still wrong.
- **Whether a fold has run in production, and how many rows a user export has already
  lost.** Needs a `select count(*), sum(runs) from model_folds` and a `last_fold_at` read.
- **Real Postgres behaviour of the views and `group by`.** Unverified: no statement was
  executed. The 144 green tests say nothing about SQL validity.
- **Deployed firewall and Caddy state** (`web/README.md:26-27`) — not in the repo.
- **Whether the ingest race in finding 2 is reachable in production** depends on clock
  skew and backdated client `at`; the mechanism is certain, the frequency is not.

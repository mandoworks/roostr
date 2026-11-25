# Judge review — data correctness

**Verdict:** the public aggregation layer is thoughtfully built (Wilson intervals, provisional split, transactional fold, HMAC-only ingest) but three defensible-looking shortcuts make the headline numbers wrong: usage samples are summed as if they were deltas, analytics redefines the metric the whole product is named after, and "no cost data" renders as a public `$0.0000` that wins the cost tiebreak and is narrated as "cheapest". Aggregation is sound in shape and wrong in arithmetic.

Read-only pass: `src/analytics.js`, `src/model-stats.js`, `src/ledger.js`, `src/summary.js`, `src/arena.js`, `src/pricing.js`, `src/burn.js`, `src/report.js`, `src/tokscale.js`, `src/board/*`, `web/lib/*`, `web/server.js`, `web/schema*.sql`, `docs/reference.md`, `docs/leaderboards-design.md`. Numbers below marked **repro** were produced with `node -e` against the real modules.

## Scores

| Dimension | Score | Anchor reason |
|---|---|---|
| Data correctness | **1** | Three P0s (inflated cost/tokens, wrong headline metric, public `$0.0000`); aggregation shape is otherwise good. P0 caps at 1. |
| Security and privacy | 3 | Signature envelope, timing-safe compare, `not private` views are solid; `private` coercion and provenance gaps are P2 (see F18, F19). |
| Reliability and ops | 2 | Fold delete window (F10), burn history drop (F17) — both recoverable but silent. |
| UX and accessibility | 3 | Interval and provisional UX is genuinely good; rank base is inconsistent between surfaces (F16). |
| Verification quality | 2 | Tests assert per-sample summation (the bug) and use a serial fake DB, so the fold race is invisible (F10, see F1). |
| Clarity and docs | 2 | Docs state the correct first-try definition and `--effort max`, and the code contradicts both. |

Aggregate ≈ **2.10** (25/20/20/15/10/10 weights). Below the 2.5 bar.

## P0

### F1. Usage samples are cumulative, but analytics sums them
`src/analytics.js:107-114` (`m.tokens += s.tokens; … m.costSum += s.cost`), `:171-176`, `:325-331`; writer side `src/report.js:281-296` and `src/board/collect.js:262-282`.

Every sample is a **session so far** value: `report --tokens` is documented as "total tokens in the session" and `--cost` as "cost so far" (`docs/reference.md:15`, `src/report.js:285-296` copies `next.tokens`/`next.cost`, carried forward). `writeReport` appends one sample per statusline tick and `collect.js` appends one per `SCREEN_TTL_MS` for screened panes, unconditionally. Summing them counts the same tokens once per tick.

**Repro:** five snapshots of a session that actually reached 5 000 tokens / $2.00 report `tokens: 15000, cost: 6` — 3x; a full 8h session refreshing every 10 s is ~1 440x the true total.

**Consequence:** every token and dollar figure in `--by model`, `--by pane`, `--by batch`, and `subagent_token_share_pct` is inflated by the tick count. `analytics --share` feeds these into `arena.formatShareCard` (`src/analytics.js:592-594`), so the **shared card's `$/pass` is a public wrong number**, and it is the number used for cost attribution.

**Fix:** make the series additive at the writer, keeping the current column names: store both `tokens`/`cost` (cumulative, compat) and `d_tokens`/`d_cost` deltas computed against the previous sample for that pane, marking `cumulative: true`. In analysis, group by `(pane)` inside the window, take the last sample as the baseline and sum `d_*` for the rest; fall back to "subtract previous sample per pane, count a decrease (session reset) as a fresh baseline". Do the same in `analyzeBatchTimeline`.

**Check that proves it:** a test that appends samples 1000/2000/3000 tokens and 0.10/0.20/0.30 USD for one pane and asserts `tokens === 3000`, `cost === 0.30` — it fails today with `6000`/`0.60`.

### F2. `first_try_pass_rate` means pass-without-rework everywhere except analytics
`src/analytics.js:126,133` and `:188-190,211` compute `pass / count`, where `ledger` `outcome: 'pass'` does **not** imply zero rework (`src/ledger.js:122-130` stores `rework` independently). `src/model-stats.js:101` uses `outcome === 'pass' && rework === 0`; `src/summary.js:39-41` likewise; the public SQL uses `outcome = 'pass' and rework = 0` (`web/server.js:138`). `docs/reference.md:490` publishes the correct definition.

**Repro:** one ledger row `{outcome:'pass', rework:3}` with one sample → analytics `first_try_pass_rate: 100`, model-stats `passRate: 0, firstTryPass: 0`. And `analytics --share` prints `50%` for two rows that both had rework:

```
rank  model   effort  runs  pass%   $/pass
1     m       -       2     50%     $1.0000   <- true first-try rate is 0%
```

**Consequence:** the one metric the project is defined by is over-stated on the surface that emits the public card, and the two numbers cannot be reconciled by a reader. Any comparison of the analytics view against the model-stats view (or the leaderboard) silently disagrees.

**Fix:** add `if (e.outcome === 'pass' && Number.isFinite(e.rework) && e.rework > 0) st.reworked++` to `analyzeByModel`/`analyzeByPane` and compute `firstTryPass / count` from `pass - reworked`; better, share one `isFirstTry(outcome, rework)` helper from `src/ledger.js` and use it in analytics, model-stats, summary and arena so the definition has one home.

**Check that proves it:** table-driven test with `(pass,0) (pass,1) (fail,0)` → all four modules report `33.3`, not `66.7`.

### F3. Missing cost data renders as `$0.0000` and wins the ranking tiebreak
`web/lib/patterns.js:110` — `costPerPass: firstTryPass ? round(totalCost / firstTryPass, 6) : null`. It guards `firstTryPass`, not `costRuns`, so with `cost_runs = 0` the coalesced `total_cost_usd` of `0` divides into a real `0`. Compare `web/lib/leaderboard.js:104`, which correctly requires both. `web/lib/render.js:30-32` prints null as `n/a` but `0` as `$0.0000`.

The same line also mixes denominators: total cost over `cost_runs` rows divided by `firstTryPass` over **all** `runs`, so a bucket with 1 of 10 runs costed reports one tenth of its true per-pass cost and is flagged as neither cheap nor partial.

**Repro:** two 30-run, 10-pass buckets, one with `cost_runs: 0`, one at $0.30/pass:

```
rank order: m:0 | m2:0.3
insight: '… has the highest Wilson lower bound: …; it is also the cheapest sufficient bucket.'
```

**Consequence:** a wrong public dollar figure, a wrong "cheapest" sentence in the insight list (`patterns.js:265-267,279-289`), and a wrong sort order whenever pass rates tie (`patterns.js:122-123`). Model page and `/api/patterns` both serve it.

**Fix:** `costPerPass: firstTryPass && costRuns ? … : null`, and carry a `costCoverage = costRuns / runs` so the UI can mark rows under some threshold (say < 0.5) as partial instead of authoritative. In `compareBuckets`, sort null `costPerPass` after non-null (already the `Infinity` path) and break ties by `costCoverage` before `runs`.

**Check that proves it:** extend `web/test/patterns.test.js:70` ("a zero-pass bucket has no cost per pass") with a **zero-cost-runs** case and assert `costPerPass === null` plus `rankBuckets` ordering puts the real $0.30 bucket first.

## P1

### F4. Price lookup never matches the model IDs in use, so cost is silently `null`
`src/pricing.js:73-94`. `normalize()` (`:30`) strips only `[\s_-]`, so `:` and any tag survive; `rateFor('deepseek-v4.1-flash-uncensored-fast:free')` and the provider-prefixed form both return `null`, while the bare name resolves.

**Repro:** `rateFor('…-fast:free') -> null`, `rateFor('…-fast') -> {input:0.45,output:1.8}`.

**Consequence:** every `:free`, `:beta`, `:latest` or otherwise tagged model — including the two IDs this panel runs on — gets no estimate, so analytics cost is `?` (`analytics.js:63-69`) and cost ranking degenerates to the F3 case. Nothing marks it as "unpriceable, not free".

**Fix:** strip a trailing `:tag` and a trailing version suffix in `normalize`, and try the longest `DEFAULT_RATES` key that *prefixes* the normalized id (so `-fast:free` resolves via `-fast`). Record `rate.viaAlias` and surface it so an alias hit is visibly approximate.

**Check that proves it:** `rateFor('explabs/deepseek-v4.1-flash-uncensored-fast:free')` deep-equals the bare-name rate, and `estimate()` for it returns `isEstimate`-able cost > 0.

### F5. `ledger.spawn` rejects `max`/`xhigh`, and a dispatch swallows the failure
`src/ledger.js:20` keeps `EFFORTS = ['low','medium','high']` while `src/config.js:13`, `src/advisor.js:15`, `src/report.js:24`, `src/tasks.js:90` and `docs/reference.md:17` all accept `xhigh`/`max`.

**Repro:** `spawn({effort:'max'})` → `unknown effort: max`; same for `xhigh`.

**Consequence:** `tasks.dispatch` passes the task's effort straight in (`src/tasks.js:447`) inside `try { … } catch { /* never fails a live dispatch */ }` (`:440-453`), so any `max`/`xhigh` task is executed but **records no ledger row at all** — invisible to model-stats, summary, arena and the leaderboard. That is permanent evidence loss on the highest-effort work.

**Fix:** import the effort list from `config.EFFORTS` in `ledger.js` (single source), map aliases through the same table `report.js` uses, and make the dispatch `catch` log a warning instead of staying silent.

**Check that proves it:** a test that spawns `--effort max` and `--effort xhigh`, then asserts two ledger lines and that `model-stats.buildStats` sees effort `max`/`xhigh`.

### F6. `summary` relabels `max`/`xhigh` twice, in two different ways
`src/summary.js:21` (`EFFORTS` = low/medium/high) then `:89-91` `effortOf()` coerces anything else to **`medium`** for plugin rows, while `:128` coerces the same field to **`unknown`** for global rows.

**Repro:** one plugin `max` row and one global `max` row produce buckets `medium` and `unknown`, and no `max` bucket ever exists (`by_effort` keys: low, medium, high, unknown).

**Consequence:** `max` merges into `medium` for the common path, so effort sweet-spot analysis sees two tiers fewer than reality; the same effort appears in two buckets depending on input schema. `model-stats.rowsFromSummary` (`:164-216`) then propagates the merged labels into the models screen.

**Fix:** one `canonicalEffort()` in `src/config.js` implementing the locked contract `low|medium|high|max`, `xhigh → max`, unknown stays `unknown` (`docs/leaderboards-design.md:72,123`), used by summary, model-stats, ingest and the web filters.

**Check that proves it:** `summary` on a `max` plugin row and a `max` global row yields exactly one `max` bucket with `count: 2`.

### F7. Undated records are counted in every window, including `--today`
`src/analytics.js:375` (`if (norm.at !== null && norm.at < cutoff)`), `:385`, `:395`; `src/summary.js:209`.

A sample, ledger row or transition whose `at` is missing or unparseable (`parseIso` returns `null`) passes the filter instead of failing it, so it lands in 30-day, 7-day and `--today` views alike.

**Repro:** an undated sample is returned by an `--today` query.

**Consequence:** "today's spend" includes all history that lacks a timestamp; two windows cannot be subtracted and the same row is billed twice by anyone summing reports.

**Fix:** treat unparseable `at` as excluded for windowed queries and count it once in a `skipped_no_at` field so it is visible rather than silent.

**Check that proves it:** a `--today` query over one dated-yesterday and one undated sample returns only the dated one, with `skipped_no_at: 1`.

### F8. The by-model view drops models that have outcome evidence but no usage sample
`src/analytics.js:86-151`: the result map is built *from `samples`* (`:89-115`), then ledger stats are looked up per model (`:132`). `analyzeByModel([], [{model:'y'}])` returns `[]`.

**Consequence:** the exact case that matters — tokens taken from screen scraping while the ledger has clean outcome rows — hides the model and its pass rate entirely. A model can have 200 pass/fail attempts and be absent from the one view that claims to attribute cost and outcome by model.

**Fix:** seed the map from `new Set([...samples.map(s=>s.model||'unknown'), ...ledgerEntries.map(e=>e.model||'unknown')])` and let samples be the optional half.

**Check that proves it:** `analyzeByModel([], [{model:'y',outcome:'pass',rework:0}])` returns one row with `runs: 1, samples: 0, tokens: null`.

### F9. The batch timeline can never find an outcome, and matches task ids by substring
`src/analytics.js:290-295`. The match is `e.task === taskId || (e.task && e.task.includes(taskId))`, and the outcome branch requires `e.task` — but `ledger.outcome()` writes no `task` field (`src/ledger.js:124-133`). Global single-line rows carry no `event` either, so both branches miss them.

The substring half also misattributes: task id `1` matches a spawn whose text is `task 10`.

**Repro:** two spawns (`task 10`, `task 1`) plus one outcome → task `1` resolves to pane `w1:p10`, `status: "pending"`, `cost: null`, `duration_ms: null`.

**Consequence:** documentation says the view correlates "spawn events, outcome events" (`docs/reference.md:529`), but every row is permanently pending with no duration or cost, and panes can point at the wrong task — so its token/cost window (`:320-332`) is computed over the wrong pane.

**Fix:** join on `runId` (`spawn.runId → outcome.runId`) and secondarily on `paneId` — dispatch already sets `pane` to the task id (`src/tasks.js:442`) — and keep the substring match only as a last resort with longest-id precedence.

**Check that proves it:** fixture from the repro above must yield `status: "pass"`, `cost: 7`, `duration_ms: 5000`, pane `w1:p1` for task `1`.

### F10. The fold can delete rows it never counted
`web/lib/retention.js:109-120`: `COUNT_SQL`, then `FOLD_SQL`, then `DELETE_SQL`, each a separate statement in a `read committed` transaction. A row inserted between the fold insert and the delete with `at < cutoff` (a backdated upload; ingest allows ±300 s skew, `web/lib/ingest.js:7`, and +24 h future slack at `:9-10`) exists at delete time and matches `DELETE_SQL` (`:87-88`) but was not in the `FOLD_SQL` snapshot (`:69`), so it is deleted without ever being aggregated.

The suite cannot catch it: `foldOnce` tests drive a serial fake DB (`web/test/retention.test.js:221-248`), so nothing inserts mid-transaction.

**Consequence:** silent, permanent loss of a contributing row from both the live table and the folds — the one thing the transaction is documented to prevent (`retention.js:98-102`).

**Fix:** give the delete the same bounded window, e.g. capture `cutoff` from the fold statement and `delete … where at < $1 and not private and ctl.folded_through is null`, or simpler: `select id` alongside the aggregate and delete by `id = any($ids)`. Raising isolation to `repeatable read` alone is not sufficient, because the delete must be limited to the same snapshot's rows.

**Check that proves it:** fake DB that inserts a backdated row when `FOLD_SQL` runs; after `foldOnce`, `live + folds` must still equal the original row count.

### F11. Folded rows vanish from the owner's own dashboard and export
`web/server.js:573-601` (`userTotals`, `userBreakdown`), `:624-634` (`listContributions`), export at `:1169-1174` — all read `contributions` only. Retention deletes from `contributions` (`retention.js:88`) and `model_folds` has no `key_id` (`web/schema-v3.sql:22-35`), so the user cannot see or re-export anything past the window. The page advertises "Export JSON" as the portability path (`web/server.js:814`), and the module header claims every query is properly scoped (`web/lib/user-board.js:3-6`) — scoping is intact, completeness is not.

Also `setContributionPrivate` (`web/server.js:635-642`) is a no-op for a folded row: there is no row to update, so unpublishing an old run leaves it counted publicly.

**Consequence:** a user's own spend, pass rate and export silently lose history that the public board still counts; "make private" stops working with age, which is a privacy-relevant surprise.

**Fix:** add `key_id` to the fold grouping (or a `user_folds` table keyed by `key_id, tool, model, effort`) so the owner queries and export can union it; have `setContributionPrivate` write a tombstone (`key_id, contribution_id, private`) that the aggregate honours.

**Check that proves it:** fold a keyed row, then assert `userTotals(user)` still counts it and `/api/user/export` still contains it.

### F12. Folded history is missing from patterns, model pages and filter options
`web/server.js:208` (`public_pattern_rows` = live rows only), `:264-311` (`MODEL_PATTERN_SQL` from `public_contributions`), `:460-463` (`filterOptions` distinct on live rows). Only the leaderboard unions folds (`:670-673`, `:921-926`).

**Consequence:** three concrete failures once the first row ages out: (a) the leaderboard lists a model, links to `/m/<tool>/<model>` (`:673`), and that page 404s because `patterns` is empty (`web/lib/model-page.js:272`); (b) the model page totals and the leaderboard's own row disagree for the same tuple; (c) an effort or tool that exists only in folds disappears from the filter dropdown while still being counted.

**Fix:** make the fold carry `kind` and `duration` percentiles (or keep a per-kind fold table), expose a `public_fold_rows` view, and union it inside `PATTERN_SQL`/`MODEL_PATTERN_SQL` and `filterOptions`.

**Check that proves it:** fold all rows for one model, then `GET /m/<tool>/<model>` returns 200 with the folded run count, and `filterOptions` still lists its tool/effort.

### F13. Hourly tokscale parsing drops ISO hours and overwrites same-hour rows
`src/tokscale.js:92` — `/\b(\d{2}):00$/` needs a word boundary before the digits, which does not exist in `2026-11-25T10:00` (`T` and `1` are both word characters). And `:95` assigns `hours[m[1]] = …` instead of accumulating, so a second row in the same hour replaces the first.

**Repro:** ISO input → `{}` (empty chart); two rows in hour 10 with 100 and 900 tokens → `{"10":{"tokens":900}}`, losing 100 tokens and $1.

**Consequence:** the hourly tokens chart is either empty or undercounted depending on tokscale's stamp format and on its row granularity being coarser than one row per hour — silently, since `parseHourly` returns `{}` rather than `null`, so the "no data" path is indistinguishable.

**Fix:** match `/(?:^|[T ])(\d{2}):00/` and accumulate with the existing `add()`-style helper (`:34-36`); add `reasoning` to the token sum to match `parse`'s `COUNTS`.

**Check that proves it:** `parseHourly` on both `2026-10-23 09:00` and `2026-11-25T10:00` forms returns the hours, and two rows in one hour sum.

### F14. The advisor promotes an effort on a single lucky run
`src/advisor.js:248-272`. The promotion loop accepts `entry.count > 0 && rate >= 80` (`:254`), while the demotion loop correctly demands `entry.count >= 5` (`:265`).

**Consequence:** one 1/1 low-effort run pins `recommendedEffort` to `low` for that whole task kind; the pin is then reported as `source: ledger` (`:243`) and shown as empirical. With a 100% ceiling on tiny samples this is the most likely single-row outcome (1/1 = 100%), so it is not an edge case.

**Fix:** require the same `MIN_COMMUNITY_RUNS` (5) for both directions, and prefer the lowest effort whose Wilson lower bound clears the threshold rather than the raw rate; import `MIN_COMMUNITY_RUNS` from `arena` instead of the literal `5` duplicated at `:184`.

**Check that proves it:** a kind with `by_effort.low = {count: 1, first_try_pass_rate: 100}` and `by_effort.medium = {count: 40, first_try_pass_rate: 85}` recommends `medium`.

### F15. The exported community summary dilutes average cost
`src/arena.js:338-343` — `avg_cost_usd: runs ? round(cost / runs, 4)` where `cost` is `costUsdSum` accumulated only from rows with a finite `cost` (`:151`), but the divisor is all `runs`. `costN` is never carried.

**Consequence:** an imported payload understates cost per run for every bucket with partial cost coverage, and that file is the advisor's community prior (`advisor.js:169-196`, `arena.js:294-311`). The buckets carry no cost-coverage field either, so the importing side cannot tell.

**Fix:** export `cost_n` and `avg_cost_per_pass_usd` (already computed correctly at `:168`), divide by `costN`, and keep `null` when `costN === 0` instead of `0`.

**Check that proves it:** a bucket with 10 runs and 2 costed runs totalling $1 exports `avg_cost_usd: 0.5` and `cost_n: 2`.

## P2

### F16. `rank` is 0-based in one public API and 1-based in the other
`web/lib/patterns.js:193-195` sets a zero-based index; `web/lib/leaderboard.js:132-134` sets `index + 1`. `web/lib/render-model.js:40` compensates with `+ 1`, `web/lib/render.js:82` does not. `/api/patterns` emits the raw 0-based value, so API consumers see a top row of `rank: 0` while `/api/leaderboard` says `1`. Fix: make both 1-based and drop the render compensation.

### F17. `burn.addSamples` discards history for any source absent from one pass
`src/burn.js:32-48` builds `out` only from the current `limits`, so keys not present (or with every `w.used == null`, `:38`) vanish from the rewritten file. **Repro:** two sources, then one pass with only one source → the other's samples are gone. Fix: start from the on-disk keys and prune only by `keep`/`resets`, not by presence.

### F18. `private` is coerced with `=== true` only
`web/lib/ingest.js:204`. `"private": true` or `"true"` from a JS-typed client silently publishes a row. Fix: accept `true` and the string `"true"`, reject other non-booleans with a field error.

### F19. Cost has no provenance on the public path, and effort is not canonicalized at ingest
`web/lib/ingest.js:194` validates `effort` as free text (32 chars) and `:213-219` stores `costUsd` with no `provenance` sibling, though `tokens` gets one (`:238-240`). By design, `docs/leaderboards-design.md:72,123` locks `xhigh → max` and warns this "can distort sweet-spot analysis", but no web code implements it (`grep -rn xhigh web/` → nothing). Consequence: `HIGH`, `high`, `xhigh`, `max` are four rows for the same tier, and a client-supplied guess or a rate-card estimate is indistinguishable from a billed figure while ranking is cost-sensitive. Fix: canonicalize effort on ingest through the F6 helper, and add `costProvenance` (`billed|estimated`) that the renderer shows as `~` for estimates, mirroring `src/analytics.js:459`.

### F20. "Signed share" is not about signing
`web/lib/render.js:94` and the legend at `:106`. `keys.verified` is set by `claimKey` (`web/server.js:617-620`) — i.e. a key *claimed by an account* — while every ingest is HMAC-signed regardless (`ingest.js:97-119`). Consequence: "signed share: 100%" with zero signatures involved; readers infer authentication strength. Fix: relabel to "Claimed share" (or "linked to an account") and keep `verified` as the column name.

### F21. Anomalies are counted but can never be excluded, and sub-second runs always trip
`web/lib/ingest.js:250-256` flags `duration < 1000` even though a fast run is normal at these model speeds, and no query filters `anomaly` (`web/server.js:139,224`, `patterns.js`). The legend admits it "still counts in the row" (`render-model.js:243`). Consequence: the anomaly column is decorative and insane outlier costs still move `avgCostUsd`. Fix: leave rows in the headline but publish a secondary `passRateExcludingAnomalies` (or exclude anomalies from cost means), and lower the duration floor or make it outcome-aware.

### F22. The two `minRuns` parsers disagree
`web/lib/patterns.js:334` clamps to `Math.max(MIN_SAMPLE, n)` while `web/lib/leaderboard.js:150-153` accepts `0`. Consequence: `?minRuns=5` shows 5-run rows on the leaderboard but the patterns view hides them, so the same filter string means two things. Fix: one shared parser.

### F23. Stale `summary.json` outranks live evidence in `model-stats`
`src/model-stats.js:316-320` falls back to `summary.json` whenever the ledger is empty, with no age check, although the document carries `generated_at` (`src/summary.js:303`) that is then discarded. Consequence: after a ledger rotation the models screen shows a months-old snapshot as current. Fix: ignore a fallback older than the ledger's rotation window and label the source with its age.

### F24. Minor aggregation defects in `model-stats` and `leaderboard`
`src/model-stats.js:344` gives configured-but-unrun tuples `effort: ''` while real rows use `'unknown'` (`:140`), splitting one tuple in two for grouping/sorting. `:123-126` keeps the *last* spawn per `runId` but the *first* outcome, so a duplicate `runId` pairs one run's metadata with another's result. `web/lib/leaderboard.js:108` calls `new Date(raw.last_at).toISOString()` unguarded, so one malformed fold timestamp throws instead of rendering. Fix: `'unknown'` for the empty effort, first-wins on spawns, and `Number.isFinite(Date.parse(...))` before `toISOString()`.

### F25. `subagent_token_share_pct` is ~always 100%
`src/analytics.js:423-424`: the pane regex `^(head-honcho|orchestrator|lead|la-jefa)` is tested against pane ids like `w1:p2` and never matches; the fallback needs a ledger `role` that starts with one of those words, but `ledger.spawn` defaults `role` to `'worker'` and the head-honcho template passes prose such as `"board core and CLI"` (`templates/agents/head-honcho.md:94`). Consequence: the "target ≥80%" line (`:446`) reads as met while measuring nothing. Fix: match role by a role enum, or classify by pane name prefix configured in the crew file.

### F26. The share card ranks 1-run buckets above 180-run ones
`src/arena.js:245-254` sorts by raw pass rate with no sample floor and ignores `MIN_COMMUNITY_RUNS` (`:23`), unlike the leaderboard's provisional split. Consequence: a curated public artifact can be topped by `1/1`. Fix: sort by Wilson lower bound (already available in `patterns.js`) and push `runs < MIN_COMMUNITY_RUNS` last.

## Strengths that should not regress

- **Wilson intervals and the provisional split** (`web/lib/patterns.js:47-60,189-201`) with per-bucket samples; the SQL windows prior/recent halves and the median in one pass (`web/server.js:210-232`) instead of a second query.
- **The fold is genuinely transactional** with a state row and a 24 h guard, and the live+fold arithmetic is proven equal to never having folded (`web/test/retention.test.js:221-248`) — the code is right, only the delete window is too wide (F10).
- **Ingest validation** clamps field lengths, envelope shape, cost range and a future slack, and signs with a timing-safe compare (`web/lib/ingest.js:114,180-246`); anomalies are stored, never dropped.

## The single worst thing

`src/analytics.js` sums per-tick **cumulative** usage snapshots (F1), so every token and dollar figure the CLI prints — and every `$/pass` on the shareable card it generates — is overstated by the number of statusline ticks, with no cap and no signal. It is the largest error on the surface the project uses to compare models, and it silently poisons the cost side of cost-per-pass.

## The one check that proves a fix

Append three samples for one pane — 1000/2000/3000 tokens and 0.10/0.20/0.30 USD — and assert `analyzeByModel` yields `tokens: 3000, cost: 0.3`; today the same fixture yields `6000`/`0.6`, so the test fails before the fix and passes after it.

## Unknowns

- Whether a real statusline writes one sample per second: the cadence lives in each agent's statusline script, not in this repo (only `MAX_AGE_MS` and `SCREEN_TTL_MS` bound it). The defect holds for any cadence above one; only the multiplier is unverified.
- `SCREEN_TTL_MS` was not read; the exact tick rate of screen-sourced samples is unknown, though the same double count applies.
- `model_folds` production row counts are unknown here, so the F11/F12 blast radius (how much history is already folded) could not be measured.
- The Postgres isolation level of the shared pool is not set in `web/server.js`; F10 assumes the default `read committed`.

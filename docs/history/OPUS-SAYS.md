> Historical: routing audit dated 2026-11-26 at `a920918`. Most findings were dispatched as
> the `pkg-*` packages in `docs/orchestration/reports/`; this file records the diagnosis,
> not current instructions. Live routing is in [../wiki/routing.md](../wiki/routing.md).

# OPUS-SAYS: routing audit before open-source launch

Scope: the model, effort, tool and skills routing loop in roostr (`main` at `a920918`), plus the live evidence in `~/.roostr/`. Audited 2026-11-26.

Decisions this report is built on (from the Q&A):

| Topic | Decision |
|---|---|
| Router output | tool + model + effort + ranked skills, with confidence and a short reason |
| Success label | verify passes AND the orchestrator merges (accept = pass, reject or rework = fail) |
| Cold start | config defaults first, then bandit-style exploration until evidence exists |
| Skills delivery | roostr injects only the chosen skills and records which were loaded and read |
| Launch CLIs | agy, claude, opencode, codex, kilo |
| Public sharing | off by default, opt-in, anonymized (no repo names, paths or prompts) |

---

## 1. Verdict

**The loop does not close yet.** Roostr records spawns and has a recommender, but the recommendation is mostly not applied, the outcomes are mostly not recorded, and the evidence on disk is mostly test pollution. We can't honestly say "roostr learns which model, effort and skills to use" until the P0s below ship.

What already works and is worth keeping:

- An append-only ledger with spawn and outcome events joined by `runId` ([ledger.js](src/ledger.js)).
- Per-task-kind config pins, fallbacks and a disabled-model list ([config.js](src/config.js), [model-stats.js](src/model-stats.js)).
- A deterministic skills index with hashes and byte budgets ([skills-index.js](src/skills-index.js)), skill pointers in the dispatch prompt and a read-compliance trail ([runner.js](src/runner.js#L596-L645)).
- The `owns` gate plus `verify.sh` as an objective check ([tasks.js](src/tasks.js#L681-L736)).
- The privacy intent: hashes rather than prompts in the share envelope.

---

## 2. What the live data says

From `~/.roostr/orchestration.jsonl` (868 lines, 2026-11-11 to 2026-11-26):

| Metric | Value | Meaning |
|---|---|---|
| spawn events | 797 | |
| of which test pollution (`mac-doc`) | **655 (82%)** | `test/t3remote.test.js` dispatch tests write to the real ledger on every `verify.sh` run |
| spawns with fixture skills `aaa`/`bbb` | 92 | same test leak |
| spawns with `model: null` | 242 | no model known, yet counted |
| spawns with a `tool` field | **0** | the tool is never recorded, so tool routing cannot learn |
| outcome events | 67 (8% of spawns) | outcomes are only written by hand (`roostr outcome`) |
| outcome split | 66 pass / 1 fail | no contrast, nothing to learn from |
| verify events | 4 | keyed by task id, never joined to a run |
| same model under two names | `deepseek-v4.1-flash-1017` and `explabs/deepseek-v4.1-flash-1017` | evidence splits across aliases |
| skills index | 14 skills indexed, **0 with tags** | skills-repo has ~67 skills; only `~/.roostr/skills` is a root |
| `config.skills` | absent, so `auto: false` | automatic skill routing is off |
| `config.share.mode` | `on` | violates the opt-in decision |

Without the test rows there are roughly 140 real spawns and 67 labels, almost all "pass". Every pass rate the TUI and `roostr recommend` show today is noise.

---

## 3. Findings

### P0: launch blockers (the loop is broken)

**P0-1. Dispatch ignores the recommendation, and the ledger records it as if it ran.**
`tasks dispatch` calls `spawnHeadless({ kind: t.tool || 'opencode', model: t.model || null, effort: t.effort || null })` ([tasks.js#L582-L598](src/tasks.js#L582-L598)). The advisor output from `enrich()` is only shown in the table. Then `ledger.spawn()` stores `model: opts.model || rec.recommendedModel` and `effort: opts.effort || rec.recommendedEffort` ([ledger.js#L95-L97](src/ledger.js#L95-L97)). So a worker that ran on the CLI's default model at default effort gets logged as running on the recommended model at the recommended effort. **The training labels are wrong**, not just sparse.
Fix: resolve the route once, pass the resolved tool, model, effort and skills to the runner, and write the ledger from what was actually passed (and what the CLI accepted, see P0-6).

**P0-2. `roostr run` bypasses the router and the ledger.**
`runner.js` never calls the advisor or `ledger.spawn` (grep: no `ledger` in runner). Ad-hoc headless workers, which the skill tells orchestrators to use ([SKILL.md](skills/roostr/SKILL.md) step "roostr run ..."), produce no evidence and get no `runId`, so `roostr outcome --run` is impossible for them. It has no `--skills` flag either.
Fix: `roostr run` with no `--model`/`--effort` routes automatically; every run writes a decision record and returns `runId` in `--json`.

**P0-3. Outcomes are manual, so 92% of runs are unlabeled.**
The only writer is the `roostr outcome` CLI ([ledger.js#L117](src/ledger.js#L117)). The runner already knows exit code and terminal state ([runner.js#L721-L732](src/runner.js#L721-L732)), and `tasks verify` already knows pass or fail, but neither writes an outcome. There's no accept or merge command to record the final label you chose.
Fix: three automatic stages on the same `runId`:
1. `exit`: the runner writes `{event:'outcome', stage:'exit', result}` on terminal state (provisional).
2. `verify`: `tasks verify` records the `runId` from the task's spawn (store `runId` on the task in `tasks.json` at dispatch).
3. `review`: new `roostr tasks accept <id>` / `roostr tasks reject <id> [--rework]`. Accept is the final pass. Re-dispatching the same task id increments `rework` on the original run.
Labels: final = review stage; if absent after N days, fall back to verify, then exit, and flag the fallback as low-trust.

**P0-4. Tests write to the real ledger.**
`test/t3remote.test.js` calls `tasks.dispatch` without `ledgerFile` (lines ~370-470), so each `verify.sh` adds `mac-doc` rows to `~/.roostr/orchestration.jsonl`. Other suites may leak the same way.
Fix: (a) a test bootstrap (`node --test --import ./test/helpers/isolate.js`) that points `HOME`, `ROOSTR_HOME` and every `ROOSTR_*` path env at a tmp dir; (b) a hard guard in `ledger.append`: if `process.env.NODE_TEST_CONTEXT` is set and the target is the default path, throw; (c) a one-time `roostr ledger doctor --quarantine` that moves rows matching known fixtures (`mac-doc`, skills `aaa`/`bbb`, `model:null` with no outcome) to `orchestration.quarantine.jsonl`.

**P0-5. The model is never chosen from data.**
`recommendedModel = settings.model || models[tier]` ([advisor.js#L274](src/advisor.js#L274)). `best_model` is displayed but never selected. The tool is never chosen from data either (and can't be, see the missing `tool` field). Only effort reacts to evidence.
Fix: the router in section 4.

**P0-6. Effort is silently dropped for opencode and kilo.**
`buildRunnerCommand` only passes `--effort` for claude and agy ([runner.js#L60-L88](src/runner.js#L60-L88)). An opencode run "at high effort" is a default run, yet the ledger says high. Codex has no runner kind at all ([codex.js](src/codex.js) only reads rate limits).
Fix: a per-tool capability matrix (`src/tools/capabilities.js`): `{ modelFlag, effortFlag, effortValues, skipPermissions, jsonOutput, resume, reportsCost, reportsTokens }` for agy, claude, opencode, codex and kilo. The router only proposes efforts the tool supports. The ledger records `effort: 'n/a'` when the tool can't take one. Add a `codex exec` runner kind. Back each flag with a `--help` probe test so a CLI upgrade that renames a flag fails CI instead of silently mislabeling data.

**P0-7. Public sharing is on by default and leaks text.**
`share.js` says "Sharing is on by default" ([share.js#L5-L7](src/share.js#L5-L7)), task labels (title prefixes) are on by default ([share.js#L176](src/share.js#L176)), and `taskHash` is an unsalted SHA-256 of short strings like a task id, which is trivially reversible by dictionary. The local share key is a legacy key with `secret === id`.
Fix: default `share.mode: 'off'` with an explicit `roostr share enable` prompt that shows a sample envelope; labels off and removed from the public schema; hash with HMAC under a per-install secret (or drop the hash); rotate legacy keys on enable; the leaderboard only publishes buckets with at least k=5 installs.

**P0-8. The router reads a stale cache.**
The advisor reads `summary.json` ([advisor.js#L74](src/advisor.js#L74)), which is only rewritten when someone runs `roostr summary` or presses a key in the TUI ([views.js#L2305-L2310](src/board/views.js#L2305-L2310)). The live file is from 08:11 today. The skill tells orchestrators to run `roostr summary` by hand after each outcome.
Fix: compute stats from the ledger at route time (it's small; add an mtime-keyed in-memory cache), or have `roostrd` refresh on every outcome append. Remove the manual step from the skill.

### P1: correctness of the learning signal

**P1-1. Five separate spawn/outcome joiners with different rules.**
`summary.js`, `model-stats.js`, `analytics.js`, `arena.js` and `share.js` each re-join the ledger. `summary` and `model-stats` define first-try pass as `pass && rework === 0`; `analytics` counts any `pass` and still labels it `first_try_pass_rate` ([analytics.js#L126](src/analytics.js#L126)). The TUI, Web and leaderboard can disagree on the same data.
Fix: one `src/evidence.js` that yields canonical run rows (`runId, at, kind, tool, model, effort, skills, result, stage, rework, cost, tokens, durationMs, explored, policyVersion`). Everything else consumes it.

**P1-2. Effort learner trusts a single run.**
The lowest effort with `rate >= 80` wins if `entry.count > 0` ([advisor.js#L251-L258](src/advisor.js#L251-L258)); the `samples >= 5` gate is per kind, not per effort. One lucky low-effort pass drops the whole kind to low.
Fix: use posterior lower bounds (Beta(1+pass, 1+fail), 10th percentile), with a minimum per-arm count.

**P1-3. Kind detection is order-fragile.**
`docs` patterns (`css`, `style`, `rename`, `lint`) run before `complex`, so "fix the race condition in the CSS build" becomes docs at low effort ([advisor.js#L21-L58](src/advisor.js#L21-L58)). `findKindStats` falls back to substring matching, so kind `ui` matches the key `build` ([advisor.js#L201](src/advisor.js#L201)). The ledger also holds kinds outside `TASK_KINDS` (`ui`, `agy`).
Fix: score all archetypes and pick the most severe on ties (complex > tests > feature > tooling > review > docs); exact-match kinds only; validate kind at `ledger.spawn`; add `ui` to `TASK_KINDS` or map it.

**P1-4. Model aliases split evidence.**
Fix: canonical ids `provider/model[:variant]` plus an alias table in config (`modelAliases`), applied in `evidence.js` and at spawn.

**P1-5. The ledger doesn't store what we need to evaluate the router.**
Missing on spawn: `tool`, `recommendedTool`, `recommendedModel`, `recommendedSkills`, `overridden: {tool,model,effort,skills}`, `explored`, `policyVersion`, `schema`, `repoHash` (HMAC of the repo remote, local only), `owner`. The header claims no prompts are stored, but `task` is stored verbatim for `roostr spawn` callers ([ledger.js#L94](src/ledger.js#L94)).
Fix: ledger schema v2 with those fields; store `taskHash` plus an optional local-only title; never the brief body.

**P1-6. Cost and tokens are mostly null.**
Every outcome sample has `cost: 0` or null. tokscale already resolves exact-session usage (fixed in `a920918`).
Fix: on terminal state, the runner attaches `{tokensIn, tokensOut, costUsd, costSource}` from tokscale or the CLI's JSON output (claude `--output-format json`, codex JSON). Without cost the router can't trade quality for price.

### P1: skills router

**P1-7. Skill routing is effectively off and has almost nothing to match.**
`skills.auto` defaults to `false` ([config.js#L70](src/config.js#L70)); only `~/.roostr/skills` is indexed (14 skills); no skill has tags; tag parsing only accepts `tags: a, b` on one line and ignores YAML lists ([skills-index.js#L69-L75](src/skills-index.js#L69-L75)). So ranking falls back to +1 word overlaps with descriptions.
Fix: index all configured roots (skills-repo included) by default; parse YAML list tags; add a `roostr skills lint` that requires `tags` and warns on missing ones; backfill tags across skills-repo (a mechanical headless job); turn `auto` on by default with a total byte budget per task (for example 16 KB) instead of a fixed count.

**P1-8. Skill choice is lexical only and never learns.**
`skills-recommend.js` is pure keyword scoring. Compliance is recorded per worker id in the skill library ([runner.js#L605-L612](src/runner.js#L605-L612)), not per ledger `runId`, so it can't be joined to outcomes. There's no measure of whether a skill helped.
Fix:
- Stage 1, candidates: tags (x3), kind (x3), `owns` path globs matched against an optional `paths:` front-matter field (x3, cheap and very precise), description terms (x1).
- Stage 2, learned lift: per (skill, kind), compare final pass rate when loaded and read vs. not loaded, with Beta posteriors. Rank by `candidateScore + w * lift` once a skill has at least 5 loaded runs.
- Exploration: with small probability, withhold the lowest-confidence candidate (never a pinned or explicit one) to measure lift.
- Record `skills.loaded` and `skills.read` on the same `runId` as the outcome.

**P1-9. Skill caps are hard-coded in four places.**
`Math.min(3, limit)` ([skills-recommend.js#L85](src/skills-recommend.js#L85)), the `maxPerTask 1-3` clamp ([config.js#L286-L289](src/config.js#L286-L289)), `slice(0, 3)` in the ledger and runner, and `skills accepts at most 3` in task validation. Also `Math.max(1, ...)` returns a skill even when the limit is 0.
Fix: one `SKILLS_MAX` constant plus a byte budget; respect 0.

**P1-10. Read detection is log-grep based.**
`detectSkillsRead` looks for the skill path in the worker log. CLIs that don't echo file reads (agy `--print`, claude JSON) give false "not read".
Fix: per-tool read detection in the capability matrix (claude JSON tool events, opencode events), or inline small skills directly in the prompt (under 4 KB) and mark them `read: 'inlined'`.

### P2: polish, scale and launch credibility

- **P2-1. Routing bench.** Ship `examples/bench/` with 15 to 20 small seeded tasks across kinds, each with a deterministic `verify.sh`. `roostr bench --tools agy,claude,opencode,codex,kilo` produces the first real evidence and the launch blog numbers. It also seeds new installs as an optional prior.
- **P2-2. Offline replay.** `roostr route replay` re-scores historical decisions under the current policy (inverse propensity weighting using the stored `explored` probability) to prove a policy change helps before shipping it.
- **P2-3. Coverage metric in the UI.** Show "labeled runs: 67/142 (47%)" in `roostr summary`, the TUI header and the Web Models screen. A router is only as good as its label coverage; make it visible.
- **P2-4. Ledger performance.** `outcome()` reads the full ledger and its archives twice ([ledger.js#L121-L126](src/ledger.js#L121-L126)). Fine at 1k rows; add a small `runId` index file before it reaches 100k.
- **P2-5. Richer context features.** Optional `lang` and `area` from `owns` extensions, diff size estimate, and repo hash (local only). Use them only as hierarchy levels, never as required inputs.
- **P2-6. Docs.** Rewrite the README routing section around one command (`roostr route`) and one picture of the loop. Today the README sells "historical pass rates" that the data can't back.

---

## 4. Target design

```mermaid
flowchart LR
  T["task: title, kind, owns"] --> R["roostr route"]
  C["config pins and caps"] --> R
  E["evidence.js: canonical runs"] --> R
  K["skills index with tags and paths"] --> R
  R --> D["decision: tool, model, effort, skills, confidence, reasons, explored, runId"]
  D --> W["runner: capability-checked argv"]
  W --> X["stage exit: provisional outcome"]
  X --> V["stage verify: owns gate plus verify.sh"]
  V --> A["stage review: tasks accept or reject"]
  A --> L["ledger v2"]
  X --> L
  V --> L
  L --> E
  L -.opt-in, anonymized.-> S["share to leaderboard"]
```

### One API

```js
route({ task, kind, owns, cwd, constraints: { tools, maxCostUsd, effortCeiling }, pins }) => {
  tool, model, effort,
  skills: [{ name, hash, bytes, score, reason }],
  confidence: 'low' | 'medium' | 'high',
  reasons: ['kind tests: claude/sonnet medium 9/10 final pass', 'skill frontend-design lift +18% (n=7)'],
  explored: false, propensity: 0.92,
  candidates: [/* top 3 arms with posterior mean and n */],
  policyVersion: 'v2.0'
}
```

`roostr recommend`, `tasks enrich`, `tasks dispatch`, `roostr run`, the TUI and the Web spawn modal all call it. Explicit pins (task file, config kind pin, CLI flag) always win and are logged as `overridden`.

### Arm selection

- **Arm** = (tool, model, effort), filtered by: installed and authenticated tools, not disabled, capability matrix (effort valid for that tool), pins.
- **Score** = Thompson sample from Beta(alpha, beta) on final pass, minus `lambda * normalizedCost` minus `mu * normalizedDuration`. Defaults: lambda 0.15, mu 0.05; configurable.
- **Prior (hierarchical backoff)**: (kind, tool, model, effort) -> (tool, model, effort) -> (kind, effort) -> config default arm gets a pseudo-count prior of 3 passes / 1 fail -> community leaderboard prior, only if the user opted in, capped at 5 pseudo-runs.
- **Exploration guardrails**: at most 10% of dispatches per wave; never on `complex` kind unless `--explore`; never over the cost ceiling; never more than one effort step below the default; record `explored` and `propensity`.
- **Effort** stays inside the arm, but with a monotonic prior (higher effort never gets a lower prior than lower effort for the same model) so the bandit doesn't waste runs re-learning the obvious.

### Labels (one source of truth)

| Stage | Written by | Result values | Trust |
|---|---|---|---|
| exit | runner terminal state | pass (exit 0) / fail | low |
| verify | `tasks verify` | pass / fail / blocked | medium |
| review | `tasks accept` / `tasks reject` | pass / fail, rework++ | final |

Final pass = review pass with `rework === 0`. That's the only number the router optimizes and the only one the leaderboard shows.

---

## 5. Packages ready to dispatch

Order matters: 1 and 2 first (they stop the bleeding), then 3 and 4 in parallel, then 5 to 8.

| # | Package | Owns | Depends on | Suggested effort |
|---|---|---|---|---|
| 1 | `pkg-ledger-hygiene`: test isolation bootstrap, `ledger.append` guard under node:test, `roostr ledger doctor --quarantine`, ledger schema v2 fields | `test/helpers/isolate.js`, `verify.sh` (test line only), `src/ledger.js`, `test/ledger.test.js`, `test/t3remote.test.js` | none | medium |
| 2 | `pkg-tool-capabilities`: capability matrix for agy, claude, opencode, codex, kilo; `codex exec` runner kind; flag probe tests | `src/tools/capabilities.js`, `src/runner.js` (`buildRunnerCommand` only), `test/capabilities.test.js` | none | medium |
| 3 | `pkg-evidence-core`: `src/evidence.js` canonical rows, model alias table, one first-try definition; migrate summary, model-stats, analytics, arena, share to it; drop the `summary.json` dependency in the advisor | `src/evidence.js`, `src/summary.js`, `src/model-stats.js`, `src/analytics.js`, `src/arena.js`, `src/advisor.js` (loadSummary only), tests | 1 | high |
| 4 | `pkg-auto-outcomes`: runner exit stage, verify stage joined by `runId` stored in tasks.json, `tasks accept/reject`, rework increments on re-dispatch, cost and tokens attached | `src/tasks.js` (verify, new accept/reject), `src/runner.js` (terminal hook), `test/tasks.test.js`, `test/runner.test.js` | 1 | high |
| 5 | `pkg-router-v2`: `src/router.js` (`route()`, arms, Thompson sampling, backoff, guardrails, kind detection fix), `roostr route [--explain] [--json]`, advisor becomes a thin wrapper | `src/router.js`, `src/advisor.js`, `bin/roostr` (route verb), `test/router.test.js` | 2, 3 | high (complex) |
| 6 | `pkg-dispatch-truth`: dispatch, `roostr run`, Web spawn and TUI spawn all call `route()` and pass resolved values; ledger writes what was actually run; `roostr run --skills`, `runId` in JSON | `src/tasks.js` (dispatch), `src/runner.js` (main/parse), `dashboard/src/registry-bridge.js` (spawn), `src/board/views.js` (spawn seed) | 4, 5 | high |
| 7 | `pkg-skills-router`: index all roots, YAML tags, `paths:` field, `skills lint`, byte budget, one cap constant, compliance keyed by `runId`, lift stats, auto on by default | `src/skills-index.js`, `src/skills-recommend.js`, `src/skill-library.js` (compliance), `src/config.js` (skills block), tests | 3 | high |
| 8 | `pkg-share-optin`: default off, labels removed, HMAC task hash, legacy key rotation, k-anonymity on the web aggregator | `src/share.js`, `web/` aggregator query, `test/share.test.js` | 3 | medium |
| 9 | `pkg-skill-tags-backfill`: add `tags:` and `paths:` front matter to every skill in skills-repo (mechanical) | skills-repo `*/SKILL.md` front matter only | 7 (format) | low |
| 10 | `pkg-routing-bench`: `examples/bench/`, `roostr bench`, `roostr route replay`, coverage metric in summary/TUI/Web, README routing rewrite | `examples/bench/`, `src/bench.js`, `README.md` routing section | 5, 6 | medium |

Note: packages 4 and 6 both touch `src/tasks.js` and `src/runner.js` in different functions; run them in sequence (4 then 6) rather than in parallel to keep the `owns` gate clean.

---

## 6. Launch checklist

- [ ] No test writes outside a tmp dir (guard trips in CI if one does).
- [ ] 100% of dispatches and `roostr run` calls write a decision record with the values actually passed to the CLI.
- [ ] At least 80% of runs older than 24 hours carry a final (review) label in our own usage for one week.
- [ ] Each of agy, claude, opencode, codex and kilo has a passing capability probe test.
- [ ] `roostr route --explain` gives a reason string a human agrees with on 10 sampled tasks.
- [ ] Skills index covers skills-repo, every skill has tags, and per-skill lift shows for any skill with at least 5 runs.
- [ ] Bench run published with raw numbers; README claims match the bench.
- [ ] Sharing is off by default; `roostr share enable` shows the exact envelope; no labels or reversible hashes leave the machine.
- [ ] `./verify.sh --public` passes, and this file is either rewritten for the public or kept out of the release (it contains internal data).

---

## 7. Questions still open

1. **Auto-accept on verify pass?** For low-risk kinds (docs, tests) should a verify pass with a clean `owns` gate count as final after 24 hours without a reject, or must every run get an explicit accept?
2. **Cost weight.** Are we optimizing pass rate first and cost second (lambda 0.15), or do free models (explabs `:free`, kilo free tiers) deserve a stronger bias while quotas are tight?
3. **Who may explore.** Should exploration be allowed in other people's repos (chicken-grill etc.), or only in repos that opt in with `.roostr.toml` `explore = true`?
4. **Purge or quarantine** the 655 polluted rows? This report recommends quarantine (keep a file, exclude it from stats).

# Package Brief: `pkg-p4-web-truth-pass`

## Objective
Bring the hosted side in line with the settled truth rules: 24-month row retention with folding, visible anomaly flags, a per-key signed-share badge, optional GitHub linking, and a daily local sync trigger.

## Owned Files (`owns`)
- `web/schema-v3.sql`
- `web/lib/retention.js`
- `web/lib/leaderboard.js`
- `web/lib/render.js`
- `web/lib/user.js`
- `web/server.js`
- `web/public/user/settings.html`
- `web/public/user/settings.js`
- `web/test/retention.test.js`
- `web/test/truth.test.js`
- `docs/orchestration/reports/pkg-p4-web-truth-pass.md`

## Behaviour
1. **Retention fold**: contributions older than 24 months move into `model_folds (tool, model, effort, runs, first_try_pass, cost_sum)` and are deleted, in one transaction. `GET /api/leaderboard` adds fold rows to live aggregates and computes rates over the combined counts. A daily job runs at startup when the last fold is older than 24h. `ROOSTR_WEB_RETENTION_DAYS` overrides.
2. **Anomaly display**: the leaderboard row shows `anomalyRuns` as an amber badge with a tooltip "duration or rework outside the normal range" and keeps the row in the aggregate.
3. **Badge semantics**: rename the column to `Signed share`; it is the share of rows from a key with `verified` true, and the legend says the badge is per key, not a person.
4. **GitHub optional**: `users.github_login` nullable. Settings shows a text field and a Linked badge; `POST /api/user/github` sets or clears it, basic shape check only (`^[A-Za-z0-9-]{1,39}$`). The leaderboard never shows it unless set.
5. **Daily sync trigger**: `roostr share sync --if-enabled` exits 0 silently when the mode is off or nothing is pending; the deployment adds a 24h timer (document the unit in the report, do not add a systemd file to the repo).
6. **Legend**: one short paragraph above the table explaining first-try pass, provisional, signed share, anomaly and effort split.

## Tests
Fold aggregation equals the same rows live, fold is transactional and idempotent, badge and anomaly render, GitHub set/clear validation and escaping, daily job respects the 24h guard, `--if-enabled` no-op paths.

## Verification
- `node --test web/test/retention.test.js web/test/truth.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- No prompt text in folds.
- Anomaly rows always stay in the aggregate.
- Migration idempotent.

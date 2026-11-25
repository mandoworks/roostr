# Package Brief: `pkg-p4-row-detail`

## Objective
Make a contributed row legible without leaking a prompt: tool, host, kind, duration, rework, tokens, cost, anomaly, signed share and private state on the user board, plus an optional task label (first 80 characters of the task title).

## Owned Files (`owns`)
- `web/schema-v4.sql`
- `web/lib/ingest.js`
- `web/lib/user-board.js`
- `web/lib/render-user.js`
- `src/share.js`
- `src/config.js`
- `web/test/row-detail.test.js`
- `docs/orchestration/reports/pkg-p4-row-detail.md`

## Behaviour
1. `contributions.task_label text` nullable, max 80, sanitized to one line, control characters stripped. Migration idempotent.
2. Local `share.taskLabels` boolean, default true; `ROOSTR_SHARE_LABELS=off` and `roostr share disable-labels|enable-labels`. When off, `taskLabel` is omitted.
3. Envelope accepts `taskLabel`; ingest validates and stores it. Unknown fields still ignored.
4. User board rows show: date, tool, host, model, effort, kind, task label (or a muted placeholder), outcome, duration, rework, tokens, cost, anomaly badge, signed badge, private toggle. Tool and host are always shown even when the label is off.
5. The public leaderboard does not show individual rows yet; only the user board does.
6. The contract doc gains `taskLabel` and says it is the title prefix, not the prompt.

## Tests
Envelope with and without label, sanitization and 80-char cut, labels-off config, ingest stores and rejects an oversized label, board renders every field and the placeholders, and the private toggle still works.

## Verification
- `node --test web/test/row-detail.test.js`
- `(cd web && npm test)`
- `node --test test/share.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Never upload the task body, only the title prefix.
- Labels are off-switchable without affecting the other metrics.

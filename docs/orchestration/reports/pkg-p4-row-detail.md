# Report: pkg-p4-row-detail

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p4-row-detail.md`.
Status: Complete.

## Summary

A contributed row on the personal board now shows the full, non-prompt detail:
date, tool, host, model, effort, kind, task label, outcome, duration, rework,
tokens, cost, anomaly, signed state and the private toggle. Tool and host always
render, so switching labels off still leaves an identifiable row. A missing
label, host, token count, kind or badge value gets a muted placeholder instead
of collapsing the cell.

The optional label is the first 80 characters of the task title prefix. It is
sanitized to one line, cut at 80 characters, carried as `taskLabel`, validated
and stored in `contributions.task_label`. The hash of the full task stays as
before; the prompt body never leaves the machine. Labels are on by default and
can be switched off locally without touching any other metric.

## Owned files

- `web/schema-v4.sql` (new): idempotent `contributions.task_label` column,
  nullable, with a `char_length <= 80` check.
- `web/lib/ingest.js`: `taskLabel` validation through `cleanLabel`, with control
  characters folded to spaces, the 80 character gate, and `task_label` in the
  stored row. Unknown fields, including `prompt`, still fall away.
- `web/lib/user-board.js`: `recentFrom` maps host, kind, sanitized label, rework,
  tokens, anomaly and verified state; `labelFrom` and `tokensFrom` keep a junk
  driver value out of the template.
- `web/lib/render-user.js`: the 16 column recent table, all required fields,
  anomaly and signed badges, placeholders, and the unchanged private toggle.
- `src/share.js`: `taskLabelFrom` sanitizes and cuts the title, `envelopeFor`
  adds or omits `taskLabel`, `sync` and `export` honor the switch, and the CLI
  gains `enable-labels` / `disable-labels`.
- `src/config.js`: `share.taskLabels` boolean defaulting to true,
  `ROOSTR_SHARE_LABELS` in `loadConfig`, and the shared `labelsFromEnv` parser.
- `web/test/row-detail.test.js` (new): 18 tests for the envelope, the switch,
  ingest and the board.
- `docs/orchestration/reports/pkg-p4-row-detail.md` (this file).

Touching edits outside the list:

- `web/server.js`: `insertContribution` writes `task_label`, and
  `recentContributions` selects `k.verified` for the signed badge.
- `web/public/user/board.css`: muted placeholder, task-label wrap, anomaly and
  signed badge colors.
- `docs/orchestration/public-routing-contract.md`: documents `taskLabel` as the
  title prefix, its 80 character bound and the rejection rule.
- `web/README.md`: schema order includes v4 and the label switches are named.
- `test/share.test.js`: the envelope key order, default config shape and title
  assertion now expect the label.

## Contract and storage

`taskLabel` is optional on the envelope. An absent, null or blank value stays
null and the key is left out of the body entirely. A string is folded to one
line, trimmed, cut at 80 characters on the client; ingest repeats the fold and
rejects anything still over 80, as well as any non-string value. A rejected
label returns the normal `400 invalid envelope` with
`{ field: "taskLabel", message: "longer than 80" }`.

`share.taskLabels` defaults to true. Labels are off when either the stored value
is false or `ROOSTR_SHARE_LABELS` names an off value (`off`, `0`, `false`,
`no`); on values win the other way. An unknown env value falls back to the
stored preference. `roostr share disable-labels` and `enable-labels` persist the
same boolean through `saveConfig`. `status` reports the effective value, and
`--json` exposes it as `labels`.

The switch only decides whether the label key is built. `sync`, `export`, dry
runs and the pending count all use the same effective value, so an export matches
what a sync would send. Mode, host, tool and every other envelope key are
untouched when labels are off.

## Board

The recent table is server rendered with these columns in order: Date, Tool,
Host, Model, Effort, Kind, Task label, Outcome, Duration, Rework, Tokens, Cost,
Anomaly, Signed, State, Change. Every value goes through `escapeHtml`. A label
renders in its own wrapping span, a missing one as a muted `(no label)`. An
anomaly and a verified key get badges; their absence gets muted `none` and
`unsigned`. Token counts are integers or a muted `n/a`; duration and cost keep
the existing `n/a` handling.

The private state tag and the `Make private` / `Make public` button stay exactly
as before and still post to `/api/user/contribution/:id/private`.

The public leaderboard is untouched and still shows no individual rows.

## Tests

`web/test/row-detail.test.js` covers:

1. the label is the title prefix, not the task body.
2. an over-long title is cut at 80 and the tail is absent from the body.
3. newlines, tabs and control characters fold to one line; blank stays null.
4. an empty task omits the key.
5. labels are on by default, a non-boolean warns, and the env and CLI switches
   win in both directions.
6. a dry run and an export omit the key when labels are off, while tool and host
   still travel.
7. ingest stores a sanitized label and rejects 81 characters, a non-string, and
   keeps 80 and null.
8. an unknown `prompt` field is not stored while the label is.
9. board mapping sanitizes and cuts, token shapes never throw.
10. every field, both badges and the toggle render.
11. missing values get placeholders and tool and host still render.
12. a script in a label is escaped.
13. the private toggle round-trips through the server route.

## Verification

- `node --test web/test/row-detail.test.js`: 18 tests, 18 pass.
- `(cd web && npm test)`: 122 tests, 122 pass, 0 fail (18 new, 104 existing).
- `node --test test/share.test.js`: 16 tests, 16 pass.
- `node --test test/*.test.js`: 839 tests, 839 pass, 0 fail.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`.

`web/node_modules` and `dashboard/node_modules` were installed in the worktree so
the core and nested suites resolve `@simplewebauthn/server`; both stay ignored.

## Decisions and notes

- The table replaces Model-first with the full detail order the brief fixes, and
  the private state and toggle both remain because the objective names private
  state as well as the toggle.
- The label is sanitized in three places (share client, ingest, board mapping).
  The two later passes are cheap and make an older or hand-fed row safe.
- Token display reads either the parsed jsonb object or a JSON string, so a
  driver that hands back text cannot crash the page.
- `task_label` is not added to the public view: v5 redeclares that view and the
  public page has no row table yet. A later row package can expose it there.
- The placeholder wording is `(no label)` rather than an em dash, matching the
  rest of the board's plain text.

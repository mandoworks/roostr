# Public leaderboard contract v1

Only metrics leave a machine. No prompt, diff or file content.

## Contribution envelope

```json
{
  "schema": 1,
  "id": "uuid-v4",
  "at": "2026-11-25T00:00:00.000Z",
  "host": "ovh",
  "tool": "opencode",
  "model": "explabs/deepseek-v4.1-flash",
  "effort": "low",
  "kind": "feature",
  "outcome": "pass",
  "rework": 0,
  "durationMs": 120000,
  "costUsd": 0.04,
  "costSource": "measured",
  "taskHash": "sha256 hex of the task title",
  "taskLabel": "optional first 80 chars of the task title prefix, never the prompt body",
  "tokens": { "v": 1234, "provenance": "reported" },
  "skills": [{ "name": "code-review", "hash": "sha256 hex of the reviewed SKILL.md", "read": true }],
  "source": "roostr/0.0.0"
}
```

- `outcome` is `pass` | `fail` | `blocked`. `rework` is an integer.
- `skills` is optional and at most three entries. `name` is a slug and `hash` is
  the sha256 of the reviewed file; the body never travels. `read` is the local
  compliance check inside two minutes of spawn. An unknown name is stored as
  sent; a malformed entry is dropped and never rejects the envelope.
- `taskLabel` is optional, at most 80 characters, and is the title prefix, not
  the prompt body. Control characters are folded to spaces and the rest is
  stored as one line. A client may switch labels off and omit the key entirely.
- `tokens` and `costUsd` are optional; `tokens` may be `{ v, provenance }` or null.
- `costSource` is optional and is the provenance of `costUsd`: `measured` when
  the agent reported the figure, `estimated` when the client priced tokens with
  its local catalog, or `n/a` when the client had no cost to report. An unknown
  or malformed value is dropped and the column stays null; it never rejects the
  envelope. A null value renders as `unknown` on the personal board.
- `private` runs are simply not sent.
- `model` includes the provider prefix when the tool has one.

## Transport

`POST /api/contribute`, `Content-Type: application/json`.

Headers:

- `X-Roostr-Key: <key-id>` (uuid v4, generated locally)
- `X-Roostr-Timestamp: <unix seconds>`
- `X-Roostr-Signature: v1,<base64 HMAC-SHA256 over "<key-id>.<timestamp>.<raw body>">`

The first upload self-registers the key: the server stores `sha256(key-id)`; in v1 the key id is also the HMAC secret and only its derived handle is shown. Five-minute timestamp tolerance. A bad signature is `401`.

## Bounds

- 500 accepted rows per key per UTC day; excess is `429`.
- Dedupe on `(key_id, id)`; a repeat is `200 { duplicate: true }` and is not counted.
- `durationMs` under 1000 or over 24h, or `rework` over 20, is stored and flagged `anomaly`.
- `taskLabel` over 80 characters is rejected; unknown extra fields, including
  `prompt`, are ignored.

## Leaderboard

`GET /api/leaderboard?effort=<effort>&tool=<tool>&minRuns=<n>`.

Rows are `(tool, model, effort)` with `runs`, `firstTryPass`, `passRate`, `avgCostUsd`, `costPerPass`, `provisional`, `confidence`, `verifiedShare`, `anomalyRuns`, `lastAt`. Sort: non-provisional first, then pass rate desc, then cost per pass asc, then runs desc. Default `minRuns=20`; provisional rows always render after.

## Auth and ownership

- Email magic link (15 min, single use) plus mandatory passkey registration. Session cookie `roostr_user`, 8h.
- `/api/export` returns every contribution of the signed-in key as JSON.
- `POST /api/contribution/:id/private` hides a row from public aggregates.
- Account delete is a request recorded from the settings page; an operator completes it within 7 days.

## Skill pages

`GET /s/<name>` and `GET /api/skill/<name>` are the same shape. A known skill
with no public attached run is the `no evidence` state; an unknown name is a
404. Under 20 attached samples the page is provisional. The page carries the
compliance share, the attached pass rate with its Wilson interval, the delta
against the same kind without the skill, the cost delta and the kinds where it
helps. `GET /skills` and `GET /api/skills` list the names seen so far.

The comparison is observational: an attached run may also be the kind of run
that needs the skill.

## Health

`GET /api/healthz` returns `{ ok, db, queued }`.

# Report: pkg-p6-skill-integration

Owner: dispatched worker (branch `crew/pkg-p6-skill-integration`).
Task: `docs/orchestration/tasks/pkg-p6-skill-integration.md`.
Status: Complete.

## Summary

The skill library is now proven on real skills end to end. Two real skills from
the local `skills-repo` and one real pinned https URL were imported, inspected,
bulk verified through the passkey-gated dashboard bridge, diffed after a change,
and attached once with the explicit unverified override. The loop continues past
the review: compliance is logged with the pointer and hash, the ledger and share
envelope carry `skills: [{ name, hash }]`, ingest stores unknown names instead of
rejecting them, and a public skill page with its JSON twin reports pass delta
against the same kind, compliance, interval, cost delta, the kinds where it
helps, and the provisional and `no evidence` states.

No new dependency. Git still runs through `execFile` with an argv array.

## Owned files

- `src/skill-library.js`: a compliance trail at `skills-compliance.jsonl`
  (`0600`, capped), `recordCompliance`, the latest-per-run summary, and
  `compliance` on every library row. `attach` now refuses a newer unverified
  revision unless the override is set.
- `src/runner.js`: the spawn row keeps the skill hash and writes a compliance
  record on each read transition and once as final when the two-minute window
  closes. A skill that was never read stays false.
- `src/share.js`: the envelope carries at most three `{ name, hash, read }`
  entries and drops an entry without a valid hash. No body ever travels.
- `src/ledger.js`: the spawn entry keeps `name`, `hash` and `bytes`.
- `src/skills-index.js`: unchanged contract; the index already carries the
  active verified hash.
- `web/schema-v7.sql` (new): `contribution_skills (key_id, contribution_id,
  name, hash, read)` keyed on the contribution, the public
  `public_contribution_skills` view, and `task_label` exposed on the public
  contribution view.
- `web/lib/ingest.js`: `skills` is shaped best effort. A malformed entry is
  dropped; an unknown name is stored as sent; the envelope is never rejected
  for a skill.
- `web/lib/skill-page.js` (new): pure shaping for the page. The baseline is the
  same kind minus the attached rows, so no row is its own control. The total
  delta is weighted by attached runs.
- `web/lib/render-skill.js` (new): escaped server HTML for the page, the index
  and the not-found state.
- `web/public/skill.css` (new): the page layer.
- `web/lib/user-board.js`, `web/lib/render-user.js`: attached skills on the
  recent row and the run detail with a read/unread mark and a link to the page,
  plus a personal Skills panel.
- `web/lib/render.js`, `web/lib/render-model.js`: a skill page link in both
  legends.
- `web/server.js`: `/s/<name>`, `/api/skill/<name>`, `/skills`,
  `/api/skills`, `/skill.css`, the skill store reads, skill rows on the user
  queries, and cache keys.
- `dashboard/src/skills-bridge.js`: the list already spreads the library row, so
  `compliance` reaches the GUI without a second shape. The bridge test asserts
  it.
- `dashboard/src/app.js`: unchanged routes; the existing passkey step-up gate is
  what the proof exercises.
- `dashboard/public/control/app.js`, `dashboard/public/control/style.css`: the
  library card shows compliance, last used and unread count, and the exact
  `Skills: read ...` pointer line.
- `test/skill-integration.test.js` (new): the proof below.
- `docs/orchestration/reports/pkg-p6-skill-integration.md`: this report.

Incidental: `src/tasks.js` and `src/skills-recommend.js` pass the hash through,
`src/board/render.js` shows a `[skills read/total]` badge, `web/lib/user.js`
puts skills in the export, `docs/orchestration/public-routing-contract.md`
documents the wire and the page, `test/share.test.js` and
`web/test/ingest.test.js` cover the wire, and `web/test/skill-page.test.js`
covers the page. `test/t3mcp.test.js` pins the missing token path so the suite
no longer depends on the machine's `~/.roostr/t3-mcp-token`.

## Contract

Storage: `~/.roostr/skills-compliance.jsonl`, one row per check:

```
{ at, runId, name, hash, path, read, final? }
```

- A row is written on the first heartbeat and on every read transition, then
  once with `final: true` when the two-minute window closes. A still-unread
  skill is recorded false, so a miss is as auditable as a read.
- The library summary reads only the latest row per `(runId, name)` and exposes
  `checks`, `reads`, `unread`, `readRate`, `lastUsedAt`, `lastReadAt`.
- Missing or malformed rows degrade to no compliance, never a blocking error.

Wire:

```
spawn ledger and share envelope: skills: [{ name, hash, read? }]
schema v7: contribution_skills (key_id, contribution_id, name, hash, read)
```

- At most three, in attach order. `name` is the slug, `hash` the sha256 of
  `SKILL.md` the reviewer saw.
- Ingest accepts an absent or bad `skills` value and stores the valid prefix.
  It never rejects an envelope for a skill.

Page:

- `/s/<name>` and `/api/skill/<name>` share one data shape. Unknown is a 404.
  A known name with no public attached run renders `no evidence`.
- Under 20 attached samples the page is `provisional`; the delta is still shown
  with its interval and the same-kind baseline.
- A kind is suggested as helpful only with at least 3 attached runs, 5 baseline
  runs and a positive delta.

## Proof on real skills

Run against real `skills-repo` content (`human-please`, `code-review`) and
`https://github.com/anthropics/skills.git#skills/brand-guidelines`, HEAD
`e4bb5d960d87126ff3b3a8af1a104b7db67560ba`:

```
human-please 12eb6399... front-matter=true,name=true,size=true,source=true
code-review  27fc4c98... front-matter=true,name=true,size=true,source=true
changed state unverified
+++ b/human-please/75a47a71.../SKILL.md
@@ -102,3 +102,5 @@
 7. [ ] **¿Se lee como un folleto turístico...**
 
+One extra reviewed line.
+
url brand-guidelines 1120b376...
```

- The bulk verify without a step-up is `403`; with `steppedUp: true` it verifies
  all names, records `read the diff`, and empties the queue.
- The changed file is a new revision at `unverified` while the previous hash
  stays active. Its unified diff and all four checks are shown.
- Attach without the override throws `unverified revision`; with
  `allowUnverified` it writes the task.

The integration test builds the same flow on every run. The URL leg is skipped
only when `git ls-remote` cannot reach GitHub.

## Verification

```
node --test test/skill-integration.test.js       3 pass
node --test test/*.test.js                       934 pass
(cd web && npm test)                             223 pass
(cd dashboard && npm test)                       47 pass
env -u HERDR_ENV ./verify.sh                     ALL CHECKS PASSED
```

## Notes and deviations

- `contribution_skills` also carries `key_id` because `contributions` is keyed
  on `(key_id, id)`, and `read` because compliance has to be visible on the row.
- The envelope always carries a `skills` array, empty when none were attached.
  This keeps the field shape stable for ingest and the JSON twin.
- Compliance is a log check, not proof of use: a worker can echo the pointer
  without reading the file, and a fast run can end before the first heartbeat.
  The final false row records that honestly.
- The delta is observational. An attached run may be a kind that needs the
  skill, so the page says so and never claims a cause.
- `public_contributions` is re-declared in v7 only to expose `task_label`; the
  public column set otherwise does not change.
- The TUI row gains a compact `[skills read/total]` badge instead of a new
  column.

Remaining risk: a real skill can still be subtly wrong, and a skill page can
look convincing on correlated work. The 20-sample provisional gate and the
same-kind baseline narrow that, but do not remove it.

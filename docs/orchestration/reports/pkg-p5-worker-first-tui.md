# Report: pkg-p5-worker-first-tui

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p5-worker-first-tui.md`.
Status: Complete.

## Summary

The board now speaks worker language end to end. A row is a worker, the id
column is `worker`, the name column is `owner`, workspace headers say `N
workers`, the empty state says `no workers`, and the footer counts workers.
Pane language survives only where it names the optional Herdr viewer or a
backup layout, and there it is prefixed `Herdr`.

The detail view is rebuilt around the worker record: owner and host, task
label, tool, model, effort, state, started, heartbeat, RAM, log tail, session
handle, resume command and the t3 thread link when the registry has one. The
old `agent` and `now` rows are gone, so no fact is hidden behind an ambiguous
label. The two optional tail fields (today split and dir) keep their place in
the drop order, so a short frame still degrades cleanly.

The orchestrate tab 1 picker now derives from worker data instead of shell
panes. It lists the workspace rows whose `role` is `head-honcho` or
`orchestrator`, or whose name matches the configured head (and the built in
head names on `auto`). The list marks the selected head, `o` cycles only those
rows, and `N` opens the spawn drawer. Assigning a role and spawning a worker no
longer route through the Herdr shell pane picker.

Help and menu wording follow the same rule: `jump` is `focus: Herdr viewer
(optional)`, `copy id` stays, and the click hint says `double click focus`. The
dashboard/leaderboard link line is untouched.

## Classification of the grep

Every `pane`, `herdr`, `shell` and `jump` hit in the owned files was classified
as follows.

Renamed to worker concepts:

- Column head `name` to `owner`, and `id` to `worker`.
- `N panes`, `1 pane`, `no agent panes`, `open panes only`, `pane(s)` in the
  options view and `panes tracked` in the daemon view.
- Detail field `agent` split into `tool`, `model` and `effort`; `now` split into
  `state` and `usage`.
- Flash strings `no pane selected`, `pane is working`, `pane is not blocked or
  stuck`, `no session to attach for this pane`, `could not read the pane`.
- Help text `select a pane`, `double click jumps`, `jump · y copy pane id`,
  `selected stuck pane`, `detail ... selected pane`.
- Orchestrate help `o cycle pane` and `N spawn shell`, plus the notice
  `selected orchestrator pane`.
- Comments that described a worker row as a pane, and `split pane` in the
  critical context tooltip.

Kept as genuine Herdr viewer or backup layout, prefixed where it is prose:

- The Herdr pane id still backs `row.paneId` and the copy id action.
- `herdr: <error>`, `herdr pane read`, `Herdr pane header`.
- `Herdr panes share the space evenly` and `N Herdr panes` in backups.
- `pick a Herdr shell pane` and `no Herdr shell pane` in the retained shell
  picker helper.

API names were left alone: `paneId`, `snapshot.panes`, the JSON `panes` key,
`--pane`, and the analytics `--by pane` dimension.

## Owned files

- `src/board/render.js`: `owner` and `worker` column heads, worker counts in
  workspace headers and the footer, `no workers` empty state, `focus` menu
  hint, worker wording in comments and the ctx tooltip, detail now passes
  `model.now` to the box.
- `src/board/views.js`: worker help strings, rebuilt detail box with owner,
  host, task, tool, model, effort, state, started, heartbeat, RAM, log tail,
  session, resume and t3 thread, log tail reader capped at the final 8 KiB and
  defaulting to the worker log path, `Herdr` wording for backups and the
  retained shell picker,
  `orchestratorRows`, registry based head picker and cycling, and the `N`
  result `{ openSpawn: true }`.
- `src/board/model.js`: observed rows carry owner, orchestrator, host, mode,
  startedAt, heartbeatAt, logFile and threadLink; headless rows carry role,
  startedAt, logFile and threadLink; registry entries enrich those fields on a
  matched row.
- `src/board/index.js`: worker help text and flashes, `N` opens the spawn
  drawer, Herdr prefix on shell pane and backup messages.
- `test/worker-first-tui.test.js` (new): header, empty state, column labels,
  detail fields, help, the two head orchestrator picker, and the absence of
  `no agent panes`, `panes share the space` and `double click jump`.
- `docs/orchestration/reports/pkg-p5-worker-first-tui.md` (this file).

Touching edits outside the list, needed for the new labels:

- `test/board.test.js`: column head, count, empty state, detail field, help,
  backup and footer expectations; the snapshot fixture was regenerated.
- `test/backup.test.js`: the restore confirmation now says `5 Herdr panes`.
- `test/active-sessions.test.js`: the resume field is now padded to the wider
  detail key column.

## Tests

- `node --test test/worker-first-tui.test.js`
- `node --test test/board.test.js`
- `node --test test/backup.test.js test/active-sessions.test.js`
- `env -u HERDR_ENV ./verify.sh`

The new test holds the owner and worker heads, the `N workers` counts, the
`no workers` empty state in table and cards views, every required detail field,
the `focus: Herdr viewer (optional)` and `copy worker id` help rows, and the
orchestrator picker with two registry heads (`head-honcho` and `orchestrator`).
It cycles with `o` and checks the second head is selected, then checks `N`
returns the spawn drawer request. It also asserts the three retired strings are
gone.

## Verification result

`env -u HERDR_ENV ./verify.sh` passes every check: syntax, all unit tests,
dashboard tests, web tests, manifest, dependency audit, hygiene, no em dashes,
no shell execution, and the standalone smoke run.

The worktree had no `dashboard/node_modules` or `web/node_modules`, so both
were symlinked to the main checkout's installed trees before verification. The
symlinks are untracked and do not change the repo.

No commit or push was made.

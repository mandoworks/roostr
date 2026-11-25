# Report: pkg-p6-tui-overhaul

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p6-tui-overhaul.md`.
Status: Complete.

## Summary

The board is worker first end to end. The flat list is now an orchestrator tree:
only `role: orchestrator` rows and the configured head name sit at the top, a
worker hangs under the orchestrator its `parentId` or legacy `orchestrator`
string names, and an old record with neither groups under a synthetic
head-honcho so nothing disappears. A single orchestrator opens by default and
several start folded; `enter` and a click fold or unfold one. A folded row
carries `N workers · X blocked/failed`.

Task text is a label instead of a path: a `docs/orchestration/tasks.json`
title wins, else the basename, cut at 48 cells. The full brief path is a dim
line under the task, and only while the child is visible. The rows themselves
are shorter: state glyph and age, owner, short id, model/effort, RAM and cost
in that order, with the task line underneath and a documented drop order for
narrow frames.

Approvals now resolve the engine's own queue (`ROOSTR_APPROVALS`, then the
state dir; `ROOSTR_APPROVALS_FILE` still honoured when set) and decide through
`approvals.decideApproval`, so the audit log, hibernated resume and T3 reply
happen exactly as on the Web path. `[A approvals]` is always on the menu, even
on a stock install with an empty queue.

Button 2 opens a worker menu: Open viewer, Tail log, Copy resume, Copy id,
Approvals, Kill. The viewer is `openViewerPane` and closing its pane only
detaches; without Herdr the resume command is copied and the flash says so.
Kill is refused unless the recorded pid is alive and still runs the recorded
command, and a dormant T3 thread has no local pid to signal.

The header is host memory, `N orchestrators · M workers`, the state counts and
the clock, with no `panes`. The empty state says `no workers running · S spawn`.
`[B backups]` describes viewer layouts (Herdr, optional) and points at Sessions.

## Owned and touched files

Owned:

- `src/board/model.js`: orchestrator tree, task titles/labels, role, parentId
  and hibernated fields, label cut, tree visibility and default expansion.
- `src/board/render.js`: tree rows and fold markers, collapsed summaries,
  column order and drop order, header counts and compact host memory, empty
  state with the spawn hint, context menu drawing, B backups and help text.
- `src/board/views.js`: engine approval path and decision, context menu with
  disabled reasons, canKill/verifyProcess, backup and help wording.
- `src/board/index.js`: right-click (button 2), menu keys, viewer open and
  detach message, pid/command kill, tree selection and fold handling, B key.
- `src/registry.js`: `role` and `parentId` in the record and patch allowlists,
  role validation, register/status CLI flags.
- `test/tui-overhaul.test.js`: the package suite.
- `docs/orchestration/reports/pkg-p6-tui-overhaul.md`: this report.

Touched outside the list because the new data has to reach the model and the
existing expectations had to follow the new order:

- `src/board/collect.js`: pass the configured head and built-in head names and
  read tasks.json titles for the tree label.
- `test/board.test.js`, `test/fixtures/board.snapshot.txt`,
  `test/backup.test.js`: tree ordering, state-first columns, counts header,
  B backups, host-memory wording, snapshot.
- `src/viewers/herdr.js` needed no edit: `openViewerPane` already existed.

## Tree

`buildTree` only accepts rows whose role is orchestrator/head-honcho, or whose
name is the configured or a built-in head name. A child resolves `parentId`
first, then the legacy `orchestrator` name, then the fallback head node. The
fallback node is named after the configured head when one is set, else
`head-honcho`; a configured head also gets an empty top row before anyone
reports to it. Children sort blocked/failed first through the existing row sort.

The renderer walks `visibleTree`, not `model.rows`. Selection, keys and clicks
all address the visible entries, so fold state cannot leave the cursor on a
hidden child. `model.rows` stays the worker list for counts, approvals and the
JSON envelope.

## Approvals

`approvalsFile` delegates to `approvals.approvalsFile` unless an explicit
fixture/env path is set. A fixture directory passes `{ dir }` to the engine so
the decision log does not land inside `approvals.json`; a non-standard file name
passes an env object with `ROOSTR_APPROVALS` plus the directory for the log.
`approvalState` expires stale items and `approvalAction` goes through
`decideApproval`; big-decision items still refuse the local passkey-less path.

## Right-click and kill

The menu is drawn inside the frame under a separator, so it never hides the
rows or fights the cursor. Each row carries its visible index in the hit
region, and button 2 selects that row and opens the menu. Disabled items name
why: no session to resume, no pid on record, no command on record, dormant T3.
`verifyProcess` needs a live pid whose `/proc` command line (or `ps` fallback)
contains the recorded command before `SIGTERM`.

## Visual

Header zones are counts, state counts, host memory (`mem … free · swap …`),
clock and build. Under 110 columns the crew name and long count form give way;
under 90 the state words collapse to glyph counts, so the clock survives 80
wide. State and owner never drop; optional columns go in this order: tag, ctx,
tokens, cost, id, model, effort, RAM.

`[A approvals]` sits early enough to survive 80 columns. `[B backups]` labels
the viewer-layout view, which points at Sessions for a closed tab.

## Tests

`test/tui-overhaul.test.js` covers:

- orchestrator-only top level, child blocked/failed counts, default expansion
  for one and many, click fold regions;
- orphan grouping under head-honcho and `parentId` winning over the legacy
  string;
- tasks.json title, basename fallback, the 48-cell cut and the path line only
  on an expanded child;
- stock-install approval queue resolution, decision through the engine, the
  decision log, and an empty queue;
- every right-click item, disabled reasons, kill refusals (dead pid, command
  mismatch, missing pid/command), and a dormant T3 thread;
- 80x24 and 200x60 frames (line count, cell width, columns, tree levels, path,
  clock) and no `no agent panes`;
- empty state, B backups/Sessions wording, always-on A approvals, and registry
  role/parent persistence.

## Verification

- `node --test test/tui-overhaul.test.js`: 17 pass, 0 fail.
- `node --test test/board.test.js test/registry.test.js`: 144 pass, 0 fail.
- `node --test test/worker-first-tui.test.js test/backup.test.js test/approval-suggestions.test.js`:
  39 pass, 0 fail.
- `env -u HERDR_ENV ./verify.sh`: every check passes except one unit test,
  `t3mcp: runner: no token means ssh and never touches fetch`.

The one failure is pre-existing and environment dependent: this machine has
`~/.roostr/t3-mcp-token`, while the test points `ROOSTR_STATE_DIR` at an empty
fixture, so `tokenState` still finds the home token and the runner tries MCP
(`fetched` 1, expected 0). The same test fails on `main` under the same
condition. Everything else in `verify.sh` is green: dashboard, web, manifest,
dependency audit, public hygiene, no em dashes, no shell execution, and the
standalone smoke run.

`dashboard/node_modules` and `web/node_modules` are relative symlinks to the
main checkout's installed trees; they are untracked and do not change the repo.
No commit or push was made.

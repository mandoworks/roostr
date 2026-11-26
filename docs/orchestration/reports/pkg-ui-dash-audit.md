# Dashboard UX audit: Skills, Approvals, Models and Sessions

Models is the healthiest of the four panels: its main surface is evidence rather
than a decision, its error state is the only one with an inline Retry, and its
empty state names the action that fixes it. Approvals is the riskiest: three
independent P1s, since one click decides a big decision, one click widens the
auto-approval policy, and one notification link never lands on the panel at all.
Sessions owns the single most destructive bug, because the restore button on a
versioned backup row restores the newest version instead, with `--yes` and no
confirmation. The highest value next package is one control-UI pass,
`pkg-ui-dash-panels`, that makes every write name its exact target and confirm
before it runs, starting with Sessions restore and Approvals decisions.

## Scope and method

Read only review of the private control dashboard as it stands at HEAD. I read
`dashboard/public/control/index.html`, `app.js`, `style.css`, and the four
bridges under `dashboard/src/`, then traced each client call into
`dashboard/src/app.js` and the core module it uses. I did not open the running
dashboard, did not prompt for a passkey, and performed no writes. Findings are
ranked by consequence, not by screen order.

Every path below is repo relative. No ids, approval contents, session handles or
secrets are reproduced. Where a raw value matters, it is shown as a shape such as
`s_9f2...`.

## What already works

- Models: the unavailable state renders the server error plus a Retry button
  (`app.js:2521-2536`), and the empty state says "pin one to route the next
  spawn" (`app.js:2555-2560`).
- Sessions: the banner says rows come from the registry, warns that nothing
  executes, and names `roostr attach` (`index.html:286-290`). Each row has a
  Copy command action tied to that row (`app.js:2184-2200`).
- Skills: the banner explains unverified versus verified and the 3 skill attach
  cap (`index.html:341-344`). Each card has an on-demand diff and a copyable
  pointer line (`app.js:3188-3205`, `:3123-3135`).
- Approvals: the card shows risk, host, requesting agent, command, cwd and age,
  and suggestions show the match with approval and denial counts
  (`app.js:2777-2840`, `:2842-2876`).
- The monitor already has the right confirmation pattern for a destructive act:
  typing the pane id before Close (`index.html:374-382`). The four panels do not
  reuse it.

## State coverage

| Panel | Empty | Loading | Ready | Error | Blocked |
|---|---|---|---|---|---|
| Skills | Names import and URL (`app.js:3253-3258`) | Placeholder text only, no busy state | Cards with checks, compliance, pointer, actions | "Skill library unavailable", Refresh in toolbar only (`app.js:3240-3248`) | Unverified badge on each card, no queue view |
| Approvals | "No approvals." with no direction (`app.js:2932-2936`) | Previous list stays until fetch returns | Cards plus suggestions | "Approvals unavailable." (`app.js:2911-2922`) | Expiry shows raw `denied-timeout`; authority refusal appears only after a click |
| Models | Configured rows plus a pin hint, or "No model configured." (`app.js:2555-2567`) | Placeholder text only | Sortable table | Message plus inline Retry (best of the four) | Disabled row still offers Pin, refusal becomes a row warning |
| Sessions | Names `roostr attach` and `roostr spawn` (`app.js:2123-2128`) | Status says loading, body stays blank | Table with copy and log tail | First load error is shown; later failures keep stale rows (`app.js:2222-2233`) | Not applicable; restore failure writes to `orchestration-status` |

## At 375, 768 and 1440

| Width | What happens |
|---|---|
| 375 | The top bar wraps to about three sticky rows; the five page pills do not wrap and the Skills pill is clipped by `body { overflow-x: hidden }`. Sessions and Models tables scroll horizontally to reach their actions. The decision log table has no scroll wrapper, so its right columns are clipped. Most row actions are 36px high and chips are 30px. |
| 768 | Single column layout, so the four pages are one card under the top bar; tables still scroll on Models, and the top bar is one or two rows. Page pills fit at this width. |
| 1440 | Page cards are centered at a maximum of 1368px, tables fit, and all tabs are visible. The Monitor view uses the 360px sidebar plus main grid. |

Now the findings, ranked by consequence.

## P1: a write or a blocked state can go wrong

### DASH-1 Sessions restore ignores the version on the row

- Screen: Sessions, Workspace Backups.
- Evidence: `dashboard/public/control/app.js:1350-1363` builds one row per backup
  version and shows `v${b.version}`, but the button calls
  `restoreWorkspace(b.workspaceId || b.label, 'backup', restoreBtn)`.
  `restoreWorkspace` posts only `{ workspace, mode }` (`app.js:1233-1253`), so
  `body.version` is undefined and the bridge omits `--version`
  (`dashboard/src/sessions-bridge.js:220-259`). The CLI then restores the latest
  version with `--yes`.
- What a person sees now: a row labelled `v1 | 4 panes` and a Restore Backup
  button that actually rebuilds the workspace from the newest backup. There is no
  confirmation and no statement of which version will be used.
- Smallest fix: send `version: b.version` from the row, and open a confirm dialog
  that names workspace, version and pane count before the POST. The server route
  already forwards `body.version` (`dashboard/src/app.js:1083-1090`), so this is
  a client-only change.
- Proving check: a client test asserts the v1 row posts `{ workspace, mode:
  'backup', version: 1 }`, and the dialog text contains the version and pane
  count.
- Owns: `pkg-ui-dash-panels`.

### DASH-2 Approvals decides a big decision with one click

- Screen: Approvals, pending card.
- Evidence: Approve and Deny are plain buttons wired straight to the POST
  (`dashboard/public/control/app.js:2828-2830`, `:2945-2956`). The passkey
  session alone is enough to decide; unlike Skills verify there is no fresh
  step-up (`dashboard/src/app.js:400-414`).
- What a person sees now: a red BIG-DECISION badge, a command, and two adjacent
  buttons. One stray click runs the command or denies the worker. The note field
  sits in the same flex row as Approve and Deny, so a misplaced tap decides.
- Smallest fix: reuse the typed confirmation dialog pattern from Close pane
  (`index.html:374-382`) for both decisions, showing risk, host, command, cwd and
  the note. For BIG-DECISION, require a short typed word such as APPROVE. A fresh
  passkey step-up is a policy change for `pkg-p6-approval-integrity`, not a UI
  fix.
- Proving check: a source or DOM test asserts both buttons open the dialog and
  the confirm button stays disabled until the word matches.
- Owns: `pkg-ui-dash-panels`.

### DASH-3 Approvals suggestion Accept widens the policy silently

- Screen: Approvals, Suggested allows.
- Evidence: Accept posts immediately (`dashboard/public/control/app.js:2860-2889`);
  the server writes an exact auto-approval rule through
  `approvePolicy.addRule` (`src/approval-suggestions.js:219-236`). The UI says
  only "Suggested allows" and "Accept". Ignore also writes state with no undo and
  no list of ignored matches.
- What a person sees now: a recommendation with counts and confidence, and a
  blue Accept button. Nothing says that future matching routine approvals will
  run without a decision, or that Ignore is not shown again.
- Smallest fix: rename the section to "Auto-approve these commands", add one line
  stating the consequence, and put Accept behind a confirmation that names the
  exact command. Add an Ignored list with Restore.
- Proving check: a DOM test asserts the consequence sentence is present and
  Accept opens a confirm step; a bridge test asserts Ignore can be reversed.
- Owns: `pkg-ui-dash-panels` (copy and confirm), `pkg-dash-panel-signals`
  (ignored list endpoint if needed).

### DASH-4 The BIG-DECISION notification link never opens Approvals

- Screen: notification deep link into the dashboard.
- Evidence: the push payload uses `/agents/control/#approvals`
  (`dashboard/src/approvals-bridge.js:193`). The client parses only the `select`
  query parameter (`app.js:27-39`), has no `hashchange` listener, never writes the
  hash in `setPageView` (`app.js:2381-2407`), and boots with
  `setPageView('monitor')` (`app.js:4187`).
- What a person sees now: tapping the alert opens Monitor. If the dashboard is
  already open on another page, the hash changes nothing. The pending approval is
  below the fold on a different panel.
- Smallest fix: map `#approvals`, `#sessions`, `#models` and `#skills` to
  `setPageView` on load and on `hashchange`, and write the hash on tab click. This
  is also the routing item already assigned to `pkg-ui-orch-hierarchy`.
- Proving check: open `/agents/control/#approvals` and assert the Approvals pill
  is active and the card is open; click each tab and assert the hash follows.
- Owns: `pkg-ui-orch-hierarchy` (planned); do not duplicate in a second worktree.

### DASH-5 A failed Skill import loses the file and the reason

- Screen: Skills, import toolbar and scan results.
- Evidence: batch import reduces the server's `errors` array to a count
  (`dashboard/public/control/app.js:3317-3323`). The bridge returns
  `{ path, error }` per failure (`dashboard/src/skills-bridge.js:166-170`). Single
  import sets the status to `importing...` (`app.js:4077`) and its catch block is
  empty (`app.js:4087-4089`), so the toolbar stays on `importing...` while the
  global banner shows the message.
- What a person sees now: `imported 7, 2 failed` with no names, or `importing...`
  forever after one bad path. The only evidence is a banner at the top of the
  page, far from the form.
- Smallest fix: render one row per `errors[]` entry with the path and message,
  keep the failed paths ticked, and set the status in `finally` to `import
  failed, 2 files` rather than leaving the in-progress text.
- Proving check: a DOM test with a rejected batch asserts both failing paths and
  messages are rendered, and that `#skills-status` no longer says `importing...`.
- Owns: `pkg-ui-dash-panels`.

## P2: the next action is unclear, a value is unreadable, or mobile breaks

### DASH-6 Models Pin defaults to the fast tier

- Screen: Models, row actions.
- Evidence: `pinTargets` always puts `tier fast`, `tier balanced` and
  `tier reasoning` first (`app.js:2336-2342`). The select is built with no empty
  option (`app.js:2477-2485`), so its value is `tier:fast` before the user does
  anything. Pin reads `select.value` immediately (`app.js:2684-2690`).
- What a person sees now: a select showing `tier fast` and a live Pin button. One
  click routes the fast tier to that model with no confirmation or success
  target. Disable has a matching scope problem: the row shows tool and effort, but
  `toggleModelDisabled` sends only `{ model, disabled }` (`app.js:2700-2709`), so
  disabling from one tuple disables that model everywhere.
- Smallest fix: prepend a disabled "Choose target..." option, start Pin disabled,
  include the chosen target in the success status, and label the toggle "Disable
  everywhere" or scope it to the row.
- Proving check: assert the first option has an empty value and is disabled, Pin
  is disabled until a target is chosen, and the toggle label states its scope.
- Owns: `pkg-ui-dash-panels`.

### DASH-7 The Sessions tab hides saved sessions, backups and restore

- Screen: Sessions page.
- Evidence: `body.page-sessions #orchestration-details { display: none }`
  (`dashboard/public/control/style.css:1163-1168`). The saved sessions, backups,
  orchestration tasks and both restore controls live in that card
  (`index.html:230-249`). The Sessions page opens only `#sessions-details`
  (`app.js:2394-2397`).
- What a person sees now: the page named Sessions shows active sessions only. The
  saved session resume and backup restore UI is on Monitor, below the pane
  detail, collapsed by default.
- Smallest fix: stop hiding `#orchestration-details` on the Sessions page, or move
  the saved sessions and backups sections into the Sessions card and keep one
  restore entry point. If the split is intentional, rename the tab to Active
  sessions and link to the restore drawer.
- Proving check: load `#sessions` and assert the restore form and backup rows are
  in the document and visible.
- Owns: `pkg-ui-orch-hierarchy` (page structure) with `pkg-ui-dash-panels` for
  the copy.

### DASH-8 Tables do not become cards at 375, and the decision log is clipped

- Screen: Sessions active table, Models table, Approvals decision log.
- Evidence: all three are built as plain tables with no `data-label`
  (`app.js:2136-2211`, `:2575-2616`, `:2745-2774`). The scroll wrapper covers the
  first two (`style.css:999-1004`), but the decision log sits in
  `#decision-log-content.audit-list`, which has no overflow (`index.html:276-281`,
  `style.css:530-545`). `body` has `overflow-x: hidden` (`style.css:21-25`), so
  the decision log is clipped, not scrollable.
- What a person sees now: on a phone, Sessions and Models need horizontal scroll
  to reach Copy command or Pin, and the decision log loses its right columns with
  no way to reach them.
- Smallest fix: reuse the card mode already shipped on the public site
  (`web/public/style.css:389-451`): wrap the decision log, add `data-label` to
  every `td` in the three builders, and switch to labelled cards under 720px.
- Proving check: at 375, `document.scrollingElement.scrollWidth` equals the
  viewport width, and every header label has a matching `data-label` count.
- Owns: `pkg-ui-dash-panels`.

### DASH-9 The 375px top bar clips the Skills tab

- Screen: all four pages, top bar.
- Evidence: `#page-tabs` is an inline flex with no wrap and no shrink
  (`style.css:1129-1133`); the five pills total roughly 390px. The topbar allows
  wrapping between groups (`style.css:33-54`) but not inside the nav, and `body`
  clips overflow (`style.css:21-25`). The top bar is sticky, so the wrapped rows
  also consume the first screen.
- What a person sees now: at 375px the last pill is cut off, so Skills is not
  reachable by tap; the top bar takes about three rows before content starts.
- Smallest fix: under 480px, turn `#page-tabs` into a wrapping row or a single
  select, and keep the brand plus sign out on one row. This is already the Wave 1
  top bar objective.
- Proving check: at 375, every `.page-pill` has a right edge inside the viewport,
  and the top bar height is one or two rows.
- Owns: `pkg-ui-orch-hierarchy` (planned).

### DASH-10 A page change does not move focus or scroll the panel into view

- Screen: all four page tabs.
- Evidence: `setPageView` toggles body classes, sets `aria-pressed`, opens the
  target `<details>` and starts a fetch (`app.js:2381-2407`). It never scrolls,
  never focuses, and never announces the change.
- What a person sees now: on a phone, tapping Models or Approvals while scrolled
  down can leave the viewport past the end of the newly shown card, so the screen
  looks unchanged. Keyboard focus stays in the top bar.
- Smallest fix: after the class swap, call `card.scrollIntoView({ block:
  'start' })` and focus the card summary or its first heading.
- Proving check: after a tab click, `document.activeElement` is inside the shown
  card or the card top is within the viewport; assert the hash also updates.
- Owns: `pkg-ui-orch-hierarchy` (planned).

### DASH-11 Models provider health is never rendered

- Screen: Models, provider strip.
- Evidence: the client accepts only an array,
  `Array.isArray(r.providers) ? r.providers : []` (`app.js:2310-2316`), but the
  report returns an object `{ direct, t3 }` (`src/model-stats.js:474-484`,
  `:424-431`). `renderProviderStrip` then prints `provider health: no report`
  (`app.js:2409-2426`).
- What a person sees now: the strip always says `provider health: no report`,
  even when direct tools are configured and T3 providers answered. A status
  region that never varies is worse than no region.
- Smallest fix: normalize `providers.direct` and `providers.t3.providers` into
  the list the strip expects, and label direct tools separately from T3
  providers.
- Proving check: feed `normalizeModelsPayload` a fixture shaped like the real
  report and assert at least one badge is produced.
- Owns: `pkg-ui-dash-panels`.

### DASH-12 Models collapses configured, observed and provisional evidence

- Screen: Models table and status line.
- Evidence: the report marks config-only rows `configured: true`
  (`src/model-stats.js:342-349`) and reports `sources: { ledgerRows,
  summaryRows }` (`:356-361`). `normalizeModelsPayload` drops both
  (`app.js:2304-2325`), then `normalizeModelStat` sets `evidence: true` for every
  stat row (`app.js:2283`). Every row gets a confidence badge; only the
  synthesized config rows also get the "no evidence yet" hint
  (`app.js:2466-2472`). `rework` and `lastUsedAt` are normalized but never
  rendered (`app.js:2279-2281`).
- What a person sees now: a configured model with 0 runs and a ledger model with
  2 runs can both read "low confidence"; only the synthesized rows get the "no
  evidence yet" hint. A summary-derived row looks identical to a ledger row, and
  a model used a month ago looks as current as one used an hour ago. The default
  sort is runs, so the most-used row reads as the best row.
- Smallest fix: render an explicit source marker: `configured (no runs)`,
  `observed (ledger)` or `provisional (summary)`, using `configured` and
  `sources`; show `last used` from `lastUsedAt`.
- Proving check: a fixture with `sources.summaryRows > 0` and one with a
  configured row assert the three distinct labels, and no row says "low
  confidence" when it has zero runs.
- Owns: `pkg-dash-panel-signals` (payload) and `pkg-ui-dash-panels` (labels).

### DASH-13 Models missing values are `?` and sub-cent costs show as `$0.00`

- Screen: Models table, first-try and $/pass columns.
- Evidence: `passTd` and `costTd` write a literal `?` when the value is null
  (`app.js:2459`, `:2463`). Cost per pass is `toFixed(2)`, so a real cost below
  half a cent renders as `$0.00`. Unknown effort defaults to `?` (`app.js:2275`).
  Model names are forced onto one line (`style.css:1381-1383`) inside a nowrap
  actions cell (`style.css:1390-1392`).
- What a person sees now: `?` looks like a parse bug rather than "no data", a
  cheap model looks free, and a long model name pushes Pin and Disable off screen
  on a phone.
- Smallest fix: use a muted `n/a` for missing pass and cost, format cost with
  more precision below $0.01, and allow the model cell to wrap with
  `overflow-wrap: anywhere` while keeping numbers right aligned.
- Proving check: a fixture with null pass and cost asserts `n/a`; a $0.004 pass
  cost asserts a nonzero sub-cent value, not `$0.00`; assert no
  `white-space: nowrap` on `.models-model`.
- Owns: `pkg-ui-dash-panels`.

### DASH-14 Skills cannot raise the 8 KB import budget

- Screen: Skills, import form and size failure.
- Evidence: the form has only path and subdirectory (`index.html:345-352`). The
  bridge calls `lib.importSkill(input, { subdir, actor })` and never passes
  `maxBytes` (`dashboard/src/skills-bridge.js:77-86`), although the library
  accepts it (`src/skill-library.js:501-514`) and the CLI exposes `--max-bytes`
  with a 64 KB hard cap (`src/skill-library.js:61-70`, `:1044`).
- What a person sees now: a large but legitimate skill fails with "SKILL.md is N
  bytes, over the 8192 byte limit". The banner names the limit but the panel has
  no way to raise it, and the scan row shows bytes with no flag for over budget.
- Smallest fix: add an optional numeric `max bytes` field (blank means 8192),
  pass `maxBytes` through the bridge, and mark scan rows over the current budget.
- Proving check: a bridge test asserts `maxBytes` reaches `importSkill`; a DOM
  test asserts the field exists and the help text names the 8 KB default and
  64 KB cap.
- Owns: `pkg-dash-panel-signals` (bridge) and `pkg-ui-dash-panels` (form).

### DASH-15 The Skills review queue is not rendered before a step-up

- Screen: Skills, count badge and Verify buttons.
- Evidence: the server exposes `/agents/api/skills/queue` returning name, source,
  hash, bytes, createdAt and checks (`dashboard/src/skills-bridge.js:55-58`,
  `src/skill-library.js:659-679`). The client never calls it. The badge counts
  only the latest unverified revision and has no label (`app.js:3251-3252`).
  During the passkey prompt there is no status update (`app.js:3029-3046`).
- What a person sees now: a bare number next to "Skills Library", and a Verify
  passkey button per card. To know what is pending you expand every card; while
  the passkey dialog is open the page looks idle.
- Smallest fix: render a queue summary above the library from `/queue` with
  name, bytes, age and hash prefix, label the badge "N pending", and set
  `skillsStatus('waiting for passkey...')` before `requestStepUp`.
- Proving check: assert `/queue` is fetched and each pending item appears; assert
  the status text changes before the credential call.
- Owns: `pkg-dash-panel-signals` and `pkg-ui-dash-panels`.

### DASH-16 Skill Disable and Untrust are unguarded while Trust and Verify are not

- Screen: Skills card actions.
- Evidence: Disable and Untrust call `postSkill` immediately with no confirm or
  step-up; Trust passes `stepUp: true` (`app.js:3144-3145`). The bridge enforces
  a fresh passkey only when trusting, not when untrusting (`trusted !== false &&
  !steppedUp`, `dashboard/src/skills-bridge.js:196-206`).
- What a person sees now: the guarded, additive direction asks for a passkey; the
  destructive directions are one click. Disabling a skill that tasks already
  reference can break them, and Untrust demotes every revision of a source.
- Smallest fix: add a confirmation to Disable and Untrust naming the affected
  tasks or source, or require the same step-up for Untrust.
- Proving check: a DOM test asserts both actions open a confirm; a bridge test
  asserts untrust without a step-up is refused if the policy is tightened.
- Owns: `pkg-ui-dash-panels` and `pkg-dash-panel-signals`.

### DASH-17 Approvals mixes decided and pending, and hides expiry and auth basis

- Screen: Approvals list and card header.
- Evidence: the client requests `status=all` (`app.js:3365-3370`) and renders
  every card in server order (`app.js:2924-2941`). That order puts big decisions
  first, then oldest first, regardless of status (`src/approvals.js:982-993`).
  The status line shows status and request age only (`app.js:2790-2792`), never
  `expiresAt` or `owner`. The decision log columns are Time, ID, Status, Decided
  by, Note (`app.js:2749-2765`), so `authType` and `actorAuth` recorded by the
  engine (`src/approvals.js:472-481`) never appear in the UI.
- What a person sees now: a decided big-decision card can sit above a live
  routine approval, the badge says pending while the top card has no buttons,
  and `3h ago` is the request age even for an expired one. The log does not show
  whether a decision came from a token or a passkey.
- Smallest fix: group Pending above Decided, state the sort rule in one line,
  show `expires in X` for pending and `expired X ago` for `denied-timeout`, and
  add an Auth column reading `actorAuth`.
- Proving check: a fixture with one decided big-decision and one pending routine
  asserts pending renders first; a decision with `authType: token` asserts
  "token" appears.
- Owns: `pkg-ui-dash-panels`.

## P3: polish

### DASH-18 Cross panel accessibility

- Screen: all four panels.
- Evidence: there is no authored `:focus-visible` rule anywhere in
  `style.css`, so focus relies on the user agent default on filled dark buttons.
  `.small` is 36px (`style.css:130-134`), chips are 30px (`:735-743`) and tab
  pills are 32px (`:600-608`), below the 40px touch target. The approval note
  input has a placeholder but no label (`app.js:2822-2827`); the skill attach
  select has no label (`app.js:3151-3161`); provider badges explain themselves
  only through `title` and are not focusable (`app.js:2420-2425`). Model sort
  buttons do not set `aria-sort` (`app.js:2587-2605`). The routine risk badge is
  `#1a1a1a` on `#b26a00` at 0.7rem, about 4.11:1 (`style.css:1074-1077`).
- What a person sees now: keyboard users can lose the ring, screen readers get
  unnamed controls and no provider reason, and the routine label is low contrast.
- Smallest fix: one `:focus-visible` token, `aria-label` on both inputs,
  `tabindex="0"` plus an accessible name on title badges, `aria-sort` on sortable
  headers, 40px minimum on touch layouts, and a darker routine badge.
- Proving check: tab through each panel and assert every focusable has a name;
  run the contrast pair above against 4.5:1.
- Owns: `pkg-ui-dash-panels`.

### DASH-19 Raw ids, inconsistent count badges and stale loading states

- Screen: Sessions, Skills, Approvals, Models.
- Evidence: backup rows print the raw ISO `capturedAt` (`app.js:1353`); saved
  session rows print `sid.slice(0, 14)` with no label (`app.js:1291`);
  orchestration tasks print `id: title ()` even when the parenthetical is empty
  (`app.js:1393`); skill cards print a bare 12 character hash prefix
  (`app.js:3093`). The four count badges mean different things: approvals uses
  pending (`app.js:2926`), skills uses pending (`:3252`), sessions uses loaded
  rows (`:2096-2099`), models uses total tuples (`:2548`). A failed
  `refreshActiveSessions` after a successful load keeps the old rows and stamps
  them with the current time (`app.js:2218-2233`); `refreshSessions` returns
  silently on failure (`:1486-1495`). A failed resume has no row marker: the catch
  block is empty (`app.js:1459-1483`) and the only trace is the global banner at
  the top of the page.
- What a person sees now: `2026-11-26T07:06:00.000Z`, `s_9f2c...`, `t-42:  ()`,
  and `Approvals 0` above a list of cards. Stale sessions look freshly updated,
  and a resume that failed below the fold looks like it worked.
- Smallest fix: format dates with `toLocaleString`, label id cells, omit empty
  parentheticals, label each badge (`3 pending`, `12 rows`), set an explicit
  `last updated` or error flag instead of the current clock on stale data, and
  write a per-row "resume failed" note.
- Proving check: fixtures with an ISO date, a truncated id and an empty task
  tuple assert no `T`/`Z`, a label, and no empty `()`. A failed refresh asserts an
  error string.
- Owns: `pkg-ui-dash-panels`.

### DASH-20 Sessions rows do not mark orchestrator versus worker

- Screen: Sessions active table.
- Evidence: the columns are Owner, Tool, Host, State, Task, Session, Resume,
  Actions (`app.js:2138`), and Owner renders `s.name` plus the raw `s.id`
  (`app.js:2150-2159`). No role badge or lead/worker grouping is derived from the
  registry.
- What a person sees now: an orchestrator and its worker read the same. On a busy
  board the lead is not distinguishable from the row it dispatched.
- Smallest fix: add a role badge from the registry owner or orchestrator flag and
  sort leads first, matching the monitor hierarchy work.
- Proving check: a fixture with one orchestrator and one worker asserts
  different badges and ordering.
- Owns: `pkg-ui-orch-hierarchy` (planned).

## Panel checks against the brief

| Question | Answer | Finding |
|---|---|---|
| Skills: are scan, multi-select, single import, verify, disable and diff present? | Yes. Scan ticks new items, diff loads on demand, disable is one click, verify needs a passkey. | DASH-16 |
| Skills: are the 8 KB default and `--max-bytes` explained? | No field, no copy, no bridge pass through. | DASH-14 |
| Skills: is the review queue clear before a step-up? | No. `/queue` exists but is unused; the badge is a bare number. | DASH-15 |
| Skills: does a failed import name the file and reason? | No for batch (count only) and no for single (stuck status). | DASH-5 |
| Approvals: are actor and auth type visible before a decision? | Only the requester agent is on the card; the deciding identity is in the topbar and the auth basis never appears on the card or in the decision log. | DASH-17 |
| Approvals: do blocked or expired approvals explain themselves? | Expired shows `denied-timeout` and the machine wording `system:ttl: Expired after TTL without approval`; an authority refusal appears only after a click in the global banner. | DASH-17 |
| Approvals: is the queue order clear? | No. Big decisions first, then oldest, with decided rows mixed in. | DASH-17 |
| Approvals: do decisions, note and policy suggestion work? | They work, but both decisions and Accept are one click; the note is unlabelled. | DASH-2, DASH-3, DASH-18 |
| Models: are configured, observed and provisional evidence distinct? | No, all stat rows are flattened and `sources` is dropped. | DASH-12 |
| Models: are names and costs readable without the tooltip? | Names are nowrap; `?` stands for missing; sub-cent costs round to `$0.00`; provider reasons are title only. | DASH-13, DASH-18 |
| Models: are pin, disable, recommendation and empty state clear? | Empty state is the best of the four; Pin has a hidden default target; disable is global by model; recency is dropped. | DASH-6, DASH-12 |
| Sessions: is the resume command copyable and tied to its row? | Yes, per row, with a status confirmation. | None |
| Sessions: does a failed restore or resume leave a trace? | Restore writes `orchestration-status`; resume only the global banner at the top of the page. | DASH-19 |
| Sessions: are saved sessions and backups reachable from the Sessions page? | No, that card is hidden on the page and lives on Monitor. | DASH-7 |
| Sessions: does restore hit the chosen version? | No, it restores the latest for the workspace. | DASH-1 |
| Are orchestrator and worker distinguishable in these panels? | No in the Sessions rows. | DASH-20 |

## Verification

Run in this worktree, with no product code changed.

- `npm ci --prefix dashboard` was needed first because the worktree had no
  `dashboard/node_modules`. It is gitignored and matches the deployment README.
- `node --test dashboard/test/*.test.js`: 48 tests, 48 pass, 0 fail.
- `npm test --prefix dashboard`: 48 tests, 48 pass, 0 fail.
- `env -u HERDR_ENV ./verify.sh --public`: 1 check failed, outside this package.
  Section 5 public repo hygiene reports
  `docs/orchestration/ui-plan-2026-11-26.md:4` contains a machine path. That file
  is part of the task setup commit, is not owned by this report, and the same
  check passes for every other file. Dashboard tests, the manifest, the zero
  dependency audit, the em dash check and the standalone smoke all pass.

## Out of scope

The monitor hierarchy, the TUI, `src/board`, `src/registry` and the public web
pages were not audited or changed. This report is the only file written.

## Proposed next wave

Prefer two new packages. The routing and top bar items stay with the already
planned `pkg-ui-orch-hierarchy`, so do not open a second worktree that edits the
same three files.

| Package | Objective | Owns |
|---|---|---|
| `pkg-ui-dash-panels` (highest value) | Make every write in the four panels name its exact target and confirm before it runs, then make the panels readable at 375px with labelled controls. | `dashboard/public/control/index.html`, `dashboard/public/control/app.js`, `dashboard/public/control/style.css`, `dashboard/test/control-panels.test.js`, `docs/orchestration/reports/pkg-ui-dash-panels.md` |
| `pkg-dash-panel-signals` | Close the API to UI contract gaps so the panels can show provider health, evidence source, the byte budget, the review queue, the restore version and the decision signature. | `dashboard/src/skills-bridge.js`, `dashboard/src/sessions-bridge.js`, `dashboard/src/approvals-bridge.js`, `dashboard/src/models-bridge.js`, `dashboard/test/skills-bridge.test.js`, `dashboard/test/sessions-bridge.test.js`, `dashboard/test/approvals-bridge.test.js`, `dashboard/test/models-bridge.test.js` |
| `pkg-ui-orch-hierarchy` (already planned, not new) | Add hash routes, focus and scroll on page change, a one row 375px top bar, and an orchestrator marker in the sessions table. | `dashboard/public/control/*`, `dashboard/test/control-tree.test.js` |

Ordering note: `pkg-ui-dash-panels` and `pkg-ui-orch-hierarchy` both edit
`app.js`, `index.html` and `style.css`. Dispatch `pkg-ui-dash-panels` after the
hierarchy package merges, or fold the hierarchy items into it.
`pkg-dash-panel-signals` touches `dashboard/src/skills-bridge.js`, which
`pkg-p6-skill-integration` also owns, so rebase after that package or coordinate
its owner. The p6 approval package owns `src/approvals.js`, so the UI
confirmations above are the smallest safe fix and do not change decision
authority.

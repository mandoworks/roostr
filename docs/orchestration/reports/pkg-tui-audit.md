# TUI Redesign Audit: Clean, Minimal, Standalone-First (`roostr`)

**Scope:** Read-only audit of `src/board/{index,model,render,views,state,collect,viewer}.js`, `src/roostrd.js`, `src/runner.js`, `src/ram.js`, and the full TUI screenshot (`uploaded_media_1795671972390.jpg`).

---

## 1. Dead / Legacy Herdr UI to Strip or Demote

| UI Element | Current Location | Problem | Action |
|---|---|---|---|
| `[tags: off]` | `src/board/render.js:363`, `src/board/index.js:1279`, `src/board/collect.js:371` | Only drives Herdr pane label/token tagging (`herdr.renamePane`, `setDisplayAgent`, `setTokens`). Dead noise in standalone headless mode. | **Strip** from `menuBar` (keep `--tags` CLI flag as a no-op/Herdr-only opt-in). |
| `[edit task]` (`e` / task click) | `src/board/render.js:366,777,837,842`, `src/board/index.js:944,1076-1078` | Calls `herdr.renamePane(row.paneId, ...)`. On headless rows `paneId` is a registry ID, not a Herdr pane, causing errors/stuck prompts; never updates `registry.json`. | **Fix/Demote**: remove `[edit task]` button from `menuBar`; when `e` is pressed on a headless row, persist via `registry.updateStatus(row.paneId, { task })` (and ignore on synthetic orchestrator rows). |
| `[B backups]` (`R` / `B`) | `src/board/render.js:368`, `src/board/index.js:871,1296`, `src/board/views.js:697-770` | Herdr workspace layout backups (`herdr` optional). | **Strip** from `menuBar` (keep `roostr backups` CLI subcommand). |
| `[X respawn]` (`X`) | `src/board/render.js:369`, `src/board/index.js:834-869,1295` | Respawns a Herdr workspace (`model.home`); outside Herdr just flashes `"open the board in a workspace to respawn it"`. | **Strip** from `menuBar` (keep `roostr respawn` CLI subcommand). |
| `[L log]` (`L`) | `src/board/render.js:367`, `src/board/views.js:784` | Opens Herdr closed-tab session log (`logViewLines`), colliding conceptually with standalone `LogTailViewer` (`l` / `↵`). | **Replace** in `menuBar` with `[l logs]` bound to `LogTailViewer` (or omit when no worker selected). |
| `[f focus]` (`f` / double-click) | `src/board/views.js:555`, `src/board/render.js:804`, `src/board/index.js:965,1277,1470` | Calls `herdr.focusAgent(row.paneId)`, which is a no-op for headless workers. | **Omit** `[f focus]` button in `detailBox` when `r.mode === 'headless'` or `!model.herdrOnline`. |
| Header workspace name (`the-memorial-garden`) | `src/board/render.js:322-328` (`crewTitle`), `render.js:589` | Falls back to `model.rows.map(r => r.workspace)` when no `crew.json` is loaded, surfacing an unrelated Herdr workspace name in the top bar. | **Fix** `crewTitle(model)`: prefer crew name, else `model.scopeLabel` (when scoped) or `path.basename(process.cwd())`; never surface arbitrary Herdr workspace labels. |
| Duplicate summary counts in footer | `src/board/render.js:861-874` vs `render.js:582-604` | Footer repeats `77 workers · ● 2 working ○ 0 idle ■ 3 blocked ✓ 50 done · today $9.08 · via tokscale` which is already in line 0. | **Strip** duplicate counts and `today` spend from footer. |
| Noisy footer legend | `src/board/render.js:871-873` | Renders `23 panes hidden · p show · ? unknown · ≥ since board saw it · tinted = read from screen` on every frame. | **Strip** from footer (`? unknown`, `≥`, `tinted` already live in `? keys`; hidden Herdr panes need not be advertised in standalone mode). Keep a minimal footer: e.g. `↑↓ select · ↵ logs · D detail · S spawn · ? keys · q quit` (plus `retired (h)` if non-zero). |

---

## 2. Table Layout & Alignment

1. **Header vs. row indentation mismatch (`src/board/render.js:788-797`)**
   - Data rows begin with `mark` (`'▾ '` = 2 cells for orchestrators, `'   └ '` = 5 cells for children), whereas `head` (`cols.map(...).join(' ')`) has **0 leading spaces**. Every column header (`state`, `owner`, `worker`, `model`, `eff`, `ram`, `cost`, `ctx`, `tokens`) is shifted left by 2–5 columns relative to the cells below it.
   - **Fix**: Prefix `head` with `' '.repeat(indent + 2)` (matching `'   └ '` = 5 cells) and align orchestrator/child prefixes to a consistent gutter, or include the tree prefix width in the `state` column offset.

2. **`task line` header vs. wrapped task mismatch (`src/board/render.js:789,835`)**
   - `render.js:789` appends `task line` to the header whenever `view !== 'wrap'`, including `view === 'auto'`.
   - However, `render.js:835` computes `const below = view !== 'line' || taskWidth(r) > taskW;`, so in `auto` mode `below` is **always** `true` and tasks always render on the line below. The `task line` header sits over empty space.
   - **Fix**: Only append `task line` to `head` when `view === 'line'` (or allow short tasks to render inline in `auto` when they fit, and only show `task line` header if at least one row renders inline).

3. **`owner` duplicating `worker` + `[headless]` clutter (`src/board/render.js:55-59,167,176-191`)**
   - `COLUMNS` has `{ key: 'name', head: 'owner', max: 28 }` and `{ key: 'id', head: 'worker', drop: 5 }`.
   - When `entry.owner` is `null` (common for registry workers), `rowCells` falls back to `r.owner || r.name`, where `r.name === entry.id === r.paneId`. Thus `owner` prints `pkg-p3-t3-backend-adapter [headless]` and `worker` prints `pkg-p3-t3-backend-adapter` right next to it.
   - **Fix**:
     - Remove ` [headless]` (and ` [reported]`) suffix from `name` in standalone mode.
     - Rename/clarify columns: `worker` (`r.name` / `r.paneId`) and `owner` (`r.owner || '—'`, auto-dropped if all rows have no owner), instead of falling back `owner` to `r.name` and duplicating `paneId`.

4. **Orchestrator row collision & synthetic `head-honcho` noise (`src/board/model.js:318-335`, `src/board/render.js:115-126,815-834`)**
   - `buildTree` creates a synthetic `head-honcho` node (`row: null, synthetic: true`), and `orchestratorPseudo` fills it with fake `status: 'working'`, `statusFor: 0`, `statusExact: true`, `mode: 'headless'`, and `null` metrics.
   - `rowCells` renders `🐓 head-honcho · head-honcho` (truncated to `head-honch…` at `max: 28`) and `● working 0s · hb 0s`.
   - `render.js:827-831` bypasses `cols` alignment for `isOrch`, concatenating `${mark}${seg('state')} ${seg('name')}  ${summaryCell}` followed by `agent`, `effort`, `ram`, `cost` with single spaces—causing `77 workers · 25 blocked/failed` and `? ? ?` to collide with the `worker`, `model`, `eff`, `ram`, `cost` column headers.
   - **Fix**:
     - For synthetic orchestrator group headers (`e.node.synthetic`), render a clean group line: `${mark}🐓 ${node.name}  ${summaryCell}` (no fake `working 0s · hb 0s`, no `· head-honcho` role repeat, no `? ? ?` metric cells).
     - For real orchestrator rows, either align cells to `cols` or keep the summary cleanly separated without appending unaligned `?` cells.

---

## 3. Real Headless Metrics (`ram`, `ctx`, `tokens`, `cost`)

### Diagnosis
1. **Why `ram` shows `1M` for headless workers:**
   - `spawnHeadless` (`src/runner.js:350-356,381-387`) spawns `node supervise.js --exit ... -- <bin> ...` and immediately calls `samplePidRssKb(child.pid)` (`src/runner.js:149-165`), which reads `/proc/<pid>/status` `VmRSS` of **only the `supervise.js` wrapper PID** (not its descendant tree) at startup (~1–3 MiB).
   - During live TUI collection (`src/board/collect.js:247`), `paneRss(agents, now)` **only** measures `agents` (Herdr panes). It never calls `ram.treeRss(ramCache.table, entry.pid)` for `registryRows` (`mode === 'headless'`).
   - Meanwhile, `roostrd.js:629` (`sampleWorkerRss`) computes `ram.treeRss(table, w.pid)` but only broadcasts it over its Unix socket (`roostrd.js:679,690`); `src/board/collect.js` neither connects to `roostrd` nor writes/reads live `treeRss` for headless workers.
2. **Why `ctx` / `tokens` / `cost` show `?`:**
   - `headlessRow()` (`src/board/model.js:76-78`) hardcodes `ctx`, `tokens`, and `cost` to `{ v: null, src: 'unknown' }`.
   - Headless workers log to `~/.roostr/logs/<id>.log` without writing `~/.roostr/reports/<id>.json`, have no Herdr screen to scrape (`needsScreen` is skipped), and typically have `session: null` in `registry.json` so `tokscale.sessions[r.session]` cannot join them.

### Specification
- **Wire live `ram` in `src/board/collect.js`**: Refresh `ramCache` (`ram.processTable()`) every `RAM_TTL_MS` (10s) whenever there are Herdr agents **or** live headless workers with numeric `pid`. Compute `ram.treeRss(ramCache.table, entry.pid)` for each live headless worker and pass it into `buildModel` / `headlessRow` so `ram` reflects the full child process tree. Also update `samplePidRssKb` in `src/runner.js` to use `ram.treeRss` as its primary/tree-aware measurement.
- **Opportunistic `tokens` / `cost` + clean omission of empty columns**:
  - If `entry.session` matches `model.tokscale?.sessions?.[entry.session]` (or a report exists in `readReport(entry.id, now)`), populate `tokens` and `cost`.
  - In `fitColumns()` (`src/board/render.js:301`), **auto-omit** optional metric columns (`eff`, `ctx`, `tokens`, `cost`, `owner`) whenever **every** visible row has a `null` / `?` value for that column. Columns appear automatically when workers report real data, and vanish cleanly when all visible workers are headless without telemetry.

---

## 4. Minimal Detail Drawer (`detailBox` in `src/board/views.js:544-659`)

Currently `detailBox` unconditionally pushes 10+ rows (`owner`, `task`, `tool`, `state`, `ram`, `log tail`, `resume`, `role`, `about`, `usage`), rendering `?` for every missing field.

**Redesign rules for `detailBox`:**
- **Omit empty rows entirely**:
  - Omit `task` if `!r.task`.
  - Omit `about` if `!r.about`.
  - Omit `log tail` if `tail.length === 0`.
  - Omit `resume` if `!resume` (never print `resume fresh` when `ram` or `session` already indicates no session).
  - Omit `role` if `!r.role || r.role === r.name`.
  - Omit `usage` if `r.ctx.v == null && r.tokens.v == null && r.cost.v == null`.
  - Omit `ram` if `r.ram.v == null && !r.hibernated && !r.session`.
- **Omit `?` sub-segments within composite rows**:
  - `owner`: omit `· host ?` when `!r.host` (and omit `owner` row altogether if `!r.owner && !r.host`).
  - `tool`: only include `model <m>` when `r.model.v` is non-null and `effort <e>` when `r.effort` is non-null.
  - `state`: only include `· started <ago>` when `started` is non-null and `· heartbeat <ago>` when `heartbeat` is non-null.
  - Header `who`: omit `?` model placeholder when `r.model.v == null` (e.g. `(orchestrator)` instead of `? (orchestrator)`).
  - Buttons: omit `[f focus]` when `r.mode === 'headless'` or `r.synthetic` (or `!herdrOnline`).

---

## 5. Actionable Implementation Plan (3 Disjoint Work Packages)

### Package 1: `pkg-tui-strip-herdr`
- **Goal**: Strip dead/legacy Herdr UI from the live board, fix inline task editing for headless workers, and clean up header/footer.
- **Files**: `src/board/render.js`, `src/board/index.js`, `src/board/views.js`
- **Changes**:
  - `src/board/render.js`: Remove `[tags: ...]`, `[B backups]`, `[X respawn]`, `[L log]` from `menuBar` (replace `[L log]` with `[l logs]` or omit); fix `crewTitle(model)` to use crew name / `scopeLabel` / `path.basename(process.cwd())`; remove duplicate status counts, `today` spend, and noisy legend (`23 panes hidden`, `? unknown  ≥ ...`) from footer.
  - `src/board/index.js`: Update `e` / `edit` commit handler to call `registry.updateStatus(row.paneId, { task: text })` when `row.mode === 'headless'` instead of `herdr.renamePane`, and disallow editing synthetic orchestrator rows.
  - `src/board/views.js`: Move/keep Herdr-only shortcuts (`f`, `R/B`, `X`, `L`) clearly marked or omitted from primary help groups.
- **Tests**: `test/board.test.js` (verify `menuBar` items, `crewTitle` fallback, minimal footer, and headless task edit calling `registry.updateStatus`).

### Package 2: `pkg-tui-table-alignment`
- **Goal**: Fix table header/row alignment, `owner`/`worker` duplication, synthetic orchestrator row rendering, and auto-hide empty metric columns.
- **Files**: `src/board/render.js`, `src/board/model.js`
- **Changes**:
  - `src/board/render.js`: Align `head` with row `mark` width; only append `task line` to `head` when `view === 'line'` (or inline tasks are actually present); remove ` [headless]` suffix from `name`; separate `worker` (`r.name` / `r.paneId`) from `owner` (`r.owner || null`) without duplicating `paneId`; render synthetic orchestrator group headers cleanly without fake `working 0s · hb 0s` or colliding `? ? ?` cells; auto-omit optional columns (`owner`, `eff`, `ctx`, `tokens`, `cost`) in `fitColumns()` when all visible rows are null.
  - `src/board/model.js`: Keep `owner` distinct from `name`/`paneId` in `headlessRow` (`workspace` fallback no longer leaks into `crewTitle`).
- **Tests**: `test/board.test.js`, `test/tui-edges.test.js` (header/column alignment, `auto` vs `line` header, synthetic orchestrator line, empty-column omission).

### Package 3: `pkg-tui-headless-metrics-detail`
- **Goal**: Collect real child-tree RSS for headless workers and make `detailBox` minimal (no `?` lines).
- **Files**: `src/board/collect.js`, `src/board/model.js`, `src/board/views.js`, `src/runner.js`
- **Changes**:
  - `src/board/collect.js`: Refresh `ramCache` (`ram.processTable()`) for live headless workers (`mode === 'headless' && Number.isInteger(pid)`) and compute `ram.treeRss(ramCache.table, entry.pid)` into a `headlessRss` map passed to `buildModel`; pass `tokscale` session data if `entry.session` matches.
  - `src/board/model.js`: Prefer live `headlessRss[entry.id]` in `headlessRow` over stale `entry.rssKb`.
  - `src/runner.js`: Use `ram.treeRss` in `samplePidRssKb` so initial `rssKb` captures the child tree.
  - `src/board/views.js`: In `detailBox`, omit empty/`?` lines (`task`, `about`, `log tail`, `resume`, `role`, `usage`, `ram` when empty), omit `?` sub-segments (`host ?`, `model ?`, `effort ?`, `started ?`, `heartbeat ?`), and omit `[f focus]` for headless/synthetic rows.
- **Tests**: `test/board.test.js` (mocked `ram.processTable` verifying `treeRss` for headless worker, `detailBox` omitting empty/`?` lines and `[f focus]`).

TUI_AUDIT_DONE

# Report: `pkg-p2-board-split-and-tui-viewer`

## Summary

`src/board.js` (4,814 lines) is now a 38-line, 100% backward-compatible barrel.
The implementation moved into seven zero-dependency modules under `src/board/`:

| Module | Lines | Owns |
| --- | --- | --- |
| `src/board/state.js` | 188 | `TAGS`, `TAG_RE`, `SEP`, status glyphs/paint, `parseLabel`, `stripTag`, `assignTags`, `trackStatus`, `loadMemory`, `saveMemory`, `persistedStatus`, and the small shared helpers (`hash`, `pick`, `plainObject`, `debugLog`, `memFile`). |
| `src/board/model.js` | 502 | `buildModel` (registry-worker + optional Herdr join, host `PhysMem`/`swap` join), `selectAgents`, `needsScreen`, `headlessRow`, `sortRowsByRam`, `budgetState`, `fmtRam`, `fmtDuration`, `fmtTokens`, `fmtCost`, `shortModel`, `toJson`, `toJsonRows`. |
| `src/board/collect.js` | 406 | `collect`, `paneRss`, census + `/proc/meminfo` reader (`censusFile`, `parseMeminfo`, `readHostMem`), registry reader (`registryFile`, `readRegistry`), tokscale/burn forecast wiring (`newestLimits`), trust + sidebar/apply-tag helpers. |
| `src/board/render.js` | 956 | `render`, `rowCells`, `fitColumns`, `banner`, `menuBar`, `wsHeader`, `limitsLine`, height-priority region dropping, mouse hit-boxes. |
| `src/board/views.js` | 1,949 | `todayLines`, `hourChart`, `modelTableLines`, `backupLines`, `setupLines`, `setupState`, `helpLines`, `detailBox`, orchestration views, and the new `[A approvals]` view. |
| `src/board/viewer.js` | 191 | `LogTailViewer`, `attachInteractiveSession`, `buildResumeArgv`, `renderLogSplit`, `fitPanel`. |
| `src/board/index.js` | 1,303 | `runLive`, `runOnce`, `parseArgs`, `main`, and the in-loop `onKey`/`onClick`, `MOUSE_RE`, `isDoubleClick`, `copyToClipboard`. |

`src/board.js` re-exports every symbol from all seven modules, plus the historic
`surge` passthrough, so `require('./board')` is unchanged for every caller
(`src/init.js`, `bin/roostr`, `bin/crew-board`, tests, `scripts/load-test.js`).

## How the split was done

The original file interleaves functions that belong in different modules (for
example `stripTag`, `readRegistry` and `loadMemory` are adjacent but live in
state/collect/state). Rather than shuffle code by hand, I used a small,
token-aware splitter (kept out of the repo, in `/tmp`):

1. Chunk the file into top-level declarations, carrying each function's leading
   comment block with it.
2. Assign each name to a module from an explicit owner map.
3. Rewrite every bare reference to a name owned by another module into
   `_<owner>.<name>`, using a scanner that skips strings, template literals
   (including `${...}` interpolation), regex literals and comments, understands
   `...spread` vs member access, and expands object-literal shorthand.
4. Emit per-module `require`s (Node builtins, sibling `../*.js`, and the
   `_<owner>` siblings) and an `Object.assign(module.exports, {...})` footer.

Each module mutates `module.exports` instead of reassigning it, so the deliberate
cycles (`render` ⇄ `views`, `render`/`views` ⇄ `index`, `collect` → `model`)
resolve safely at call time.

## Behaviour preservation

- `node --test test/board.test.js`: 130 original tests pass.
- All 65 original `module.exports` keys are still present on the barrel
  (verified against `git show HEAD:src/board.js`); only `surge` needed an
  explicit passthrough because it was always an external re-export.
- `node --test test/*.test.js`: 574 tests pass.
- `bash verify.sh`: **ALL CHECKS PASSED**, including section 4 "zero dependency
  audit: every require is a Node builtin or a local file".
- Static checks confirm no missed or wrong cross-module rewrites.

## New features

### Standalone collapsible log-tail split (`Enter` / `l`)

`src/board/viewer.js` implements `LogTailViewer`: it `fs.watch`es
`~/.roostr/logs/<workerId>.log` and reads only new bytes with a byte-offset
`fs.readSync` into a bounded (default 500-line) ring buffer, stripping ANSI and
resetting on log rotation. `renderLogSplit(viewer, { width, height, side, ratio,
collapsed })` lays the tail out as a bottom strip or a right column of padded
cells; `runLive` opens/collapses it for the selected row on `Enter` or `l`
(`Esc` closes it, `q` tears the watcher down).

### Native CLI interactive TTY attach (`i`)

`attachInteractiveSession(worker, hooks)` (accepting either
`{ onBeforeSpawn, onAfterExit }` or the two-function
`(ttyPauseFn, ttyResumeFn)` shape) leaves the alt screen, turns raw mode off,
`spawn`s the worker's native CLI with `stdio: 'inherit'` in `worker.cwd`
(`opencode --session <id>`, `claude --resume <id>`, `kilo --session <id>`,
`agy --session <id>`), and restores the board when the child exits. `runLive`
binds it to `i` on the selected row using the row's `kind`/`session`/`cwd`.

### `[A approvals]` TUI tab

`src/board/views.js` reads the shared approvals queue from
`$ROOSTR_APPROVALS_FILE`/`<state>/approvals.json` (`loadApprovals`,
`approvalState`, `approvalLines`, `approvalAction`). Pending items show first
(oldest first), `a` approves and `x` denies, and `approvalAction` refuses any
`big-decision` item from the local TUI so passkey-gated work can only go through
the web UI. The tab is bound to `A`; the menu-bar item appears whenever the tab
is open or the queue has pending items, and the key legend documents `A`,
`l`/`↵`, `i` and `D`.

## Tests added (`test/board.test.js`, 130 → 135)

- `LogTailViewer` byte-offset reads, bounded ring buffer, ANSI stripping,
  rotation reset, and partial-line handling.
- `renderLogSplit` / `fitPanel`: bottom and right sizing, padding, collapse.
- `attachInteractiveSession`: per-tool resume argv construction, the no-session
  refusal, and a real spawn of a fake `opencode` on `PATH` that verifies the
  pause/resume hooks bracket the run for both call shapes.
- Approvals: ordering, local routine approval, big-decision refusal, and the
  `[A approvals]` render hit-boxes.

## Notes / follow-ups

- The approvals view deliberately reads the JSON queue directly and does not
  depend on `src/approvals.js` (owned by the approvals package, not present in
  this worktree); when that module lands the view can switch to its API without
  changing the TUI contract.
- `onKey`/`onClick` stay where the original had them, inside `runLive` in
  `src/board/index.js`, rather than being lifted to module scope.

VALENTIN_DONE

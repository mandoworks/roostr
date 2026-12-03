'use strict';
// src/board/index.js
// Part of the modular board (zero external dependencies). See src/board.js for
// the backward-compatible barrel that re-exports every symbol.


const fs = require('fs');
const path = require('path');
const child_process = require('child_process');
const herdr = require('../herdr');
const crewfile = require('../crewfile');
const checks = require('../checks');
const update = require('../update');
const { readReport, pruneReports, writeReport, appendUsage, USAGE: REPORT_USAGE } = require('../report');
const config = require('../config');
const orchestrator = require('../orchestrator');
const state = require('../state');
const sessions = require('../sessions');
const backup = require('../backup');
const sessionLog = require('../session-log');
const activeSessions = require('../active-sessions');
const ui = require('../ui');
const names = require('../names');
const recover = require('../recover');
const registry = require('../registry');
const stateDirResolver = require('../state-dir');

const _render = require('./render');
const _viewer = require('./viewer');
const _state = require('./state');
const _collect = require('./collect');
const _model = require('./model');
const _views = require('./views');

const DOUBLE_CLICK_MS = 400;

const RECOVER_CONFIRM_MS = 4000;

const IDLE_CONTINUE_MS = 10 * 60 * 1000;

// A second click on the same row inside the window focuses the worker. A single
// click only selects, so a stray click cannot take the terminal away.
function isDoubleClick(last, paneId, now, gap = DOUBLE_CLICK_MS) {
  return Boolean(last && paneId && last.paneId === paneId && now - last.at <= gap);
}

// ------------------------------------------------------------------ memory


function spawnCopy(cmd, args, text, stdin) {
  try {
    const child = child_process.spawn(cmd, args, { stdio: [stdin ? 'pipe' : 'ignore', 'ignore', 'ignore'] });
    child.on('error', () => {});
    if (child.stdin) {
      child.stdin.on('error', () => {});
      if (stdin) child.stdin.end(text);
    }
    return child;
  } catch (_) {
    return null;
  }
}


function copyToClipboard(text) {
  if (!text) return;
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  try {
    process.stdout.write(`\x1b]52;c;${b64}\x07`);
    process.stdout.write(`\x1b]52;c;${b64}\x1b\\`);
    process.stdout.write(`\x1b]52;p;${b64}\x07`);
    process.stdout.write(`\x1b]52;p;${b64}\x1b\\`);
    if (process.env.TMUX) {
      process.stdout.write(`\x1bPtmux;\x1b\x1b]52;c;${b64}\x07\x1b\\`);
    }
  } catch (_) {}
  try {
    const dir = state.stateDir();
    fs.writeFileSync(path.join(dir, 'copied-id'), String(text).trim() + '\n', 'utf8');
  } catch (_) {}
  // A missing tool is a no op: OSC 52 above already reached the clipboard.
  if (process.platform === 'darwin') {
    spawnCopy('pbcopy', [], text, true);
  } else if (process.platform === 'linux') {
    const child = spawnCopy('wl-copy', [text], text, false);
    if (child) child.on('error', () => spawnCopy('xclip', ['-selection', 'clipboard'], text, true));
  }
}


function orchestrationEnabled(cfg, opts) {
  if (process.env.ROOSTR_EXPERIMENTAL === '1' || process.env.ROOSTR_ORCHESTRATION === '1' || process.env.CREW_BOARD_EXPERIMENTAL === '1') {
    return true;
  }
  if (opts && (opts.orchestration || (opts.menu && opts.menu.orchestration))) {
    return true;
  }
  if (cfg && cfg.orchestration && cfg.orchestration.enabled) {
    return true;
  }
  return false;
}


const HELP = `roostr: standalone headless multi-agent orchestration and live worker board
        (no Herdr required; optional Herdr viewer via roostr attach --herdr)

usage: roostr [board] [options]
       roostr run --kind <tool> --task "<text>" [--cwd <dir>] [--owner <name>] [--model <m>] [--effort <e>] [--json]
       roostr wait [<worker-id>...] [--all] [--timeout <sec>] [--json]
       roostr daemon <serve|ensure|status|stop>
       roostr registry [--json] | registry <list|get|prune> ...
       roostr route "<task>" [--kind <k>] [--owns <p1,p2>] [--explain] [--json]
       roostr recommend "<task>" [--kind <kind>] [--effort <eff>] [--model <mod>] [--json]
       roostr tasks [--file <path>] [--crew <file>] [--json]
       roostr approval <request|wait|decide|list|policy> ...
       roostr share <status|enable|disable|sync|export|private|unprivate> ...
       roostr attach [--herdr|--t3] <worker-id>
       roostr t3 <capabilities|mcp-token> ...
       roostr skills <import|index|recommend|review|list> ...
       roostr summary [--json] [--days 30]
       roostr init [--dir <path>] [--orchestrator <name>] [--json]
       roostr board [options]
${REPORT_USAGE.replace(/^usage: /, '       ')}
       roostr spawn [--pane <id>] [--task <text>] [--kind <tool>]
       roostr outcome --run <id> --result pass|fail|blocked
       roostr template <role>
       roostr name [--language <lang>] [--count N]
       roostr backups [show|restore <label|id>] [--version N] [--layout even|saved|columns|rows] [--yes]
       roostr analytics [--days N | --today] [--by pane|model|kind|batch] [--json]
       roostr arena [--share] | arena export [--days N] | arena import --from <file>
       roostr sessions [--json]
       roostr log [--all] [--dir <path>] [--kind opencode|kilo|all] [--json] | log --resume <id> [--workspace <id|label>]
       roostr restore [--workspace <id|label|here|all>] [--yes] [--dry-run]
       roostr respawn [--workspace <id|label|here>] [--yes] [--force] [--keep-old] [--layout even|saved|columns|rows]

board options:
  --workspace <id|label>  only show workers in this workspace
  --crew <file>           use this crew file for every worker (default: find
                          .roostr.toml or .crew-board.toml above each worker's cwd)
  --tags tokens|label|metadata|off
                          how workers get their colour tag (default:
                          $ROOSTR_TAGS, else $CREW_BOARD_TAGS, else crew file [board] tags,
                          else label)
  --tags-scope here|all   which workers a label or metadata tag may change
                          (default: crew file [board] tag_scope, else here)
  --budget <dollars>      warn when a worker's cost nears this (a crew file
                          worker budget wins)
  --view auto|line|wrap|cards
                          task line beside its row when it fits, else under
                          it (auto, the default); always beside (line); or
                          always under (wrap)
  --all                   show every workspace and archived rows (default)
  --here                  only show the workspace or T3 conversation the board runs in
  --thread <id>           scope the board to this T3 conversation thread id (implies --here)
  --archived              also show archived rows (h toggles them in the TUI)
  --panes hide|show       legacy Herdr pane rows, hidden by default (p in options)
  --source <mode>         which jefas/workers to show: auto, t3, herdr, or all (J in TUI)
  --provider <name|off>   whose usage bars show, or off to hide them
  --subview <name|all>    sub-view inside the active provider, or all
  --interval <seconds>    refresh period, at least 2 (default 3)
  --sort ram              heaviest RAM first (a row with no reading sinks)
  --once                  print one frame and exit (no colour tags written)
  --backups               open on the backups view (the restore action uses this)
  --options               open on the options view (settings, tokscale, compaction)
  --orchestration         enable orchestration tools (or ROOSTR_ORCHESTRATION=1)
  --json                  print the JSON envelope (version, scope, summary, panes) and exit
  --json-rows             print only the worker rows array and exit (later flag wins)
  --no-update-check       never ask GitHub for a newer release (or ROOSTR_NO_UPDATE_CHECK=1)
  -v, --version           print the roostr version and exit
  -h, --help              this help
`;


function parseArgs(argv) {
  const o = {
    workspace: null, scope: 'all', crew: null, budget: null, tags: process.env.CREW_BOARD_TAGS || null, tagScope: null, view: 'auto',
    provider: null, subview: null, interval: 3, once: false, json: false, jsonRows: false, set: new Set(process.env.CREW_BOARD_TAGS ? ['tags'] : []),
    sort: null, showArchived: false, panes: process.env.ROOSTR_BOARD_PANES === 'show' ? 'show' : 'hide',
    source: process.env.ROOSTR_BOARD_SOURCE || 'auto',
    thread: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a !== '--crew' && a.startsWith('--')) o.set.add(a.slice(2));
    if (a === '--panes') o.panes = val();
    else if (a === '--source') o.source = val();
    else if (a === '--thread') { o.thread = val(); o.scope = 'here'; }
    else if (a === '--workspace') o.workspace = val();
    else if (a === '--here') o.scope = 'here';
    else if (a === '--all') { o.scope = 'all'; o.showArchived = true; }
    else if (a === '--archived') o.showArchived = true;
    else if (a === '--crew') o.crew = path.resolve(val());
    else if (a === '--tags') o.tags = val();
    else if (a === '--tags-scope') {
      o.tagScope = val();
      if (o.tagScope !== 'here' && o.tagScope !== 'all') throw new Error('--tags-scope must be here or all');
    }
    else if (a === '--provider') o.provider = val();
    else if (a === '--subview') o.subview = val();
    else if (a === '--view') {
      o.view = val();
      if (!_render.VIEWS.includes(o.view)) throw new Error('--view must be auto, line, wrap or cards');
    }
    else if (a === '--budget') {
      o.budget = Number(val());
      if (!(o.budget > 0)) throw new Error('--budget must be a positive number of dollars');
    }
    else if (a === '--interval') o.interval = Math.max(2, Number(val()) || 3);
    else if (a === '--sort') {
      const v = val();
      if (v !== 'ram') throw new Error('--sort must be ram');
      o.sort = v;
    }
    else if (a === '--once') o.once = true;
    else if (a === '--backups') o.backups = true;
    else if (a === '--options') o.options = true;
    else if (a === '--orchestration' || a === '--experimental') o.orchestration = true;
    else if (a === '--json') { o.json = true; o.jsonRows = false; }
    else if (a === '--json-rows') { o.jsonRows = true; o.json = false; }
    else if (a === '--no-update-check') o.noUpdateCheck = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (o.tags && !_render.TAG_MODES.includes(o.tags)) throw new Error('tags must be tokens, label, metadata or off');
  if (o.panes !== 'hide' && o.panes !== 'show') throw new Error('panes must be hide or show');
  if (!_collect.SOURCES.includes(o.source)) throw new Error('source must be auto, t3, herdr or all');
  return o;
}


function hereOpts(opts) {
  if (!opts || opts.scope !== 'here') return opts;
  const hereThreadId = opts.thread || process.env.T3CODE_THREAD_ID || null;
  const cwdBase = process.env.T3CODE_WORKTREE_PATH || process.env.T3CODE_PROJECT_ROOT || process.cwd();
  return { ...opts, hereCwd: path.resolve(cwdBase), hereThreadId };
}

async function runOnce(opts) {
  const mem = _state.loadMemory();
  let model = await _collect.collect(hereOpts(opts), mem);
  await checks.refresh(model.checkList, Date.now(), checks.MIN_INTERVAL_MS, {
    maxConcurrent: model.checkConcurrency,
    timeoutMs: model.checkTimeoutMs,
  });
  model = await _collect.collect(hereOpts(opts), mem);
  if (opts.jsonRows) {
    process.stdout.write(JSON.stringify(_model.toJsonRows(model), null, 2) + '\n');
  } else if (opts.json) {
    process.stdout.write(JSON.stringify(_model.toJson(model), null, 2) + '\n');
  } else {
    ui.setColor(ui.defaultColor(process.stdout));
    const width = Number(process.env.COLUMNS) || process.stdout.columns || 120;
    process.stdout.write(_render.render(model, { width, view: opts.view }) + '\n');
  }
  return 0;
}


// Mouse clicks arrive as SGR sequences: ESC [ < button ; x ; y M
const MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;


// Menu choices are remembered; a flag on the command line wins over them.
// Scope is not: every board starts on its own workspace.
function applyPrefs(opts, mem) {
  for (const k of ['tags', 'view', 'provider', 'subviews']) {
    // --subview is one provider's sub-view; do not let remembered per-provider
    // choices override an explicit flag.
    if (k === 'subviews' && opts.set.has('subview')) continue;
    if (!opts.set.has(k) && mem.prefs[k]) opts[k] = mem.prefs[k];
  }
}


function runLive(opts) {
  const out = process.stdout;
  ui.setColor(ui.defaultColor(out));
  // Keep the host terminal title in sync with the Herdr pane label.
  out.write('\x1b]0;🐓ROOSTR🐓\x07\x1b]2;🐓ROOSTR🐓\x07');
  const myPaneId = process.env.HERDR_PANE_ID || null;
  const ensurePaneName = () => {
    if (myPaneId) {
      herdr.renamePane(myPaneId, '🐓ROOSTR🐓').catch(() => {});
    }
  };
  ensurePaneName();
  const mem = _state.loadMemory();
  applyPrefs(opts, mem);
  const memo = { renamed: {}, display: {}, tokens: {} };
  opts.live = true;
  let model = null;
  let error = null;
  let busy = false;
  let queued = false;
  let timer = null;
  let selected = 0;
  let selectedPane = null;
  let edit = null;
  let help = false;
  let detail = false;
  let today = false;
  let backups = null;
  let logView = null;
  let respawn = null;
  let options = Boolean(opts.options);
  let setup = null;
  let orchestrate = null;
  let activePlanDir = mem.prefs.planDir || null;
  let headPicker = null;
  let updating = null; // { version, state: 'installing' | 'done' }
  let metric = 'tokens';
  let hits = [];
  let notice = null;
  let noticeTimer = null;
  let lastRowClick = null;
  let recoverPending = null;
  const folded = new Set();
  // The standalone collapsible log-tail split (Enter / l) and the [A approvals] tab.
  const viewer = new _viewer.LogTailViewer();
  let logTail = null;   // { paneId, side } while the split is open
  let approvals = null; // approvalState while the [A approvals] tab is open
  let pendingApprovals = 0; // pending items, so the tab appears when the queue is not empty
  let spawn = null;     // spawnState while the [S spawn] drawer is open
  let skillsDrawer = null; // skillState while the [K skills] drawer is open
  let contextMenu = null; // { index } while a right-click menu is open
  let stopConfirm = null; // a plan from planStopGroup, armed by Delete
  // Orchestrators are folded by explicit choice; the model decides the default
  // (single orchestrator open, several folded).
  const treeOpen = new Map();
  // Worker mode is the default; P flips to the flat pane table and back.
  let viewMode = opts.panes === 'show' ? 'panes' : 'workers';
  const paneMode = () => viewMode === 'panes';

  const treeEntries = () => {
    if (!model) return [];
    if (paneMode()) {
      return (model.paneRows || []).map((row, index) => ({ row, depth: 0, index, open: true, node: null }));
    }
    return _model.visibleTree(model, treeOpen);
  };
  const selectedEntry = () => treeEntries()[selected] || null;
  const selectedRow = () => {
    const e = selectedEntry();
    return e ? e.row : null;
  };

  const shownProvider = () => {
    const all = _views.providers(model && model.limits);
    if (!all.length) return null;
    if (opts.provider === 'off') return 'off';
    return all.includes(opts.provider) ? opts.provider : all[0];
  };
  const shownSubview = (prov) => {
    if (!prov || prov === 'off') return 'all';
    const sub = (opts.subviews && opts.subviews[prov]) || opts.subview || 'all';
    const provLimits = (model && model.limits ? model.limits : []).filter((l) => _views.providerOf(l.source) === prov);
    const sources = [...new Set(provLimits.map((l) => l.source))];
    return sources.includes(sub) ? sub : 'all';
  };
  const menu = () => {
    const prov = (model && _views.providers(model.limits).length > 0) ? shownProvider() : null;
    const provLimits = (prov && model && model.limits) ? model.limits.filter((l) => _views.providerOf(l.source) === prov) : [];
    const sources = [...new Set(provLimits.map((l) => l.source))];
    return {
      tags: opts.tags || 'label', view: opts.view, scope: model ? model.scopeLabel : 'all',
      source: opts.source || 'auto',
      resolvedSource: model ? model.source : _collect.resolveSource(opts.source),
      orchestration: orchestrationEnabled(currentConfig(), opts),
      provider: prov,
      subview: prov ? shownSubview(prov) : null,
      hasSubviews: sources.length > 1,
      trust: Boolean(model && model.untrusted && model.untrusted.length),
      approvals: true,
      spawn: true,
      skills: true,
      paneMode: paneMode(),
      paneCount: model ? (model.paneRows || []).length : 0,
      notice: notice || null,
      update: updating
        ? (updating.state === 'done' ? `✓ v${updating.version} installed · reopen` : `⬆ installing v${updating.version}…`)
        : (model && model.update ? `⬆ v${model.update} · u` : null),
    };
  };

  const draw = () => {
    if (!model) return;
    const entries = treeEntries();
    if (selectedPane) {
      const i = entries.findIndex((e) => e.row && e.row.paneId === selectedPane);
      if (i >= 0) selected = i;
    }
    selected = Math.max(0, Math.min(selected, entries.length - 1));
    selectedPane = entries[selected] && entries[selected].row ? entries[selected].row.paneId : null;
    hits = [];
    const prov = shownProvider();
    let frame = _render.render(model, {
      width: out.columns || 100, height: out.rows || 0, error, view: opts.view, menu: menu(), selected, edit, hits, folded,
      provider: prov, subview: prov ? shownSubview(prov) : null, help, detail, today, metric, backups, logView, setup, headPicker, options, orchestrate, approvals, spawn, skills: skillsDrawer,
      treeOpen, contextMenu, paneMode: paneMode(), stop: stopConfirm,
    });
    // The collapsible log-tail split is composited over the bottom of the frame.
    if (logTail) {
      const splitLines = _viewer.renderLogSplit(viewer, {
        width: out.columns || 100,
        height: out.rows || 24,
        side: logTail.side,
        collapsed: false,
      });
      if (splitLines.length) {
        const fl = frame.split('\n');
        frame = fl.slice(0, Math.max(0, fl.length - splitLines.length)).concat(splitLines).join('\n');
      }
    }
    // Erase each line before writing it: erasing after a full width line would
    // eat its last cell. Keep terminal and pane title locked to 🐓ROOSTR🐓.
    out.write('\x1b]0;🐓ROOSTR🐓\x07\x1b]2;🐓ROOSTR🐓\x07\x1b[H' + frame.split('\n').map((l) => '\x1b[2K' + l).join('\n') + '\x1b[J');
  };

  const tick = async () => {
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    try {
      ensurePaneName();
      model = await _collect.collect(hereOpts(opts), mem);
      error = null;
      checks.refresh(model.checkList, Date.now(), checks.MIN_INTERVAL_MS, {
        maxConcurrent: model.checkConcurrency,
        timeoutMs: model.checkTimeoutMs,
      }).then(() => {}, () => {});
      await _collect.applyTags(model, opts, memo);
      // Crash recovery: the newest worker snapshot is always on disk.
      try { sessions.saveSessions(model); } catch (e) { /* a full disk must not stop the board */ }
      try { backup.saveBackups(backup.capture(model)); } catch (e) { /* same for the workspace backups */ }
      if (backups) backups = _views.refreshBackups(backups);
      try { pendingApprovals = _views.approvalState().items.filter((a) => a && a.status === 'pending').length; } catch { pendingApprovals = 0; }
      if (approvals) refreshApprovals();
      if (logView && !logView.busy && Date.now() - logView.at > 15000) refreshLog();
      _state.saveMemory(mem, new Set(model.rows.map((r) => r.paneId)), model.live, touched);
      // Herdr reuses pane ids: a closed worker's report must not dress up the next one.
      pruneReports(model.live);
    } catch (e) {
      error = (e && e.message ? e.message : String(e)).split('\n')[0];
      if (!model) model = { rows: [], crews: [], crewChecks: [], checkList: [], now: Date.now(), workspaces: new Map(), scopeLabel: 'all' };
    } finally {
      busy = false;
      if (queued) {
        queued = false;
        tick();
      }
    }
    draw();
  };

  const touched = new Set();
  const remember = (k, v) => {
    opts[k] = v;
    mem.prefs[k] = v;
    touched.add(k);
    _state.saveMemory(mem, model ? new Set(model.rows.map((r) => r.paneId)) : new Set(), model ? model.live : null, touched);
  };
  const cycle = (list, v) => list[(list.indexOf(v) + 1) % list.length];

  const flash = (text, ms = 2500) => {
    notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice = null; draw(); }, ms);
  };

  // ~/.roostr/logs/<workerId>.log, resolved exactly like the headless runner.
  const logsDir = () => {
    try {
      return stateDirResolver.resolvePath('logs', [], { dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'] });
    } catch {
      return path.join(process.env.ROOSTR_LOG_DIR || path.join(require('os').homedir(), '.roostr'), 'logs');
    }
  };
  const logPathFor = (row) => {
    if (row && row.logFile) return row.logFile;
    return path.join(logsDir(), `${row && row.paneId ? row.paneId : 'worker'}.log`);
  };

  // Enter / l: open, follow or collapse the log-tail split for the selected row.
  const toggleLogTail = () => {
    const row = selectedRow();
    if (!row) {
      flash('no worker selected');
      return;
    }
    if (logTail && logTail.paneId === row.paneId) {
      viewer.close();
      logTail = null;
      draw();
      return;
    }
    viewer.open(row.paneId, logPathFor(row), () => draw());
    logTail = { paneId: row.paneId, side: (logTail && logTail.side) || 'bottom' };
    draw();
  };

  // Open an on-demand Herdr viewer pane resuming the worker. Closing that pane
  // detaches it; the worker itself is never touched. Without Herdr the resume
  // command is copied and the flash says so.
  const openSelectedViewer = async () => {
    const row = selectedRow();
    if (!row) return flash('no worker selected');
    if (!row.session) return flash('no session to open; the worker has no resume handle', 3500);
    if (!(await herdr.isAvailable())) {
      const command = activeSessions.resumeCommand(row.kind, row.session);
      copyToClipboard(command);
      return flash(`Herdr is not available; copied ${command}`, 4500);
    }
    try {
      await herdr.openViewerPane({ id: row.paneId, sessionId: row.session, tool: row.kind, cwd: row.cwd });
      flash('viewer opened · close the pane to detach', 3500);
    } catch (e) {
      flash(`viewer failed: ${(e && e.message ? e.message : String(e)).split('\n')[0]}`, 4000);
    }
  };

  // Kill: only when the recorded pid is alive and still runs the recorded
  // command. A T3 thread is a daemon-side object with no local pid.
  const killSelected = () => {
    const row = selectedRow();
    if (!row) return flash('no worker selected');
    const verdict = _views.verifyProcess(row);
    if (!verdict.ok) return flash(`kill refused: ${verdict.reason}`, 4000);
    try {
      process.kill(row.pid, 'SIGTERM');
      flash(`killed ${row.paneId} (pid ${row.pid})`, 3000);
    } catch (e) {
      flash(`kill failed: ${(e && e.message ? e.message : String(e)).split('\n')[0]}`, 4000);
    }
    tick();
  };

  // Close a legacy Herdr pane. The pane is the agent, so this ends that worker;
  // a headless row has no pane to close.
  const closeSelectedPane = async () => {
    const row = selectedRow();
    if (!row) return flash('no worker selected');
    if (row.mode !== 'pane') return flash('not a Herdr pane; kill it instead', 3500);
    if (!(await herdr.isAvailable())) return flash('Herdr is not available', 3500);
    try {
      await herdr.closePane(row.paneId);
      flash(`closed pane ${row.paneId}`, 3000);
    } catch (e) {
      flash(`close failed: ${(e && e.message ? e.message : String(e)).split('\n')[0]}`, 4000);
    }
    tick();
  };

  // P: flip between the worker tree and the flat pane table.
  const togglePanes = () => {
    viewMode = paneMode() ? 'workers' : 'panes';
    selected = 0;
    selectedPane = null;
    draw();
  };

  // Delete: arm a stop. For an orchestrator that is its whole group, workers
  // first; the confirmation waits for a second key and never fires alone.
  const armStop = () => {
    const plan = _views.planStopGroup(selectedEntry());
    if (!plan) {
      flash('no row selected');
      return;
    }
    stopConfirm = plan;
    draw();
  };

  const executeStopPlan = (plan) => {
    if (!plan) return;
    const targets = [...(plan.workers || []), ...(plan.orchestrator ? [plan.orchestrator] : [])];
    const result = _views.stopGroup(targets);
    if (plan.orchestrator && plan.orchestrator.mode === 'pane') {
      herdr.closePane(plan.orchestrator.paneId).catch(() => {});
    }
    const stopped = new Set(result.killed.map((r) => r.paneId));
    const doneWorkers = (plan.workers || []).filter((w) => w && stopped.has(w.paneId));
    try {
      _views.stoppedStates({ workers: doneWorkers, orchestrator: plan.orchestrator });
      if (plan.orchestrator && plan.orchestrator.paneId) {
        registry.archiveWorker(plan.orchestrator.paneId);
      }
    } catch (e) {
      error = (e && e.message ? e.message : String(e)).split('\n')[0];
    }
    flash(result.text, 4000);
    tick();
  };

  const confirmStop = () => {
    const plan = stopConfirm;
    stopConfirm = null;
    executeStopPlan(plan);
  };

  const runContextAction = (action) => {
    const row = selectedRow();
    if (!row && action !== 'approvals') {
      contextMenu = null;
      draw();
      return flash('no worker selected');
    }
    if (action !== 'open-viewer') contextMenu = null;
    if (action === 'open-viewer') { contextMenu = null; openSelectedViewer(); }
    else if (action === 'tail-log') toggleLogTail();
    else if (action === 'copy-resume') act('copy-command');
    else if (action === 'copy-id') act('copy-id');
    else if (action === 'rename') {
      const current = row.name || row.paneId || '';
      edit = { kind: 'rename', text: current, current, row };
    }
    else if (action === 'approvals') toggleApprovals();
    else if (action === 'kill') killSelected();
    else if (action === 'stop' || action === 'stop-group') { armStop(); return; }
    else if (action === 'archive-orchestrator') { executeStopPlan(_views.planStopGroup(selectedEntry())); return; }
    else if (action === 'detail') { detail = true; }
    else if (action === 'jump') { if (row) herdr.focusAgent(row.paneId).catch(() => {}); }
    else if (action === 'close-pane') closeSelectedPane();
    draw();
  };

  // i: hand the terminal to the worker's native CLI and resume it in place.
  const attachSelected = () => {
    const row = selectedRow();
    if (!row) {
      flash('no worker selected');
      return;
    }
    if (!row.session) {
      flash('no session to attach for this worker');
      return;
    }
    const worker = { tool: row.kind, sessionId: row.session, cwd: row.cwd };
    const pauseTty = () => {
      try { if (process.stdin.isTTY) { process.stdin.setRawMode(false); process.stdin.pause(); } } catch {}
      out.write('\x1b]0;🐓ROOSTR🐓\x07\x1b]2;🐓ROOSTR🐓\x07\x1b[?25h\x1b[?7h\x1b[?1006l\x1b[?1000l\x1b[?1049l');
    };
    const resumeTty = () => {
      out.write('\x1b]0;🐓ROOSTR🐓\x07\x1b]2;🐓ROOSTR🐓\x07\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1000h\x1b[?1006h\x1b[H\x1b[2J');
      try { if (process.stdin.isTTY) { process.stdin.setRawMode(true); process.stdin.resume(); } } catch {}
      draw();
    };
    _viewer.attachInteractiveSession(worker, { onBeforeSpawn: pauseTty, onAfterExit: resumeTty }).then((r) => {
      if (r && r.ok === false) flash(`attach failed: ${r.reason}`, 3000);
    });
  };

  // A: the approvals queue.
  const toggleApprovals = () => {
    approvals = approvals ? null : _views.approvalState();
    draw();
  };
  const refreshApprovals = () => {
    if (!approvals) return;
    const sel = approvals.sel;
    approvals = _views.approvalState();
    approvals.sel = sel;
  };
  const decideApproval = (decision) => {
    if (!approvals) return;
    const items = approvals.items || [];
    if (approvals.sel >= items.length) {
      const s = (approvals.suggestions || [])[approvals.sel - items.length];
      if (!s) { approvals.status = 'nothing selected'; draw(); return; }
      const r = _views.approvalSuggestionAction(approvals, decision === 'approved' ? 'accept' : 'ignore', s.match);
      if (r.ok) flash(`${decision === 'approved' ? 'accepted' : 'ignored'} ${s.match}`);
      else approvals.status = r.reason;
      refreshApprovals();
      return draw();
    }
    const item = approvals.items[approvals.sel];
    if (!item) { approvals.status = 'nothing to decide'; draw(); return; }
    const r = _views.approvalAction(approvals, item.id, decision, { actor: 'local-tui' });
    if (r.ok) flash(`${decision} ${item.id}`);
    else approvals.status = r.reason;
    refreshApprovals();
    draw();
  };

  const currentConfig = () => (model && model.config) || config.loadConfig().config;

  // S: the spawn drawer, seeded from the advisor's pick for the first pending
  // work package (or an inline prompt). A stale t3 capabilities cache is
  // refreshed once the drawer closes, never inside a render frame.
  const closeSpawn = () => {
    spawn = null;
    try { _views.refreshT3Capabilities({ config: currentConfig() }); } catch { /* the drawer still closes */ }
  };
  const toggleSpawn = () => {
    if (spawn) closeSpawn();
    else spawn = _views.spawnState({ config: currentConfig() });
    draw();
  };
  // K: the skills drawer, library and review queue. Import stays in the CLI.
  const toggleSkills = () => {
    if (skillsDrawer) {
      skillsDrawer = null;
    } else {
      skillsDrawer = _views.skillState();
      _views.refreshSkillState(skillsDrawer);
    }
    draw();
  };
  const launchSpawn = () => {
    if (!spawn) return;
    spawn.status = 'launching…';
    draw();
    _views.spawnLaunch(spawn).then((r) => {
      if (r.ok) flash(`spawned ${spawn.launched.id}`);
      draw();
    }, (e) => {
      spawn.status = `launch failed: ${(e && e.message ? e.message : String(e)).split('\n')[0]}`;
      draw();
    });
  };

  const openHeadPicker = () => {
    if (!model || !model.home) {
      flash('open the board in a workspace to start head-honcho');
      return;
    }
    const agents = model.snapshot && Array.isArray(model.snapshot.agents) ? model.snapshot.agents : [];
    const panes = orchestrator.shellPanes(model.snapshot, agents, model.home);
    if (!panes.length) {
      flash('no Herdr shell pane in this workspace; split one and try again');
      return;
    }
    headPicker = { role: 'head-honcho', title: 'head-honcho', panes, index: 0, confirm: false, starting: false, status: null };
    draw();
  };

  const startPickedRole = async (paneId) => {
    if (!headPicker || headPicker.starting) return;
    const roleKey = headPicker.role || 'head-honcho';
    headPicker.starting = true;
    headPicker.confirm = false;
    headPicker.status = `checking ${paneId}…`;
    draw();
    let snap;
    try {
      snap = await herdr.snapshot();
    } catch (e) {
      headPicker.status = `error: ${(e.message || String(e)).split('\n')[0]}`;
      headPicker.starting = false;
      draw();
      return;
    }
    const pane = snap.panes.find((p) => p.pane_id === paneId);
    if (!pane || pane.workspace_id !== (model && model.home)) {
      headPicker.status = 'error: Herdr pane is gone';
      headPicker.starting = false;
      draw();
      return;
    }
    if (snap.agents.some((a) => a.pane_id === paneId)) {
      headPicker.status = 'error: Herdr pane is already a worker';
      headPicker.starting = false;
      draw();
      return;
    }
    const cfg = currentConfig();
    const role = orchestrator.resolveRole(cfg, roleKey);
    const kind = role.tool || cfg.defaultTool || 'claude';
    const args = orchestrator.roleArgs(role, kind);
    const headTitle = cfg.headName === 'auto'
      ? names.pickTitle({ exclude: snap.agents.map((a) => a.name) })
      : cfg.headName;
    const name = orchestrator.nextName(snap.agents, headTitle, orchestrator.projectName(snap, model.home, process.cwd()));
    const displayName = name;
    const taskLine = orchestrator.TASK;
    headPicker.status = `starting head-honcho in ${paneId}…`;
    draw();
    try {
      await herdr.startAgent(name, kind, paneId, args);
    } catch (e) {
      headPicker.status = `error: ${(e.message || String(e)).split('\n')[0]}`;
      headPicker.starting = false;
      draw();
      return;
    }
    const warnings = [];
    const step = async (fn, label) => {
      try { await fn(); } catch (e) { warnings.push(`${label}: ${(e.message || String(e)).split('\n')[0]}`); }
    };
    await step(() => herdr.renameAgent(paneId, name), 'rename agent');
    const liveIds = [...(model && model.live ? model.live : []), paneId];
    const shownIds = [...(model ? model.rows.map((r) => r.paneId) : []), paneId];
    _state.assignTags(mem, shownIds, new Set(liveIds));
    const tag = mem.tags[paneId] || '';
    await step(() => herdr.renamePane(paneId, `${tag ? `${tag} ` : ''}${displayName} · ${taskLine}`), 'rename pane');
    const values = { task: taskLine, taskSource: 'manual', effort: role.effort };
    if (role.model) values.model = role.model;
    await step(() => writeReport(paneId, values), 'report');
    await step(() => herdr.promptAgent(paneId, orchestrator.prompt(name)), 'prompt');
    const promptFailed = warnings.some((w) => w.startsWith('prompt:'));
    const hint = warnings.length ? ` (${warnings.join('; ')})` : '';
    headPicker = null;
    flash(promptFailed ? `worker started; press f to focus and prompt manually${hint}` : `started ${name} in ${paneId}${hint}`, 3000);
    tick();
  };

  const recoverPane = async () => {
    const row = selectedRow();
    if (!row) {
      flash('no worker selected');
      return;
    }
    const now = Date.now();
    if (recoverPending && recoverPending.paneId === row.paneId && now - recoverPending.at <= RECOVER_CONFIRM_MS) {
      const pending = recoverPending;
      recoverPending = null;
      try {
        if (pending.kind === 'allow') {
          await herdr.sendKeys(pending.paneId, ['Return']);
          flash(`sent allow to ${row.displayName || row.name}`, 3500);
        } else {
          await herdr.promptAgent(pending.paneId, 'Continue the current package. Re-read the brief if needed and report status in one line.');
          flash(`sent continue to ${row.displayName || row.name}`, 3500);
        }
      } catch (e) {
        flash(`recover failed: ${(e.message || String(e)).split('\n')[0]}`, 4000);
      }
      return;
    }
    if (row.status === 'working') {
      flash('worker is working; no recover action');
      return;
    }
    if (row.status === 'blocked') {
      let text = '';
      try { text = await herdr.readPane(row.paneId); } catch (e) {
        flash(`could not read the worker: ${(e.message || String(e)).split('\n')[0]}`);
        return;
      }
      const verdict = recover.classifyScreen(text);
      if (!verdict.action) {
        flash(`no allow or continue prompt: ${verdict.reason}`);
        return;
      }
      if (!verdict.safe) {
        flash(`refused: ${verdict.reason}; handle it by hand`);
        return;
      }
      recoverPending = { paneId: row.paneId, kind: verdict.action, at: now };
      flash(`press C again to ${verdict.action === 'allow' ? 'allow' : 'continue'} ${row.displayName || row.name}`, 4000);
      return;
    }
    if (row.status === 'idle' && row.statusFor >= IDLE_CONTINUE_MS) {
      recoverPending = { paneId: row.paneId, kind: 'continue', at: now };
      flash(`press C again to continue ${row.displayName || row.name}`, 4000);
      return;
    }
    flash(row.status === 'idle' ? 'idle for less than 10m; no action yet' : 'worker is not blocked or stuck');
  };

  const workspaceDirs = () => {
    const panes = model && model.snapshot && Array.isArray(model.snapshot.panes) ? model.snapshot.panes : [];
    return [...new Set(panes.filter((p) => p.workspace_id === model.home && p.cwd).map((p) => p.cwd))];
  };

  const refreshLog = () => {
    if (!logView || logView.busy) return;
    logView.busy = true;
    draw();
    sessionLog.list({ dirs: logView.all ? [] : logView.dirs, all: logView.all, kind: logView.kind || 'all', noCache: true })
      .then((items) => {
        if (!logView) return;
        logView.items = items;
        logView.sel = Math.max(0, Math.min(logView.sel, items.length - 1));
        logView.at = Date.now();
        logView.status = null;
      }, (e) => {
        if (logView) logView.status = `log failed: ${(e.message || String(e)).split('\n')[0]}`;
      })
      .then(() => {
        if (logView) logView.busy = false;
        draw();
      });
  };

  const openLog = () => {
    if (logView) {
      logView = null;
      draw();
      return;
    }
    logView = { items: [], sel: 0, all: false, kind: 'all', dirs: workspaceDirs(), busy: false, status: null, at: 0 };
    refreshLog();
  };

  const resumeLogged = () => {
    const item = logView && logView.items[logView.sel];
    if (!item || logView.busy) return;
    const home = model && model.home;
    const panes = (model && model.snapshot ? model.snapshot.panes : [])
      .filter((p) => p.workspace_id === home && p.pane_id !== myPaneId);
    const parent = panes.find((p) => p.focused) || panes[panes.length - 1];
    logView.busy = true;
    logView.status = `resuming ${ui.clean(item.title || item.id)}…`;
    draw();
    sessionLog.resume(item, { workspace: home, pane: parent && parent.pane_id }, { herdr }).then((r) => {
      if (logView) {
        logView.busy = false;
        logView.status = r.error ? `resume failed: ${r.error}` : `resumed ${r.name} in ${r.paneId}`;
      }
      draw();
      tick();
    }, (e) => {
      if (logView) {
        logView.busy = false;
        logView.status = `resume failed: ${(e.message || String(e)).split('\n')[0]}`;
      }
      draw();
    });
  };

  const respawnLabel = () => {
    const ws = model && model.snapshot && Array.isArray(model.snapshot.workspaces)
      ? model.snapshot.workspaces.find((w) => w.workspace_id === model.home) : null;
    return (ws && (ws.label || ws.workspace_id)) || (model && model.home) || '?';
  };

  // The workspace closes, so the board cannot run the respawn itself: a
  // detached child does it and reopens a board in the rebuilt workspace.
  const startRespawn = () => {
    const target = respawn;
    respawn = null;
    notice = null;
    if (!target) return;
    const env = { ...process.env };
    delete env.HERDR_PANE_ID;
    const child = child_process.spawn(
      process.execPath,
      [path.join(__dirname, '..', 'bin', 'roostr'), 'respawn', '--workspace', target.workspaceId, '--yes', '--reopen-board'],
      { detached: true, stdio: 'ignore', env },
    );
    child.on('error', () => {});
    child.unref();
    quit();
  };

  const askRespawn = () => {
    if (!model || !model.home) {
      flash('open the board in a workspace to respawn it');
      return;
    }
    respawn = { workspaceId: model.home, label: respawnLabel() };
    clearTimeout(noticeTimer);
    notice = `respawn ${respawn.label}? y confirm · any other key cancels`;
    draw();
  };

  const openBackups = () => {
    backups = backups ? null : _views.refreshBackups({ list: [], sel: 0, ver: 0, confirm: false, status: null, layout: 'even' });
    draw();
  };

  const restoreBackup = () => {
    const b = backups.list[backups.sel];
    const v = b && b.versions[backups.ver];
    if (!v || backups.busy) return;
    backups.busy = true;
    backups.status = `building ${v.backup.label}${backup.SUFFIX}…`;
    draw();
    const taken = model && model.snapshot ? model.snapshot.agents.map((a) => a.name).filter(Boolean) : [];
    backup.restoreBackup(v.backup, { herdr, taken, layout: backups.layout || 'even' }).then((r) => {
      const failed = r.errors.length ? ` · ${r.errors.length} failed: ${r.errors[0]}` : '';
      if (backups) {
        backups.busy = false;
        backups.status = `built ${r.label}: ${r.panes} Herdr panes, ${r.agents} agents, ${r.sessions.length} resumed${failed}`;
      }
      if (r.workspaceId) herdr.focusWorkspace(r.workspaceId).catch(() => {});
      tick();
    }, (e) => {
      if (backups) {
        backups.busy = false;
        backups.status = `restore failed: ${e.message}`;
      }
      draw();
    });
  };

  const act = (action) => {
    const row = selectedRow();
    if (action === 'tags') remember('tags', cycle(_render.TAG_MODES, opts.tags || 'label'));
    else if (action === 'panes') remember('panes', cycle(['hide', 'show'], opts.panes || 'hide'));
    else if (action === 'source') remember('source', cycle(_collect.SOURCES, opts.source || 'auto'));
    else if (action === 'view') remember('view', cycle(_render.VIEWS, opts.view));
    else if (action === 'provider') {
      const all = _views.providers(model && model.limits);
      if (all.length > 0) {
        const choices = [...all, 'off'];
        const current = shownProvider();
        const next = cycle(choices, current);
        remember('provider', next);
        draw();
      }
    }
    else if (action === 'subview') {
      const prov = shownProvider();
      if (prov && prov !== 'off') {
        const sources = _views.sourcesOf(model && model.limits, prov);
        if (sources.length > 1) {
          const choices = ['all', ...sources];
          const cur = shownSubview(prov);
          const next = cycle(choices, cur);
          const nextSubviews = { ...(opts.subviews || {}), [prov]: next };
          remember('subviews', nextSubviews);
          draw();
        }
      }
    }
    else if (action === 'scope') {
      opts.workspace = null;
      opts.scope = opts.scope === 'here' ? 'all' : 'here';
    } else if (action === 'workspace') {
      if (opts.view === 'cards') {
        opts.view = mem.prefs.view && mem.prefs.view !== 'cards' ? mem.prefs.view : 'auto';
      } else {
        opts.view = 'cards';
        if (opts.scope !== 'here') {
          opts.workspace = null;
          opts.scope = 'here';
        }
      }
      remember('view', opts.view);
      tick();
    } else if (action === 'edit' && row) {
      const entry = selectedEntry();
      if (!(entry && entry.node && entry.node.synthetic)) edit = { text: row.task || '' };
    }
    else if (action === 'help') help = !help;
    else if (action === 'today') {
      today = !today;
      if (today && !opts.wantHourly) {
        opts.wantHourly = true;
        tick();
      }
    } else if (action === 'metric') metric = metric === 'tokens' ? 'cost' : 'tokens';
    else if (action === 'archived') opts.showArchived = !opts.showArchived;
    else if (action === 'options') {
      options = !options;
      if (options) {
        detail = false;
        today = false;
        backups = null;
        help = false;
      }
    }
    else if (action === 'detail') detail = !detail;
    else if (action === 'close') detail = false;
    else if (action === 'panemode') { togglePanes(); return; }
    else if (action === 'stop' || action === 'stop-group') { armStop(); return; }
    else if (action === 'rename' && row) { edit = { kind: 'rename', text: row.name || row.paneId || '', current: row.name || row.paneId || '', row }; }
    else if (action === 'fold') { toggleSelected(); return; }
    else if (action === 'jump' && row) herdr.focusAgent(row.paneId).catch(() => {});
    else if (action === 'trust' && model && model.untrusted && model.untrusted.length) {
      try {
        _collect.trustCrews(model.untrusted);
      } catch (e) {
        error = e.message;
      }
    }
    else if (action === 'copy-id' && row) {
      copyToClipboard(row.paneId);
      notice = `copied ${row.paneId}`;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => {
        notice = null;
        draw();
      }, 2000);
    }
    else if (action === 'copy-command' && row) {
      const command = row.session ? activeSessions.resumeCommand(row.kind, row.session) : null;
      if (command) {
        copyToClipboard(command);
        notice = `copied ${command}`;
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => {
          notice = null;
          draw();
        }, 2000);
      }
    }
    else if (action === 'log') openLog();
    else if (action === 'logs') toggleLogTail();
    else if (action === 'attach') attachSelected();
    else if (action === 'approvals') toggleApprovals();
    else if (action === 'spawn') toggleSpawn();
    else if (action === 'respawn') askRespawn();
    else if (action === 'backups') openBackups();
    else if (action === 'refresh') tick();
    else if (action && action.startsWith('orch-tab:') && orchestrate) {
      const nextTab = action.slice('orch-tab:'.length);
      if (_views.ORCHESTRATE_TABS.includes(nextTab)) {
        orchestrate.tab = nextTab;
        orchestrate.notice = null;
        orchestrate.error = null;
      }
    }
    else if (['orchestrate', 'setup', 'head-honcho', 'recover'].includes(action)) {
      if (!orchestrationEnabled(currentConfig(), opts)) {
        flash('orchestration is gated for v0.3.0 (set ROOSTR_EXPERIMENTAL=1)');
        return;
      }
      if (action === 'orchestrate') {
        if (orchestrate) {
          orchestrate = null;
        } else {
          const loaded = config.loadConfig();
          orchestrate = _views.orchestrateState(model, loaded.config, loaded.warnings, 'tasks', activePlanDir);
        }
      } else if (action === 'setup') {
        if (orchestrate && orchestrate.tab === 'setup') {
          orchestrate = null;
        } else {
          const loaded = config.loadConfig();
          orchestrate = _views.orchestrateState(model, loaded.config, loaded.warnings, 'setup', activePlanDir);
        }
      } else if (action === 'head-honcho') openHeadPicker();
      else if (action === 'recover') recoverPane();
    }
    else if (action === 'update' && model && model.update && !updating) {
      // The new files land in place; this process keeps running the old code
      // until the board is reopened.
      updating = { version: model.update, state: 'installing' };
      herdr.installPlugin(update.REPO, updating.version).then(() => {
        updating.state = 'done';
        draw();
      }, (e) => {
        updating = null;
        error = `update failed: ${(e && e.message ? e.message : String(e)).split('\n')[0]}`;
        draw();
      });
    }
    if (['tags', 'scope', 'trust', 'archived'].includes(action)) tick();
    draw();
  };

  const select = (i) => {
    selected = i;
    selectedPane = null;
    draw();
  };

  // Enter on an orchestrator folds or unfolds it; on a worker it opens the
  // log tail.
  const toggleSelected = () => {
    const e = selectedEntry();
    if (!paneMode() && e && e.depth === 0 && e.node) {
      treeOpen.set(e.node.id, !e.open);
      draw();
      return;
    }
    toggleLogTail();
  };

  // Move the selection up or down through the visible tree entries.
  const step = (dir) => {
    const entries = treeEntries();
    const next = Math.max(0, Math.min(selected + dir, entries.length - 1));
    if (next !== selected) select(next);
  };

  const saveEdit = async () => {
    const entry = selectedEntry();
    const row = (edit && edit.row) || selectedRow();
    const kind = edit && edit.kind;
    const text = edit.text;
    edit = null;
    if (kind === 'rename') {
      const newName = String(text || '').replace(/\s+/g, ' ').trim();
      if (newName && row) {
        if (row.synthetic || row.paneId === 'head-honcho' || (entry && entry.node && entry.node.synthetic)) {
          try {
            registry.registerWorker({ id: newName, owner: newName, role: 'orchestrator', mode: 'headless', state: 'working', cwd: process.cwd() });
          } catch (e) {
            error = e.message;
          }
        } else {
          try {
            registry.updateStatus(row.paneId, { owner: newName });
          } catch (e) {
            error = e.message;
          }
          if (row.mode === 'pane') {
            await herdr.renamePane(row.paneId, newName).catch(() => {});
          }
        }
      }
      tick();
      return;
    }
    if (entry && entry.node && entry.node.synthetic) return;
    if (row) {
      if (row.mode === 'headless') {
        try {
          registry.updateStatus(row.paneId, { task: String(text).replace(/\s+/g, ' ').trim() });
        } catch (e) {
          error = e.message;
        }
      } else {
        await herdr.renamePane(row.paneId, _render.editedLabel(row, text)).catch((e) => { error = e.message; });
      }
    }
    tick();
  };

  const onKey = (k) => {
    if (edit) {
      const e = _render.editChunk(k);
      if (e.action === 'save') saveEdit();
      else if (e.action === 'cancel') edit = null;
      else if (e.action === 'backspace') edit.text = Array.from(edit.text).slice(0, -1).join('');
      else if (e.action === 'ignore') return; // arrows and other escapes do nothing while typing
      else edit.text += e.text;
      draw();
      return;
    }
    if (stopConfirm) {
      if (k === 'y') { confirmStop(); return; }
      if (k === '\x03') return quit();
      // n, Esc or any other key cancels; nothing is ever stopped on one key.
      stopConfirm = null;
      draw();
      return;
    }
    if (contextMenu) {
      if (k === '\x03') return quit();
      if (k === '\x1b' || k === 'q') { contextMenu = null; draw(); return; }
      const map = { o: 'open-viewer', t: 'tail-log', r: 'copy-resume', y: 'copy-id', n: 'rename', a: 'approvals', k: 'kill', c: 'close-pane', x: 'archive-orchestrator' };
      const hit = map[k];
      if (hit) { runContextAction(hit); return; }
      draw();
      return;
    }
    if (orchestrate) {
      const r = _views.orchestrateKey(orchestrate, k, model);
      if (r && r.cancel) orchestrate = null;
      else if (r && r.saveSetup) {
        if (_views.setupReady(orchestrate.setup)) {
          try {
            const saved = config.saveConfig(orchestrate.setup.config);
            if (model) {
              model.config = saved.config;
              model.configWarnings = saved.warnings;
            }
            orchestrate.setup.warnings = saved.warnings;
            orchestrate.setup.error = null;
            orchestrate.notice = 'setup saved';
            flash('setup saved');
          } catch (e) {
            orchestrate.setup.error = (e.message || String(e)).split('\n')[0];
          }
        }
      } else if (r && r.bindPlanDir) {
        activePlanDir = r.bindPlanDir;
        remember('planDir', activePlanDir);
      } else if (r && r.assignOrchestrator) {
        if (r.assignOrchestrator) {
          try {
            writeReport(r.assignOrchestrator, { role: 'head-honcho', about: 'Workspace orchestrator (roostr)' });
            orchestrate.notice = `assigned head-honcho role to ${r.assignOrchestrator}`;
            flash(`assigned head-honcho role to ${r.assignOrchestrator}`);
            tick();
          } catch (e) {
            orchestrate.error = (e.message || String(e)).split('\n')[0];
          }
        }
      } else if (r && r.openSpawn) {
        orchestrate = null;
        toggleSpawn();
        return;
      }
      draw();
      return;
    }
    if (setup) {
      const r = _views.setupKey(setup, k);
      if (r && r.cancel) setup = null;
      else if (r && r.save) {
        if (_views.setupReady(setup)) {
          try {
            const saved = config.saveConfig(setup.config);
            if (model) {
              model.config = saved.config;
              model.configWarnings = saved.warnings;
            }
            setup = null;
            flash('setup saved');
          } catch (e) {
            setup.error = (e.message || String(e)).split('\n')[0];
          }
        }
      }
      draw();
      return;
    }
    if (headPicker) {
      if (headPicker.starting) return;
      if (headPicker.confirm) {
        headPicker.confirm = false;
        if (k === 'y') { startPickedRole(headPicker.panes[headPicker.index].paneId); return; }
        draw();
        return;
      }
      const n = headPicker.panes.length;
      if (k === '\x1b') headPicker = null;
      else if (k === '\x1b[A' || k === 'k') headPicker.index = Math.max(0, headPicker.index - 1);
      else if (k === '\x1b[B' || k === 'j') headPicker.index = Math.min(Math.max(0, n - 1), headPicker.index + 1);
      else if ((k === '\r' || k === '\n') && n) headPicker.confirm = true;
      draw();
      return;
    }
    if (help && k !== '\x03') {
      help = false;
      draw();
      return;
    }
    if (approvals) {
      const n = (approvals.items || []).length + (approvals.suggestions || []).length;
      if (k === '\x1b' || k === 'A' || k === 'q') approvals = null;
      else if (k === '\x03') return quit();
      else if (k === '\x1b[A' || k === 'k') approvals.sel = Math.max(0, approvals.sel - 1);
      else if (k === '\x1b[B' || k === 'j') approvals.sel = Math.min(Math.max(0, n - 1), approvals.sel + 1);
      else if (k === 'a') { decideApproval('approved'); return; }
      else if (k === 'x') { decideApproval('denied'); return; }
      else if (k === 'r') { refreshApprovals(); }
      draw();
      return;
    }
    if (skillsDrawer) {
      if (k === '\x03') return quit();
      const r = _views.skillKey(skillsDrawer, k, { actor: 'local-tui', copy: copyToClipboard });
      if (r && r.close) skillsDrawer = null;
      draw();
      return;
    }
    if (spawn) {
      if (k === '\x03') return quit();
      const r = _views.spawnKey(spawn, k);
      if (r && r.cancel) closeSpawn();
      else if (r && r.launch) { launchSpawn(); return; }
      draw();
      return;
    }
    if (respawn) {
      if (k === 'y') { startRespawn(); return; }
      respawn = null;
      notice = null;
      draw();
      return;
    }
    if (logView) {
      const n = logView.items.length;
      if (k === '\x1b' || k === 'L' || k === 'q') logView = null;
      else if (k === '\x03') return quit();
      else if (k === '\x1b[A') logView.sel = Math.max(0, logView.sel - 1);
      else if (k === '\x1b[B' || k === 'j') logView.sel = Math.min(Math.max(0, n - 1), logView.sel + 1);
      else if (k === 'k') { logView.kind = cycle(_views.LOG_KINDS, logView.kind || 'all'); refreshLog(); return; }
      else if (k === 'a') { logView.all = !logView.all; refreshLog(); return; }
      else if (k === 'r') { refreshLog(); return; }
      else if ((k === '\r' || k === '\n') && n) { resumeLogged(); return; }
      draw();
      return;
    }
    if (backups) {
      if (backups.confirm) {
        backups.confirm = false;
        if (k === 'y') restoreBackup();
        else draw();
        return;
      }
      const n = backups.list.length;
      const vers = n ? backups.list[backups.sel].versions.length : 0;
      if (k === '\x1b' || k === 'R' || k === 'q') backups = null;
      else if (k === '\x03') return quit();
      else if (k === '\x1b[A' || k === 'k') { backups.sel = Math.max(0, backups.sel - 1); backups.ver = 0; }
      else if (k === '\x1b[B' || k === 'j') { backups.sel = Math.min(Math.max(0, n - 1), backups.sel + 1); backups.ver = 0; }
      else if (k === '\x1b[D' || k === 'h') backups.ver = Math.max(0, backups.ver - 1);
      else if (k === '\x1b[C' || k === 'l') backups.ver = Math.min(Math.max(0, vers - 1), backups.ver + 1);
      else if (k === 'p') backups.layout = cycle(backup.LAYOUTS, backups.layout || 'even');
      else if ((k === 'r' || k === '\r') && n) backups.confirm = true;
      draw();
      return;
    }
    if (options) {
      if (k === '\x1b' || k === 'o' || k === 'q') options = false;
      else if (k === '\x03') return quit();
      else if (k === 't') act('tags');
      else if (k === 'v') act('view');
      else if (k === 'w') act('workspace');
      else if (k === 's') act('scope');
      else if (k === '$') act('metric');
      else if (k === 'p') act('panes');
      else if (k === 'J') act('source');
      else if (k === 'r') tick();
      else if (k === '?') act('help');
      draw();
      return;
    }
    if (k === '\x1b' && logTail) { viewer.close(); logTail = null; draw(); }
    else if (k === '\x1b' && today) act('today');
    else if (k === '\x1b' && detail) act('close');
    else if (k === 'q' || k === '\x03' || k === '\x1b') quit();
    else if (k === 'r') tick();
    else if (k === '\x1b[A' || k === 'k') step(-1);
    else if (k === '\x1b[B' || k === 'j') step(1);
    else if (k === '\r' || k === 'l') toggleSelected();
    else if (k === 'D') act('detail');
    else if (k === 'i') attachSelected();
    else if (k === 'A') toggleApprovals();
    else if (k === 'f') act('jump');
    else if (k === 'e') act('edit');
    else if (k === 't') act('tags');
    else if (k === 'v') act('view');
    else if (k === 'w') act('workspace');
    else if (k === 's') act('scope');
    else if (k === 'J') act('source');
    else if (k === 'p') act('provider');
    else if (k === '[') act('subview');
    else if (k === 'P') togglePanes();
    else if (k === '\x1b[3~') armStop();
    else if (k === 'M') { opts.sort = opts.sort === 'ram' ? null : 'ram'; tick(); }
    else if (k === 'a') act('trust');
    else if (k === 'h') act('archived');
    else if (k === '?') act('help');
    else if (k === 'd') act('today');
    else if (k === '$') act('metric');
    else if (k === 'u') act('update');
    else if (k === 'y') act('copy-id');
    else if (k === 'c') act('copy-command');
    else if (k === 'L') act('log');
    else if (k === 'X') act('respawn');
    else if (k === 'R' || k === 'B') act('backups');
    else if (k === 'o') act('options');
    else if (k === 'S') toggleSpawn();
    else if (k === 'K') toggleSkills();
    else if (k === 'G') act('setup');
    else if (k === 'O' || k === 'T') act('orchestrate');
    else if (k === 'C') act('recover');
  };

  const onClick = (x, y) => {
    const h = hits.find((r) => r.y === y - 1 && x - 1 >= r.x0 && x - 1 <= r.x1);
    if (contextMenu) {
      if (h && typeof h.action === 'string' && h.action.startsWith('ctx:')) {
        if (h.disabled) { flash(h.text || 'unavailable'); return; }
        if (typeof h.index === 'number') { selected = h.index; selectedPane = null; }
        runContextAction(h.action.slice(4));
        return;
      }
      contextMenu = null;
      draw();
      return;
    }
    if (help) {
      help = false;
      draw();
      return;
    }
    if (h && ['orchestrate', 'today', 'log', 'backups', 'respawn', 'options', 'help', 'approvals', 'spawn', 'skills', 'panemode'].includes(h.action)) {
      if (h.action === 'orchestrate') {
        if (orchestrate) orchestrate = null;
        else act('orchestrate');
      } else if (h.action === 'today') {
        if (today) today = false;
        else act('today');
      } else if (h.action === 'log') {
        openLog();
      } else if (h.action === 'backups') {
        if (backups) backups = null;
        else openBackups();
      } else if (h.action === 'respawn') {
        askRespawn();
      } else if (h.action === 'options') {
        if (options) options = false;
        else act('options');
      } else if (h.action === 'help') {
        help = !help;
      } else if (h.action === 'approvals') {
        if (approvals) approvals = null;
        else act('approvals');
      } else if (h.action === 'spawn') {
        if (spawn) spawn = null;
        else act('spawn');
      } else if (h.action === 'skills') {
        toggleSkills();
      } else if (h.action === 'panemode') {
        togglePanes();
        return;
      }
      draw();
      return;
    }
    if (skillsDrawer && h) {
      if (h.action === 'skill-row') skillsDrawer.sel = h.index;
      else if (h.action === 'skills') skillsDrawer = null;
      draw();
      return;
    }
    if (spawn && h) {
      if (h.action === 'spawn-field') spawn.field = h.index;
      else if (h.action === 'spawn') spawn = null;
      draw();
      return;
    }
    if (approvals && h) {
      if (h.action === 'approval-row' || h.action === 'suggestion-row') approvals.sel = h.index;
      else if (h.action === 'approvals') approvals = null;
      draw();
      return;
    }
    if (orchestrate && h) {
      if (h.action === 'orch-tab') {
        if (_views.ORCHESTRATE_TABS.includes(h.tab)) {
          orchestrate.tab = h.tab;
          orchestrate.notice = null;
          orchestrate.error = null;
        }
      } else if (typeof h.action === 'string' && h.action.startsWith('orch-tab:')) {
        act(h.action);
      } else if (h.action === 'orch-close') {
        orchestrate = null;
      } else if (h.action === 'orch-task-row') {
        orchestrate.taskRow = h.index;
      } else if (h.action === 'orch-effort') {
        orchestrate.taskRow = h.index;
        _views.orchestrateKey(orchestrate, ' ', model);
      } else if (h.action === 'orch-model') {
        orchestrate.taskRow = h.index;
        _views.orchestrateKey(orchestrate, '\r', model);
      } else if (h.action === 'orch-copy-spawn') {
        orchestrate.taskRow = h.index;
        _views.orchestrateKey(orchestrate, 'c', model);
      } else if (h.action === 'orch-by') {
        orchestrate.by = h.by;
      } else if (h.action === 'orch-window') {
        orchestrate.windowIndex = h.index;
      } else if (h.action === 'orch-refresh-summary') {
        _views.rebuildSummaryInPlace(orchestrate);
      } else if (h.action === 'orch-model-row') {
        if (orchestrate.models) orchestrate.models.sel = h.index;
      } else if (h.action === 'orch-model-pin') {
        if (orchestrate.models) {
          orchestrate.models.sel = h.index;
          _views.orchestrateKey(orchestrate, 'p', model);
        }
      } else if (h.action === 'orch-model-disable') {
        if (orchestrate.models) {
          orchestrate.models.sel = h.index;
          _views.orchestrateKey(orchestrate, 'd', model);
        }
      } else if (h.action === 'orch-model-target') {
        if (orchestrate.models) orchestrate.models.targetIndex = h.index;
      }
      draw();
      return;
    }
    if (!h || edit || setup || orchestrate || headPicker) return;
    if (h.action !== 'row' && h.action !== 'jump') lastRowClick = null;
    if (typeof h.index === 'number') {
      const entry = treeEntries()[h.index];
      if (entry && entry.row) {
        selected = h.index;
        selectedPane = entry.row.paneId;
      }
    }
    if (h.action === 'tooltip') {
      flash(h.text, 4000);
      return;
    }
    if (h.action === 'fold-tree') {
      if (typeof h.index === 'number') selected = h.index;
      const e = selectedEntry();
      if (e && e.depth === 0) treeOpen.set(e.node.id, !e.open);
      selectedPane = null;
      draw();
      return;
    }
    if (h.action === 'copy-id') {
      const paneId = h.paneId || (selectedRow() && selectedRow().paneId);
      if (paneId) {
        copyToClipboard(paneId);
        notice = `copied ${paneId}`;
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => {
          notice = null;
          draw();
        }, 2000);
        draw();
      }
      return;
    }
    if (h.action === 'copy-command') {
      const paneId = h.paneId || (selectedRow() && selectedRow().paneId);
      const index = paneId ? treeEntries().findIndex((e) => e.row && e.row.paneId === paneId) : -1;
      if (index < 0) return;
      selected = index;
      selectedPane = paneId;
      act('copy-command');
      draw();
      return;
    }
    if (h.action === 'jump' || h.action === 'row') {
      const index = typeof h.index === 'number' ? h.index : treeEntries().findIndex((e) => e.row && e.row.paneId === h.paneId);
      const row = treeEntries()[index] && treeEntries()[index].row;
      if (!row) return;
      const now = Date.now();
      const double = isDoubleClick(lastRowClick, row.paneId, now);
      lastRowClick = { paneId: row.paneId, at: now };
      selected = index;
      selectedPane = row.paneId;
      if (double) detail = true; // double click opens the detail drawer
      draw();
      return;
    }
    if (h.action === 'fold') {
      if (!folded.delete(h.workspace)) folded.add(h.workspace);
      // Keep the selection on a row you can see.
      const row = selectedRow();
      if (row && folded.has(row.workspace)) {
        step(1);
        if (folded.has(selectedRow().workspace)) step(-1);
      }
      draw();
    } else act(h.action);
  };

  // Button 2: open the worker menu on the row under the pointer.
  const onRightClick = (x, y) => {
    const h = hits.find((r) => r.y === y - 1 && typeof r.index === 'number' && x - 1 >= r.x0 && x - 1 <= r.x1);
    if (!h) return;
    selected = h.index;
    selectedPane = (treeEntries()[h.index] && treeEntries()[h.index].row && treeEntries()[h.index].row.paneId) || null;
    contextMenu = { index: h.index, row: (treeEntries()[h.index] || {}).row || null };
    draw();
  };

  const quit = () => {
    clearInterval(timer);
    try { viewer.close(); } catch {}
    // Let the terminal restore reach stdout before the process goes.
    out.write('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?7h\x1b[?1049l', () => process.exit(0));
  };

  // Alt screen, hidden cursor, and mouse click reporting (SGR encoding).
  // Autowrap off: a line that comes out a cell too wide (a symbol the
  // terminal draws wider than we count) is cut instead of scrolling the frame.
  out.write('\x1b]0;🐓ROOSTR🐓\x07\x1b]2;🐓ROOSTR🐓\x07\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1000h\x1b[?1006h\x1b[H\x1b[2J');
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);
  process.on('SIGHUP', quit);
  out.on('resize', draw);
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', (d) => {
      let k = d.toString();
      k = k.replace(MOUSE_RE, (all, b, x, y, kind) => {
        const btn = Number(b);
        if (kind === 'M' && btn === 0) onClick(Number(x), Number(y));
        else if (kind === 'M' && btn === 2) onRightClick(Number(x), Number(y));
        else if (kind === 'M' && btn === 64 && !edit) step(-1);
        else if (kind === 'M' && btn === 65 && !edit && model) step(1);
        return '';
      });
      if (k === '') return;
      // While editing, the whole chunk is text: a paste must not press keys.
      // Otherwise typed text and pastes arrive whole, and keys and escape
      // sequences one by one.
      if (edit) onKey(k);
      else for (const key of k.match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Za-z]|[\s\S]/g)) onKey(key);
    });
  }
  if (opts.backups) backups = _views.refreshBackups({ list: [], sel: 0, ver: 0, confirm: false, status: null, layout: 'even' });
  tick();
  timer = setInterval(tick, opts.interval * 1000);
}


function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`roostr: ${e.message}\n\n${HELP}`);
    return Promise.resolve(2);
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return Promise.resolve(0);
  }
  // --crew names a file the board will run, so it gets the same ownership and
  // permission check as a file found by walking up.
  if (opts.crew && fs.existsSync(opts.crew) && !crewfile.safeToRun(opts.crew)) {
    process.stderr.write(`roostr: ${opts.crew} must be owned by you and not writable by group or others (chmod go-w ${opts.crew})\n`);
    return Promise.resolve(2);
  }
  if (opts.once || opts.json || !process.stdout.isTTY) {
    return runOnce(opts).catch((e) => {
      process.stderr.write(`roostr: ${e.message}\n`);
      return 1;
    });
  }
  runLive(opts);
  return new Promise(() => {});
}



Object.assign(module.exports, { DOUBLE_CLICK_MS, HELP, IDLE_CONTINUE_MS, MOUSE_RE, RECOVER_CONFIRM_MS, applyPrefs, copyToClipboard, isDoubleClick, main, orchestrationEnabled, parseArgs, runLive, runOnce, spawnCopy });

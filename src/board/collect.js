'use strict';
// src/board/collect.js
// Part of the modular board (zero external dependencies). See src/board.js for
// the backward-compatible barrel that re-exports every symbol.


const fs = require('fs');
const os = require('os');
const path = require('path');
const herdr = require('../herdr');
const t3board = require('../t3board');
const { parseScreen, hasAdapter } = require('../adapters');
const crewfile = require('../crewfile');
const ram = require('../ram');
const burn = require('../burn');
const tokscale = require('../tokscale');
const codex = require('../codex');
const experiential = require('../experiential');
const update = require('../update');
const { readReport, pruneReports, writeReport, appendUsage, USAGE: REPORT_USAGE } = require('../report');
const config = require('../config');
const state = require('../state');
const stateDirResolver = require('../state-dir');
const sessions = require('../sessions');
const ui = require('../ui');

const _state = require('./state');
const _model = require('./model');
const _views = require('./views');
const _render = require('./render');

const RENAME_COOLDOWN_MS = 10 * 1000;

// Sidebar tokens are rewritten when they change or every 30 s, and fade 90 s
// after the last write.
const TOKEN_REFRESH_MS = 30 * 1000;

const TOKEN_TTL_MS = 90 * 1000;

const TOKEN_NAMES = ['tag', 'name', 'task', 'model', 'ctx', 'cost', 'ram'];

// ------------------------------------------------------------------ labels


// The standalone workers registry (~/.roostr/registry.json), respecting
// ROOSTR_STATE_DIR / ROOSTR_REGISTRY. A missing or malformed file reads as [].
function registryFile() {
  return stateDirResolver.resolvePath('registry.json', ['ROOSTR_REGISTRY'], {
    dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'],
  });
}


function readRegistry() {
  const data = state.readJson(registryFile());
  const workers = Array.isArray(data) ? data
    : (_state.plainObject(data) && Array.isArray(data.workers) ? data.workers : []);
  return workers.filter(_state.plainObject);
}


// The Mac Swapy census (~/.roostr/swapy-census.json), when a Mac has run one.
function censusFile() {
  return stateDirResolver.resolvePath('swapy-census.json', ['ROOSTR_SWAPY_CENSUS'], {
    dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'],
  });
}


// /proc/meminfo, in KiB, exactly as the kernel reports it.
function parseMeminfo(text) {
  const read = (key) => {
    const m = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(String(text));
    return m ? Number(m[1]) : null;
  };
  const physFreeKb = read('MemAvailable');
  const swapTotalKb = read('SwapTotal');
  const swapFreeKb = read('SwapFree');
  if (physFreeKb === null && swapTotalKb === null) return null;
  return {
    physFreeKb,
    swapTotalKb,
    swapUsedKb: (swapTotalKb !== null && swapFreeKb !== null) ? swapTotalKb - swapFreeKb : null,
  };
}


// Host memory truth: the Swapy census first (Mac), then /proc/meminfo (Linux).
// The census also carries the process table used to give a headless worker a
// live RSS figure. Null when neither source has anything to say.
function readHostMem() {
  let mem = null;
  let processes = null;
  const census = state.readJson(censusFile());
  if (_state.plainObject(census)) {
    processes = Array.isArray(census.processes) ? census.processes.filter(_state.plainObject) : null;
    mem = {
      physFreeKb: Number.isFinite(census.physFreeKb) ? census.physFreeKb : null,
      swapUsedKb: Number.isFinite(census.swapUsedKb) ? census.swapUsedKb : null,
      swapTotalKb: Number.isFinite(census.swapTotalKb) ? census.swapTotalKb : null,
    };
  }
  try {
    const linux = parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (linux) {
      mem = {
        physFreeKb: mem && mem.physFreeKb !== null ? mem.physFreeKb : linux.physFreeKb,
        swapUsedKb: mem && mem.swapUsedKb !== null ? mem.swapUsedKb : linux.swapUsedKb,
        swapTotalKb: mem && mem.swapTotalKb !== null ? mem.swapTotalKb : linux.swapTotalKb,
      };
    }
  } catch (e) {
    // Not Linux, or /proc is unavailable: the census (or nothing) stands.
  }
  if (!mem && !processes) return null;
  const out = { host: os.hostname(), ...(mem || {}) };
  if (processes) out.processes = processes;
  return out;
}


function crewResolver(opts) {
  const byDir = new Map();
  return (dir) => {
    // The file named with --crew is re-checked on every load: it may have been
    // made writable by group or others since the board started.
    if (opts.crew) return crewfile.safeToRun(opts.crew) ? crewfile.loadCrew(opts.crew) : null;
    if (!dir) return null;
    if (!byDir.has(dir)) byDir.set(dir, crewfile.findCrewFile(dir));
    const f = byDir.get(dir);
    return f ? crewfile.loadCrew(f) : null;
  };
}


// Usage limits are per account, so any pane's report will do: take the
// newest one per source, minus windows that have already reset.
function newestLimits(reports, now) {
  const by = {};
  for (const r of reports) {
    for (const l of (r && Array.isArray(r.limits) ? r.limits : [])) {
      if (!l || !l.source) continue;
      if (!by[l.source] || r.at > by[l.source].at) by[l.source] = { ...l, at: r.at };
    }
  }
  const out = [];
  for (const l of Object.values(by)) {
    if (l.windows && Array.isArray(l.windows)) {
      out.push({ source: l.source, at: l.at, windows: l.windows });
      continue;
    }
    const windows = ['five_hour', 'seven_day'].filter((w) => l[w] && !(l[w].resets && l[w].resets * 1000 < now));
    if (windows.length) out.push({ source: l.source, at: l.at, windows: windows.map((w) => ({ name: w === 'five_hour' ? '5h' : '7d', ...l[w] })) });
  }
  return out;
}


const SCREEN_TTL_MS = 15 * 1000;

const screenCache = new Map(); // pane id -> { seq, at, text }

const lastScreenSample = new Map(); // pane id -> timestamp

// A pane's shell pid lasts as long as its terminal; memory is read every 10 s.
const RAM_TTL_MS = 10 * 1000;

const shellPids = new Map(); // pane id -> { terminal, pid }

let ramCache = { at: 0, table: new Map() };


async function paneRss(agents, now) {
  for (const id of shellPids.keys()) if (!agents.some((a) => a.pane_id === id)) shellPids.delete(id);
  const todo = agents.filter((a) => (shellPids.get(a.pane_id) || {}).terminal !== a.terminal_id);
  const worker = async () => {
    for (let a = todo.shift(); a; a = todo.shift()) {
      const pid = await herdr.shellPid(a.pane_id).catch(() => null);
      shellPids.set(a.pane_id, { terminal: a.terminal_id, pid });
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (now - ramCache.at >= RAM_TTL_MS) {
    ramCache.at = now;
    ramCache.table = await ram.processTable();
  }
  const out = {};
  for (const a of agents) {
    const { pid } = shellPids.get(a.pane_id) || {};
    if (pid) out[a.pane_id] = ram.treeRss(ramCache.table, pid);
  }
  return out;
}


async function headlessTreeRss(registryRows, now) {
  const liveHeadless = (registryRows || []).filter(
    (w) => w && w.mode === 'headless' && Number.isInteger(Number(w.pid)) && Number(w.pid) > 0
      && w.state !== 'done' && w.state !== 'failed' && w.archived !== true,
  );
  if (!liveHeadless.length) return {};
  if (now - ramCache.at >= RAM_TTL_MS || !ramCache.table.size) {
    ramCache.at = now;
    ramCache.table = await ram.processTable();
  }
  const out = {};
  for (const w of liveHeadless) {
    const kb = ram.treeRss(ramCache.table, Number(w.pid));
    if (Number.isFinite(kb)) out[w.id] = kb;
  }
  return out;
}


const SOURCES = ['auto', 't3', 'herdr', 'all'];

function resolveSource(source, env = process.env) {
  if (source === 't3' || source === 'herdr' || source === 'all') return source;
  if (env.ROOSTR_T3_BOARD === '0') return 'herdr';
  if (env.T3CODE_THREAD_ID && !env.HERDR_PANE_ID) return 't3';
  if (env.HERDR_PANE_ID || env.HERDR_ENV) return 'herdr';
  return 'all';
}

// One full data pass: Herdr snapshot, reports, screens where needed.
async function collect(opts, mem) {
  const now = Date.now();
  const source = resolveSource(opts && opts.source);
  let snap;
  let herdrOnline = true;
  if (source === 't3') {
    herdrOnline = false;
    snap = { agents: [], panes: [], workspaces: [], tabs: [], layouts: [] };
  } else {
    try {
      snap = await herdr.snapshot();
    } catch (e) {
      // Herdr stopped or unreachable: lose the panes, keep the board. The
      // standalone headless workers below still show from ~/.roostr/registry.json.
      herdrOnline = false;
      snap = { agents: [], panes: [], workspaces: [], tabs: [], layouts: [] };
    }
  }
  // Save the agent's real session id on the pane before anything reads the
  // snapshot, so backups and sessions.json can resume it later. Only a live
  // board writes metadata back; --json and --once stay read only.
  await sessions.resolveAgentSessions(snap, { herdr, writeBack: Boolean(opts.live), now }).catch(() => {});
  // A popup has no pane id of its own; Herdr still names its workspace.
  const home = (snap.panes.find((p) => p.pane_id === process.env.HERDR_PANE_ID) || {}).workspace_id
    || process.env.HERDR_WORKSPACE_ID || null;
  const ws = opts.workspace || (opts.scope === 'here' ? home : null);
  const myPaneId = process.env.HERDR_PANE_ID || null;
  const agents = _model.selectAgents(snap, ws, { myPaneId });
  const reports = {};
  const screens = {};
  const events = {};
  for (const a of agents) {
    reports[a.pane_id] = readReport(a.pane_id, now);
    if (state.validPaneId(a.pane_id)) events[a.pane_id] = state.readJson(state.eventFile(a.pane_id));
  }
  const todo = agents.filter((a) => _model.needsScreen(a, reports[a.pane_id]));
  // An idle screen does not change: reuse a read until the pane's status moves
  // or it is 15 s old. At most 3 reads at once, so a big crew is no burst.
  for (const id of screenCache.keys()) if (!snap.agents.some((a) => a.pane_id === id)) screenCache.delete(id);
  const fresh = (a) => {
    const c = screenCache.get(a.pane_id);
    return c && c.seq === a.state_change_seq && now - c.at < SCREEN_TTL_MS ? c : null;
  };
  const queue = todo.filter((a) => {
    const c = fresh(a);
    if (c) screens[a.pane_id] = c.text;
    return !c;
  });
  const worker = async () => {
    for (let a = queue.shift(); a; a = queue.shift()) {
      try {
        const text = await herdr.readPane(a.pane_id);
        screens[a.pane_id] = text;
        screenCache.set(a.pane_id, { seq: a.state_change_seq, at: now, text });
      } catch (e) {
        // unreadable pane: its numbers stay "?"
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const rss = await paneRss(agents, now);
  const trust = { ...(state.readJson(trustFile()) || {}) };
  const crewFor = crewResolver(opts);
  // A crew file you named with --crew is trusted as it is, after another
  // ownership and permission check on this load.
  if (opts.crew && crewfile.safeToRun(opts.crew)) {
    const c = crewFor(null);
    if (c) trust[c.file] = c.hash;
  }
  // Registry workers carry no workspace id, so scope them by the directories
  // of the board's own workspace. Orchestrators stay visible in every scope.
  let registryRows = readRegistry();
  if (source === 't3') {
    registryRows = registryRows.filter((w) => w && (w.owner === 't3' || (typeof w.parentId === 'string' && w.parentId.startsWith('t3:'))));
  }
  // T3 Code threads join the standalone rows: T3's own state, read-only,
  // in the same entry shape as the registry. Fail-soft — a missing or
  // locked T3 database yields no rows and never breaks the board.
  if (source !== 'herdr') {
    registryRows = registryRows.concat(t3board.snapshot());
  }
  if (ws) {
    const dirs = [...new Set(snap.panes.filter((p) => p && p.workspace_id === ws && p.cwd).map((p) => p.cwd))];
    registryRows = registryRows.filter((w) => {
      if (!w) return false;
      if (w.role === 'orchestrator') return true;
      const cwd = String(w.cwd || '');
      return dirs.some((d) => cwd === d || cwd.startsWith(d.endsWith('/') ? d : `${d}/`));
    });
  }
  const loadedConfig = config.loadConfig();
  for (const w of registryRows) {
    if (w && w.id && !reports[w.id]) reports[w.id] = readReport(w.id, now);
  }
  const headlessRss = await headlessTreeRss(registryRows, now);
  // tokscale is slow, so only a live board starts it; --once would wait on it.
  // Only exact-session tokscale matches are joined onto worker rows.
  const tokscaleData = opts.live ? tokscale.today(now) : null;
  const tokscaleWorkspaces = null;
  const model = _model.buildModel({
    snap, agents, screens, reports, events, rss, headlessRss, tokscale: tokscaleData, tokscaleWorkspaces, crewFor, mem, now, budget: opts.budget, trust, tagScope: opts.tagScope,
    registry: registryRows, hostMem: readHostMem(), herdrOnline, sort: opts.sort, showArchived: Boolean(opts.showArchived), hidePanes: opts.panes !== 'show',
    headName: loadedConfig.config.headName, headNames: config.HEAD_NAMES.map((h) => h.name),
    taskTitles: _model.loadTaskTitles([process.cwd(), opts.planDir]),
    hereCwd: opts.hereCwd || null,
    hereThreadId: opts.hereThreadId || null,
    source,
  });
  if (opts.live) {
    for (const a of agents) {
      if (!reports[a.pane_id] && screens[a.pane_id] != null) {
        const last = lastScreenSample.get(a.pane_id) || 0;
        if (now - last >= SCREEN_TTL_MS) {
          const scr = parseScreen(a.agent, screens[a.pane_id]);
          if (scr && (scr.tokens != null || scr.ctx != null || scr.cost != null || scr.model != null)) {
            try {
              appendUsage({
                at: new Date(now).toISOString(),
                pane: a.pane_id,
                model: scr.model || null,
                effort: scr.effort || null,
                tokens: scr.tokens !== undefined ? scr.tokens : null,
                input: scr.input !== undefined ? scr.input : null,
                output: scr.output !== undefined ? scr.output : null,
                cost: scr.cost !== undefined ? scr.cost : null,
                ctx: scr.ctx !== undefined ? scr.ctx : null,
                src: 'screen',
              });
              lastScreenSample.set(a.pane_id, now);
            } catch {
              // failure isolation
            }
          }
        }
      }
    }
  }
  model.snapshot = snap;
  model.home = home;
  model.source = source;
  model.scopeLabel = ws
    ? model.workspaces.get(ws) || ws
    : (opts && opts.scope === 'here'
      ? (opts.hereThreadId ? `t3:${String(opts.hereThreadId).slice(0, 8)}` : 'here')
      : 'all');
  model.config = loadedConfig.config;
  model.configWarnings = loadedConfig.warnings;
  // Codex has no statusline: its limits come from its newest session file.
  const usageReports = snap.agents.map((a) => reports[a.pane_id] || readReport(a.pane_id, now, true))
    .concat(codex.limits(now) || [])
    .concat(experiential.limits(now, { enabled: model.explabsEnabled }) || []);
  const limits = newestLimits(usageReports, now);
  model.limits = burn.forecast(limits, now, { save: Boolean(opts.live) });
  model.tokscale = tokscaleData;
  model.tokscaleWorkspaces = tokscaleWorkspaces;
  // The hourly chart costs a tokscale run per agent, so it starts only once
  // the today view has been opened.
  model.hourly = opts.live && opts.wantHourly && model.tokscale
    ? tokscale.hourly(now, Object.entries(model.tokscale.clients || {}).sort((x, y) => _views.tokensOf(y[1]) - _views.tokensOf(x[1])).map(([name]) => name))
    : null;
  model.update = opts.live ? update.check(now, { noUpdateCheck: opts.noUpdateCheck }) : null;
  return model;
}


function trustFile() {
  return path.join(state.stateDir(), 'trust.json');
}


// Allow the crew files as they are now: their checks start running. Grants
// for files that no longer exist go.
function trustCrews(crews) {
  const trust = state.readJson(trustFile()) || {};
  for (const f of Object.keys(trust)) if (!fs.existsSync(f)) delete trust[f];
  for (const c of crews) trust[c.file] = c.hash;
  state.writeJson(trustFile(), trust);
}


// What a row publishes to Herdr's sidebar in tokens mode. Unknown values are
// empty, which clears the token.
function sidebarTokens(r) {
  const value = (f) => (f && f.v !== undefined && f.v !== null ? f.v : null);
  const known = (f, fmt) => (value(f) === null ? '' : fmt(value(f)));
  const hasDisplayTag = Boolean((r.displayAgent && _state.TAG_RE.test(r.displayAgent)) || (r.label && _state.TAG_RE.test(r.label)));
  const model = value(r.model);
  const cost = value(r.cost);
  const labelName = r.label ? _state.stripTag(r.label) : '';
  const displayName = r.displayName && r.displayName !== r.paneId ? r.displayName : null;
  return {
    tag: hasDisplayTag ? '' : (r.tag || ''),
    name: displayName || labelName || r.agentName || r.kind || '',
    task: r.task ? ui.truncate(r.task, 40) : '',
    model: model === null ? '' : ui.truncate(_render.agentCell(r).text, 24),
    ctx: known(r.ctx, _model.fmtCtx),
    cost: cost === null ? '' : (r.cost && r.cost.src === 'estimate' ? `~${_model.fmtCost(cost)}` : _model.fmtCost(cost)),
    ram: known(r.ram, _model.fmtRam),
  };
}


// Colour tags outside the board. Tokens mode (the default) publishes $tag,
// $task, $model, $ctx, $cost, and $ram for Herdr's sidebar and never touches a
// label. Label mode prefixes the pane label with the
// mark, and puts it back after the lead renames the pane; it only writes when
// the prefix is missing, at most once per cooldown, so it never fights a
// rename or flickers. Metadata mode sets Herdr's display only agent text.
// Switching away from a mode takes its marks back off.
async function applyTags(model, opts, memo) {
  const now = Date.now();
  const myPaneId = process.env.HERDR_PANE_ID || null;
  const scope = model.tagScope === 'all' ? 'all' : 'here';
  const home = model.home || null;
  for (const r of model.rows) {
    if (myPaneId && r.paneId === myPaneId) continue;
    if (r.label && (r.label === '🐓ROOSTR🐓' || r.label.endsWith('🐓ROOSTR🐓') || r.label === 'crew-board')) continue;
    const inScope = scope === 'all' || Boolean(home && r.workspaceId === home);
    const mode = opts.tags || r.crewTags || 'label';
    // An unlabelled pane gets a label in label mode so its mark shows too.
    const tagged = Boolean(r.label && _state.TAG_RE.test(r.label));
    const base = r.label ? _state.stripTag(r.label) : (mode === 'label' ? (r.name && r.name !== r.paneId ? r.name : r.kind) : '');
    if (inScope && base && mode !== 'off') {
      // A pane created for a crew starts with its emoji. Keep that mark in the
      // label in every mode except off, so the pane header stays easy to match
      // to the board row even when the user chose tokens or metadata.
      const want = mode === 'label' || tagged ? `${r.tag} ${base}` : base;
      if (r.label !== want && want !== '' && now - (memo.renamed[r.paneId] || 0) >= RENAME_COOLDOWN_MS) {
        memo.renamed[r.paneId] = now;
        await herdr.renamePane(r.paneId, want).catch(() => {});
      }
    }
    if (mode === 'metadata') {
      const want = `${r.tag} ${r.kind}`;
      if (inScope && memo.display[r.paneId] !== want) {
        await herdr.setDisplayAgent(r.paneId, want).then(() => { memo.display[r.paneId] = want; }, () => {});
      }
    } else if (inScope && memo.display[r.paneId]) {
      delete memo.display[r.paneId];
      await herdr.clearDisplayAgent(r.paneId).catch(() => {});
    }
    const toks = memo.tokens || (memo.tokens = {});
    if (mode !== 'off') {
      const tokens = sidebarTokens(r);
      const want = JSON.stringify(tokens);
      const last = toks[r.paneId];
      if (!last || last.want !== want || now - last.at >= TOKEN_REFRESH_MS) {
        await herdr.setTokens(r.paneId, tokens, TOKEN_TTL_MS).then(() => { toks[r.paneId] = { want, at: now }; }, () => {});
      }
    } else if (toks[r.paneId]) {
      delete toks[r.paneId];
      await herdr.clearTokens(r.paneId, TOKEN_NAMES).catch(() => {});
    }
  }
}



Object.assign(module.exports, { RAM_TTL_MS, RENAME_COOLDOWN_MS, SCREEN_TTL_MS, SOURCES, TOKEN_NAMES, TOKEN_REFRESH_MS, TOKEN_TTL_MS, applyTags, censusFile, collect, crewResolver, lastScreenSample, newestLimits, paneRss, parseMeminfo, ramCache, readHostMem, readRegistry, registryFile, resolveSource, screenCache, shellPids, sidebarTokens, trustCrews, trustFile });

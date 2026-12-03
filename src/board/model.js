'use strict';
// src/board/model.js
// Part of the modular board (zero external dependencies). See src/board.js for
// the backward-compatible barrel that re-exports every symbol.


const fs = require('fs');
const path = require('path');
const { parseScreen, hasAdapter } = require('../adapters');
const checks = require('../checks');
const ram = require('../ram');
const advisor = require('../advisor');
const orchestrator = require('../orchestrator');
const { VERSION, COMMIT, label: buildLabel } = require('../version');
const pricing = require('../pricing');
const state = require('../state');
const sessions = require('../sessions');
const ui = require('../ui');
const surge = require('../surge');
const summary = require('../summary');
const { C, bold } = ui;

const _state = require('./state');

// Heaviest RAM first; a row with no reading sinks below every row that has one.
function sortRowsByRam(rows) {
  return rows.sort((a, b) => {
    const av = a && a.ram && Number.isFinite(a.ram.v) ? a.ram.v : null;
    const bv = b && b.ram && Number.isFinite(b.ram.v) ? b.ram.v : null;
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return bv - av;
  });
}


// A worker with no Herdr viewer: a headless run from the standalone registry.
// Everything a normal row carries is filled in, so the shared renderer treats
// it like any other worker.
function headlessRow(entry, rss, now, showArchived = false, extra = {}) {
  const status = entry.state === 'waiting-approval' ? 'blocked' : (entry.state || 'working');
  const role = entry.role || null;
  const isOrchestrator = ORCH_ROLES.has(String(role || '').toLowerCase()) || entry.mode === 'orchestrator';
  // A legacy orchestrator still stored as `headless` becomes an orchestrator row
  // here, so it is never retired with the ephemeral workers.
  const mode = isOrchestrator ? 'orchestrator' : (entry.mode === 'pane' ? 'pane' : 'headless');
  const displayName = entry.name || entry.id;
  const heartbeatAt = entry.lastHeartbeat || entry.updatedAt || null;
  const hb = typeof heartbeatAt === 'number' ? heartbeatAt : (heartbeatAt ? Date.parse(heartbeatAt) : NaN);
  const statusFor = Number.isFinite(hb) ? Math.max(0, now - hb) : 0;
  const archived = entry.archived === true;
  const rep = extra.report || {};
  const ts = extra.tokscaleSession || null;
  const tsTokens = ts && (Number.isFinite(ts.input) || Number.isFinite(ts.output))
    ? (ts.input || 0) + (ts.output || 0) + (ts.cacheRead || 0) + (ts.cacheWrite || 0)
    : null;
  const ctxField = _state.pick([rep.ctx, 'exact']);
  const tokensField = _state.pick([rep.tokens, 'exact'], [tsTokens, 'exact']);
  const costField = _state.pick([rep.cost, 'exact'], [ts && Number.isFinite(ts.cost) ? ts.cost : null, 'exact']);
  return {
    paneId: entry.id,
    workspaceId: null,
    workspace: entry.owner || entry.host || 'headless',
    tabId: null,
    tabNumber: 1,
    tab: null,
    tag: null,
    displayAgent: null,
    label: null,
    name: displayName,
    agentName: null,
    displayName,
    isNamed: true,
    labelName: null,
    role,
    isOrchestrator,
    parentId: entry.parentId || null,
    about: rep.about || null,
    task: entry.task || null,
    taskSrc: entry.task ? 'exact' : 'unknown',
    kind: entry.kind || 'headless',
    model: { v: entry.model || rep.model || null, src: (entry.model || rep.model) ? 'exact' : 'unknown' },
    effort: entry.effort || rep.effort || null,
    advisory: null,
    advisoryKind: null,
    modelStats: _state.plainObject(entry.modelStats) ? entry.modelStats : null,
    skills: Array.isArray(entry.skills) ? entry.skills.slice() : null,
    skillsRead: _state.plainObject(entry.skillsRead) ? { ...entry.skillsRead } : null,
    status,
    statusFor,
    statusExact: false,
    ctx: ctxField,
    tokens: tokensField,
    cost: costField,
    price: null,
    ram: { v: Number.isFinite(rss) ? rss : null, src: 'reported' },
    budget: null,
    session: entry.session || null,
    cwd: entry.cwd || null,
    crewTags: null,
    badges: archived && showArchived ? [{ name: '[archived]', kind: 'archived' }] : [],
    archived,
    archivedAt: entry.archivedAt || null,
    crew: null,
    surge: false,
    surgeMarker: null,
    owner: entry.owner || null,
    orchestrator: entry.orchestrator || null,
    host: entry.host || 'ovh',
    mode,
    source: 'reported',
    pid: entry.pid || null,
    command: entry.command || null,
    hibernated: entry.hibernated === true,
    startedAt: entry.startedAt || null,
    heartbeatAt,
    logFile: entry.logFile || null,
    threadLink: entry.threadLink || null,
    workspaceTabCount: 1,
  };
}


function isBoardAgent(a, myPaneId) {
  if (myPaneId && a.pane_id === myPaneId) return true;
  const title = (a.terminal_title_stripped || '').trim();
  if (title === 'crew-board' || title === '🐓ROOSTR🐓') return true;
  const stripped = (a.label || '').replace(/^[^\s\w]+/, '').trim();
  if (stripped === '🐓ROOSTR🐓' || stripped === 'crew-board') return true;
  return false;
}


function selectAgents(snap, workspace, opts = {}) {
  const workspaces = Array.isArray(snap && snap.workspaces) ? snap.workspaces : [];
  const rawAgents = Array.isArray(snap && snap.agents) ? snap.agents : [];
  const panes = Array.isArray(snap && snap.panes) ? snap.panes : [];
  const tabs = Array.isArray(snap && snap.tabs) ? snap.tabs : [];

  const wsLabel = new Map(workspaces.map((w) => [w.workspace_id, w.label]));
  const paneById = new Map(panes.filter((p) => p && p.pane_id).map((p) => [p.pane_id, p]));
  const myPaneId = (opts && opts.myPaneId) || null;
  const reports = (opts && opts.reports) || null;
  const savedByPane = (opts && opts.savedByPane) || null;
  const detectedByPane = (opts && opts.detectedByPane) || null;

  const agentByPane = new Map();
  for (const a of rawAgents) if (a && a.pane_id) agentByPane.set(a.pane_id, a);

  let agents = rawAgents.filter((a) => a && a.pane_id && !isBoardAgent(a, myPaneId));

  for (const p of panes) {
    if (!p || !p.pane_id || agentByPane.has(p.pane_id) || isBoardAgent(p, myPaneId)) continue;
    const hasAgentField = (typeof p.agent === 'string' && p.agent.trim() !== '') || Boolean(p.agent_session && p.agent_session.agent);
    const hasRestoreError = Boolean(p.restore_error);
    const hasSavedOrReport = Boolean((reports && reports[p.pane_id]) || (savedByPane && savedByPane.has(p.pane_id)));
    const hasCrewTag = typeof p.label === 'string' && _state.TAG_RE.test(p.label);
    const hasDetected = Boolean(detectedByPane && detectedByPane.has(p.pane_id));
    if (!hasAgentField && !hasRestoreError && !hasSavedOrReport && !hasCrewTag && !hasDetected) continue;

    const rep = reports && reports[p.pane_id];
    const saved = savedByPane && typeof savedByPane.get === 'function' ? savedByPane.get(p.pane_id) : null;
    const detected = detectedByPane && typeof detectedByPane.get === 'function' ? detectedByPane.get(p.pane_id) : null;
    const inferredKind = (typeof p.agent === 'string' && p.agent.trim())
      || (p.agent_session && typeof p.agent_session.agent === 'string' && p.agent_session.agent.trim())
      || (typeof detected === 'string' && detected.trim())
      || (saved && typeof saved.agent === 'string' && saved.agent.trim())
      || (rep && typeof rep.agent === 'string' && rep.agent.trim())
      || null;

    agents.push({
      ...p,
      pane_id: p.pane_id,
      workspace_id: p.workspace_id,
      tab_id: p.tab_id,
      agent: inferredKind,
      name: p.name || null,
      agent_status: p.restore_error ? 'blocked' : (p.agent_status || 'unknown'),
    });
  }

  if (workspace) agents = agents.filter((a) => a.workspace_id === workspace || wsLabel.get(a.workspace_id) === workspace);

  // A board, not a pane census: an unknown row with no agent and no session is a
  // leftover shell. `--all` brings the full census back.
  if (!(opts && opts.all)) {
    agents = agents.filter((a) => {
      if (!a) return false;
      if (a.agent) return true;
      if (a.agent_session && (a.agent_session.value || a.agent_session.agent)) return true;
      if (a.agent_status && a.agent_status !== 'unknown') return true;
      if (typeof a.label === 'string' && _state.TAG_RE.test(a.label)) return true;
      return false;
    });
  }

  const wsOrder = new Map(workspaces.map((w, i) => [w.workspace_id, i]));
  const tabOrder = new Map();
  tabs.forEach((t, i) => {
    if (t && t.tab_id) tabOrder.set(t.tab_id, typeof t.number === 'number' ? t.number : i);
  });
  const paneOrder = new Map(panes.map((p, i) => [p.pane_id, i]));

  return agents
    .map((a, i) => {
      const pane = paneById.get(a.pane_id);
      const tabId = a.tab_id || (pane && pane.tab_id) || null;
      const tOrd = tabId != null && tabOrder.has(tabId) ? tabOrder.get(tabId) : 1e9;
      const pOrd = paneOrder.has(a.pane_id) ? paneOrder.get(a.pane_id) : 1e9;
      return { a, i, tOrd, pOrd };
    })
    .sort((x, y) => (wsOrder.get(x.a.workspace_id) ?? 1e9) - (wsOrder.get(y.a.workspace_id) ?? 1e9)
      || x.tOrd - y.tOrd
      || x.pOrd - y.pOrd
      || x.i - y.i)
    .map((x) => x.a);
}


// Fields a report did not cover, so the screen is worth reading.
function needsScreen(agent, report) {
  if (!hasAdapter(agent.agent)) return false;
  return !report || report.ctx == null || report.tokens == null || report.cost == null || report.model == null;
}


// The terminal title as a task line. Claude Code and opencode keep it set to a
// short summary of the session; their default titles say nothing.
const DEFAULT_TITLES = /^(claude code|claude|opencode|oc|kilo|kilo code|agy|antigravity|gemini|codex|zsh|bash|fish|sh)$/i;

function titleTask(a) {
  const t = ui.clean(a.terminal_title_stripped).replace(/^[A-Za-z]{2,12} \| /, '').trim();
  return t && !DEFAULT_TITLES.test(t) ? t : null;
}


// A task line is a display label, not a path: a task id from tasks.json wins,
// else the file's basename. 48 cells is the widest a tree child can read.
const TASK_LABEL_MAX = 48;

const ORCH_ROLES = new Set(['orchestrator', 'head-honcho']);

// The board reads two feeds: the live Herdr panes plus the standalone
// registry ("herdr"), and the read-only T3 Code threads ("t3", src/t3board.js,
// which stamps host 't3'). `--source auto` picks from the runtime we are in;
// any other value filters the rows the board builds. The cycle order is the
// order the board documents its toggle in.
const SOURCES = ['auto', 't3', 'herdr', 'all'];

const T3_SOURCE_HOST = 't3';

// Resolve `auto` to a concrete feed: inside a T3 thread show T3 rows, inside a
// Herdr pane show Herdr and registry rows, and in a plain shell show everything.
// `env` is injectable so the rule is testable without touching process.env.
function resolveSource(source, env = process.env) {
  const s = typeof source === 'string' ? source.toLowerCase() : 'auto';
  if (s === 't3' || s === 'herdr' || s === 'all') return s;
  const e = env || {};
  if (e.T3CODE_THREAD_ID) return 't3';
  if (e.HERDR_PANE_ID || e.HERDR_ENV) return 'herdr';
  return 'all';
}

// Which feed a row came from. A Herdr pane is always "herdr"; a standalone row
// is "t3" only when t3board stamped it, so the registry stays with Herdr.
function rowSource(r) {
  if (r && r.mode !== 'pane' && r.host === T3_SOURCE_HOST) return 't3';
  return 'herdr';
}

// Pure: keep only the rows a resolved source allows. "all" and an unknown value
// pass every row through untouched.
function filterBySource(rows, source) {
  const s = source || 'all';
  if (s === 'all') return rows;
  if (s === 't3') return rows.filter((r) => rowSource(r) === 't3');
  if (s === 'herdr') return rows.filter((r) => rowSource(r) !== 't3');
  return rows;
}

function isPathLike(task) {
  return typeof task === 'string' && /[/\\]/.test(task);
}

// tasks.json rows keyed by id, brief path and basename so a worker carrying any
// of them finds its title.
function taskTitlesFrom(raw) {
  const out = {};
  const rows = raw && Array.isArray(raw.tasks) ? raw.tasks : [];
  for (const t of rows) {
    if (!t || typeof t.title !== 'string' || !t.title.trim()) continue;
    const title = t.title.trim();
    if (t.id) out[t.id] = title;
    if (t.brief) {
      out[t.brief] = title;
      out[path.basename(t.brief)] = title;
      out[path.basename(t.brief, '.md')] = title;
    }
  }
  return out;
}

// Read tasks.json from each directory (first hit wins) and return the title map.
function loadTaskTitles(dirs = []) {
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'orchestration', 'tasks.json'), 'utf8'));
      return taskTitlesFrom(raw);
    } catch {
      // Try the next directory.
    }
  }
  return {};
}

// The short label a tree child shows next to its task line.
function taskLabelFor(task, titles = {}) {
  if (typeof task !== 'string' || !task.trim()) return null;
  const raw = task.trim();
  // Only a bare path is reduced to its basename. A prose prompt keeps its words.
  const prose = /\s/.test(raw);
  const base = !prose && isPathLike(raw) ? path.basename(raw.replace(/[/\\]+$/, '')) : raw;
  const bare = base.replace(/\.md$/i, '');
  const byId = (titles && (titles[raw] || titles[base] || titles[bare])) || null;
  const label = byId || bare || base;
  return ui.truncate(label, TASK_LABEL_MAX);
}


// Heads always belong at the top level even before a role is written: the
// configured name, or every built-in boss title when the config says "auto".
function headNameSet(headName, headNames = []) {
  const set = new Set((headNames || []).filter(Boolean).map((n) => String(n).toLowerCase()));
  if (headName && headName !== 'auto') set.add(String(headName).toLowerCase());
  return set;
}

function isOrchestratorRow(row, heads) {
  if (!row) return false;
  if (row.isOrchestrator === true || row.mode === 'orchestrator') return true;
  if (ORCH_ROLES.has(String(row.role || '').toLowerCase())) return true;
  return Boolean(row.name && heads.has(String(row.name).toLowerCase()));
}

function blockedChildren(node) {
  return (node.children || []).filter((r) => r.status === 'blocked' || r.status === 'failed');
}

// The collapsed orchestrator summary: how many workers it owns and how many of
// them need a human.
function orchestratorSummary(node) {
  const total = (node.children || []).length;
  const bad = blockedChildren(node).length;
  return `${total} worker${total === 1 ? '' : 's'}${bad ? ` · ${bad} blocked/failed` : ''}`;
}

// Build the orchestrator tree. A worker belongs to the orchestrator its
// `parentId` names, else the one whose name matches its `orchestrator` string.
// An old record with neither groups under a synthetic head-honcho node, so
// nothing ever disappears from the board.
function buildTree(rows, { headName = null, headNames = [] } = {}) {
  const heads = headNameSet(headName, headNames);
  const all = Array.isArray(rows) ? rows : [];
  // In an orchestrator board, panes live outside the tree: only permanent
  // orchestrators and their ephemeral workers belong in it. A legacy board with
  // no orchestrator at all keeps its pane census grouped under head-honcho.
  const hasOrchestrator = all.some((row) => row && isOrchestratorRow(row, heads));
  const list = hasOrchestrator ? all.filter((row) => row && row.mode !== 'pane') : all;
  const nodes = new Map();
  const top = [];
  for (const row of list) {
    if (!isOrchestratorRow(row, heads)) continue;
    const node = { id: row.paneId, name: row.name, role: row.role || 'orchestrator', row, children: [], synthetic: false };
    nodes.set(row.paneId, node);
    top.push(node);
  }
  let head = null;
  const fallbackName = headName && headName !== 'auto' ? String(headName) : 'head-honcho';
  const headNode = () => {
    if (head) return head;
    const existing = top.find((n) => String(n.name).toLowerCase() === fallbackName.toLowerCase());
    if (existing) {
      head = existing;
      return head;
    }
    head = { id: fallbackName, name: fallbackName, role: 'head-honcho', row: null, children: [], synthetic: true };
    top.unshift(head);
    return head;
  };
  // A configured head is a top row even before anyone reports to it.
  if (headName && headName !== 'auto') {
    const named = top.find((n) => String(n.name).toLowerCase() === String(headName).toLowerCase());
    if (!named) headNode();
  }
  for (const row of list) {
    if (isOrchestratorRow(row, heads)) continue;
    let parent = row.parentId ? nodes.get(row.parentId) : null;
    const ownerKey = String(row.orchestrator || row.owner || '').trim().toLowerCase();
    if (!parent && ownerKey) {
      parent = top.find((n) => String(n.id || '').toLowerCase() === ownerKey
        || String(n.name || '').toLowerCase() === ownerKey
        || (n.row && String(n.row.owner || '').toLowerCase() === ownerKey)) || null;
    }
    if (!parent) parent = headNode();
    parent.children.push(row);
  }
  // A configured head with no children is still a top node; a synthetic node
  // only appears when it actually holds an orphan.
  top.sort((a, b) => {
    const ab = blockedChildren(a).length > 0 ? 0 : 1;
    const bb = blockedChildren(b).length > 0 ? 0 : 1;
    return ab - bb || String(a.name).localeCompare(String(b.name));
  });
  return top;
}

// Workers are the point of the board, so orchestrators start open. Folding is
// an explicit choice; starting folded hid every task, model and context row.
function treeOpenDefault(orchestrators) {
  return true;
}

function treeIsOpen(model, id, treeOpen) {
  if (!treeOpen || typeof treeOpen.has !== 'function') return treeOpenDefault(model.orchestrators);
  if (treeOpen.has(id)) return Boolean(treeOpen.get(id));
  return treeOpenDefault(model.orchestrators);
}

// Visible display entries in tree order: the orchestrator, then its children
// while it is open.
function visibleTree(model, treeOpen = null) {
  const out = [];
  for (const node of model.orchestrators || []) {
    const open = treeIsOpen(model, node.id, treeOpen);
    out.push({ node, row: node.row, depth: 0, open, index: out.length });
    if (!open) continue;
    for (const row of node.children || []) out.push({ node, row, depth: 1, open: true, index: out.length });
  }
  return out;
}


// A worker's cwd against tokscale's workspace keys: an exact resolved path
// first, then the nearest ancestor repository for legacy rows that stored a
// subdirectory. Returns the workspace totals or null.
function matchWorkspace(cwd, wsData) {
  const table = wsData && wsData.workspaces ? wsData.workspaces : null;
  if (!cwd || !table) return null;
  const resolved = path.resolve(String(cwd));
  let best = null;
  let bestLen = -1;
  for (const [key, w] of Object.entries(table)) {
    if (!w) continue;
    const k = path.resolve(String(key));
    if (k === resolved) return w;
    const prefix = k.endsWith(path.sep) ? k : `${k}${path.sep}`;
    if (resolved.startsWith(prefix) && k.length > bestLen) {
      best = w;
      bestLen = k.length;
    }
  }
  return best;
}


// Pure: Herdr snapshot + screens + reports + crew files -> board model.
// `budget` is the --budget default; `trust` maps crew files to the content
// hash you allowed (a crew file runs commands, so a new or changed one runs
// none until you allow it).
function buildModel({
  snap, agents, screens = {}, reports = {}, events = {}, rss = {}, headlessRss = {}, tokscale = null, tokscaleWorkspaces = null, crewFor = () => null, mem, now, budget = null, trust = {}, tagScope = null,
  registry = [], hostMem = null, herdrOnline = true, sort = null, showArchived = false, headName = null, headNames = [], taskTitles = {}, hidePanes = false,
  hereCwd = null, hereThreadId = null, source = 'all',
}) {
  const effectiveSource = resolveSource(source);
  const paneById = new Map(snap.panes.map((p) => [p.pane_id, p]));
  const tabById = new Map((snap.tabs || []).map((t) => [t.tab_id, t]));
  const wsTabIds = new Map();
  for (const t of snap.tabs || []) {
    if (!t || !t.workspace_id || !t.tab_id) continue;
    if (!wsTabIds.has(t.workspace_id)) wsTabIds.set(t.workspace_id, new Set());
    wsTabIds.get(t.workspace_id).add(t.tab_id);
  }
  const wsLabel = new Map(snap.workspaces.map((w) => [w.workspace_id, ui.clean(w.label) || w.workspace_id]));
  const live = new Set([...snap.panes.map((p) => p.pane_id), ...snap.agents.map((a) => a.pane_id)]);
  _state.assignTags(mem, agents.map((a) => a.pane_id), live);
  for (const id of Object.keys(mem.status)) if (!live.has(id)) delete mem.status[id];

  const crews = new Map();
  const checkList = [];
  const trusted = (crew) => Boolean(crew.hash) && trust[crew.file] === crew.hash;
  const advice = new Map();
  const inSurge = surge.isSurgeWindow(now);
  const recommend = (task, effort, model, crew = null) => {
    const key = JSON.stringify([task, effort, model, crew && crew.hash]);
    if (!advice.has(key)) advice.set(key, advisor.recommend(task, effort, model, { crew }));
    return advice.get(key);
  };
  const rows = agents.map((a) => {
    const pane = paneById.get(a.pane_id) || {};
    const label = typeof pane.label === 'string' ? pane.label : null;
    const parsed = _state.parseLabel(label);
    const agentKind = (a.agent || '').toLowerCase();
    const cleanLabelName = parsed.name ? parsed.name.toLowerCase() : null;
    const isDefaultAgentLabel = cleanLabelName && (cleanLabelName === agentKind || ['claude', 'opencode', 'agy', 'kilo', 'gemini'].includes(cleanLabelName)) && !parsed.task;
    // The Herdr agent name is the lowercase machine name. The panel label is
    // the human name and wins when it is not just the agent kind.
    const agentName = ui.clean(a.name) || null;
    const humanName = !isDefaultAgentLabel && parsed.name ? parsed.name : null;
    const displayName = humanName || agentName || parsed.name || a.pane_id;
    const isNamed = Boolean(humanName || agentName);
    const name = displayName;
    const crew = crewFor(a.cwd || pane.cwd) || null;
    if (crew && !crews.has(crew.file)) {
      crews.set(crew.file, crew);
      if (trusted(crew)) for (const c of crew.checks) checkList.push({ run: c.run, cwd: crew.dir });
    }
    // An unallowed crew file runs nothing and supplies nothing but its name.
    const ok = crew ? trusted(crew) : false;
    const extra = ok ? crew.panes[parsed.name] || crew.panes[name] || null : null;
    const rep = reports[a.pane_id] || {};
    const scr = screens[a.pane_id] != null ? parseScreen(a.agent, screens[a.pane_id]) : {};
    const st = _state.trackStatus(mem, a, now, events[a.pane_id]);
    const task = _state.pick([parsed.task, 'label'], [rep.task, 'exact'], [titleTask(a), 'screen']);

    const badges = [];
    if (extra && extra.report && fs.existsSync(extra.report)) badges.push({ name: 'REPORT READY', kind: 'report' });
    if (extra) {
      for (const c of extra.checks) {
        checkList.push({ run: c.run, cwd: crew.dir });
        const state = checks.state(c.run, crew.dir);
        if (state === true) badges.push({ name: c.name, kind: 'check' });
        else if (state === null) badges.push({ name: c.name, kind: 'unknown' });
      }
    }

    const modelField = _state.pick([rep.model, 'exact'], [extra && extra.model, 'crew'], [scr.model, 'screen']);
    const ctxField = _state.pick([rep.ctx, 'exact'], [scr.ctx, 'screen']);
    if (ctxField.v !== null && typeof ctxField.v === 'number' && ctxField.v >= 50) {
      badges.push({ name: 'COMPACT', kind: 'compact', level: ctxField.v >= 85 ? 'critical' : (ctxField.v >= 75 ? 'high' : 'warn') });
    }
    const effortVal = rep.effort || (scr && scr.effort) || null;
    const apiEstimate = pricing.estimate(modelField.v, rep);
    const costField = _state.pick([rep.cost, 'exact'], [scr.cost, 'screen'], [apiEstimate && apiEstimate.cost, 'estimate']);
    const rec = recommend(task.v, effortVal, modelField.v, ok ? crew : null);
    const isSurging = inSurge && surge.isDeepSeekModel(modelField.v);
    const tabId = a.tab_id || pane.tab_id || null;
    const tab = tabId ? tabById.get(tabId) : null;
    if (tabId && a.workspace_id) {
      if (!wsTabIds.has(a.workspace_id)) wsTabIds.set(a.workspace_id, new Set());
      wsTabIds.get(a.workspace_id).add(tabId);
    }

    return {
      paneId: a.pane_id,
      workspaceId: a.workspace_id || null,
      workspace: wsLabel.get(a.workspace_id) || a.workspace_id || '?',
      tabId,
      tabNumber: (tab && tab.number) || 1,
      tab: (tab && tab.label) || null,
      tag: mem.tags[a.pane_id],
      displayAgent: a.display_agent || pane.display_agent || null,
      label,
      name,
      agentName,
      displayName,
      isNamed,
      labelName: parsed.name,
      role: rep.role || null,
      parentId: rep.parentId || null,
      about: rep.about || null,
      task: task.v,
      taskSrc: task.src,
      kind: a.agent || '?',
      model: modelField,
      effort: effortVal,
      advisory: rec.advisory,
      advisoryKind: rec.kind,
      modelStats: rec.modelStats,
      status: st.status,
      statusFor: now - st.since,
      statusExact: st.exact,
      ctx: ctxField,
      tokens: _state.pick([rep.tokens, 'exact'], [scr.tokens, 'screen']),
      cost: costField,
      price: costField.src === 'estimate' && apiEstimate ? apiEstimate.rate : null,
      ram: _state.pick([rss[a.pane_id], 'exact']),
      budget: (extra && extra.budget) || budget || (ok && crew && crew.budget) || null,
      session: sessions.validSession(a.agent, rep.session) ? rep.session
        : (sessions.validSession(a.agent, a.session_id) ? a.session_id
          : (a.agent_session && sessions.validSession(a.agent, a.agent_session.value) ? a.agent_session.value : null)),
      cwd: a.cwd || pane.cwd || null,
      crewTags: ok && crew ? crew.tags : null,
      badges,
      archived: false,
      archivedAt: null,
      crew,
      surge: isSurging,
      surgeMarker: isSurging ? '2×' : null,
      owner: null,
      orchestrator: null,
      host: null,
      pid: null,
      command: null,
      hibernated: false,
      mode: 'pane',
      source: 'observed',
      startedAt: null,
      heartbeatAt: null,
      logFile: null,
      threadLink: null,
    };
  });

  for (const r of rows) {
    r.workspaceTabCount = (r.workspaceId && wsTabIds.has(r.workspaceId)) ? wsTabIds.get(r.workspaceId).size : 1;
  }

  // Blocked workers first within their workspace; otherwise the viewer's order.
  const wsOrder = new Map();
  for (const r of rows) if (!wsOrder.has(r.workspace)) wsOrder.set(r.workspace, wsOrder.size);

  // The standalone registry joins the observed rows: an entry with a live
  // Herdr pane enriches that row, a headless entry with no pane becomes a row
  // of its own.
  const byPane = new Map(rows.map((r) => [r.paneId, r]));
  const censusProcs = hostMem && Array.isArray(hostMem.processes) ? hostMem.processes : null;
  const reportedRss = (entry) => {
    if (entry.id && Number.isFinite(headlessRss[entry.id])) return headlessRss[entry.id];
    if (censusProcs) {
      const hit = censusProcs.find((p) => (Number.isFinite(entry.pid) && Number(p.pid) === Number(entry.pid))
        || (entry.command && p.command === entry.command));
      if (hit && Number.isFinite(hit.rssKb)) return hit.rssKb;
    }
    return Number.isFinite(entry.rssKb) ? entry.rssKb : null;
  };
  const registryList = Array.isArray(registry) ? registry : [];
  for (const entry of registryList) {
    if (!_state.plainObject(entry)) continue;
    const id = entry.paneId || entry.id;
    const target = id ? byPane.get(id) : null;
    const rss = reportedRss(entry);
    if (target) {
      target.owner = entry.owner || null;
      target.orchestrator = entry.orchestrator || null;
      target.host = entry.host || null;
      target.role = entry.role || target.role;
      if (entry.name) {
        target.name = entry.name;
        target.displayName = entry.name;
      }
      target.isOrchestrator = ORCH_ROLES.has(String(entry.role || target.role || '').toLowerCase())
        || entry.mode === 'orchestrator'
        || target.isOrchestrator === true;
      target.parentId = entry.parentId || target.parentId;
      target.hibernated = entry.hibernated === true;
      target.pid = Number.isFinite(entry.pid) ? entry.pid : target.pid;
      target.command = entry.command || target.command;
      target.startedAt = entry.startedAt || target.startedAt;
      target.logFile = entry.logFile || target.logFile;
      target.threadLink = entry.threadLink || target.threadLink;
      target.heartbeatAt = entry.lastHeartbeat || entry.updatedAt || null;
      target.mode = entry.mode || 'pane';
      target.source = 'reported';
      if (entry.archived === true) {
        target.archived = true;
        target.archivedAt = entry.archivedAt || null;
        if (showArchived && !target.badges.some((b) => b.kind === 'archived')) {
          target.badges.push({ name: '[archived]', kind: 'archived' });
        }
      }
      if (Number.isFinite(rss)) {
        target.rssKb = rss;
        if (!Number.isFinite(target.ram.v) || rss > target.ram.v) target.ram = { v: rss, src: 'reported' };
      }
      continue;
    }
    const entryRole = String(entry.role || '').toLowerCase();
    const entryMode = entry.mode || 'headless';
    const entryIsOrchestrator = ORCH_ROLES.has(entryRole) || entryMode === 'orchestrator';
    // Legacy orchestrators were stored as `headless`; include them so a
    // permanent identity never falls out of the board. A pane-only registry
    // entry with no live pane is a stale record, not a row.
    if (entryMode !== 'headless' && entryMode !== 'orchestrator' && !entryIsOrchestrator) continue;
    const tokscaleSession = entry.session && tokscale && tokscale.sessions ? tokscale.sessions[entry.session] : null;
    const row = headlessRow(entry, rss, now, showArchived, { report: reports[entry.id], tokscaleSession });
    if (entryIsOrchestrator) {
      const liveCandidates = rows.filter((r) => r.mode === 'pane').map((r) => ({
        paneId: r.paneId,
        names: [r.name, r.agentName, r.labelName, r.label],
        cwd: r.cwd,
        row: r,
      }));
      for (const a of snap.agents || []) {
        if (!a || !a.pane_id || byPane.has(a.pane_id)) continue;
        const p = paneById.get(a.pane_id) || {};
        const parsed = _state.parseLabel(typeof p.label === 'string' ? p.label : null);
        liveCandidates.push({
          paneId: a.pane_id,
          names: [a.name, parsed.name, p.label],
          cwd: a.cwd || p.cwd || null,
          agent: a,
        });
      }
      const entryNames = new Set([entry.name, entry.owner, entry.id]
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean));
      let match = liveCandidates.find((c) => (entry.paneId && c.paneId === entry.paneId) || (entry.id && c.paneId === entry.id));
      if (!match && entryNames.size) {
        match = liveCandidates.find((c) => c.names.some((n) => n && entryNames.has(String(n).trim().toLowerCase())));
      }
      if (!match && entry.cwd) {
        const entryCwd = path.resolve(String(entry.cwd));
        const cwdMatches = liveCandidates.filter((c) => c.cwd && path.resolve(String(c.cwd)) === entryCwd);
        if (cwdMatches.length === 1) match = cwdMatches[0];
      }
      if (match) {
        if (match.row) {
          const liveRow = match.row;
          if (liveRow.ram && Number.isFinite(liveRow.ram.v)) row.ram = liveRow.ram;
          if (liveRow.ctx && liveRow.ctx.v != null) row.ctx = liveRow.ctx;
          if (liveRow.tokens && liveRow.tokens.v != null) row.tokens = liveRow.tokens;
          if (liveRow.cost && liveRow.cost.v != null) row.cost = liveRow.cost;
          if (liveRow.model && liveRow.model.v != null) row.model = liveRow.model;
          if (liveRow.status) {
            row.status = liveRow.status;
            row.statusFor = liveRow.statusFor;
            row.statusExact = liveRow.statusExact;
          }
        } else if (match.agent) {
          const a = match.agent;
          const rep = reports[a.pane_id] || {};
          const scr = screens[a.pane_id] != null ? parseScreen(a.agent, screens[a.pane_id]) : {};
          const st = _state.trackStatus(mem, a, now, events[a.pane_id]);
          const liveRam = _state.pick([rss[a.pane_id], 'exact']);
          const liveModel = _state.pick([rep.model, 'exact'], [scr.model, 'screen']);
          const liveCtx = _state.pick([rep.ctx, 'exact'], [scr.ctx, 'screen']);
          const liveTokens = _state.pick([rep.tokens, 'exact'], [scr.tokens, 'screen']);
          const apiEst = pricing.estimate(liveModel.v, rep);
          const liveCost = _state.pick([rep.cost, 'exact'], [scr.cost, 'screen'], [apiEst && apiEst.cost, 'estimate']);
          if (Number.isFinite(liveRam.v)) row.ram = liveRam;
          if (liveCtx.v != null) row.ctx = liveCtx;
          if (liveTokens.v != null) row.tokens = liveTokens;
          if (liveCost.v != null) row.cost = liveCost;
          if (liveModel.v != null) row.model = liveModel;
          if (st && st.status) {
            row.status = st.status;
            row.statusFor = now - st.since;
            row.statusExact = st.exact;
          }
        }
      }
    }
    byPane.set(row.paneId, row);
    rows.push(row);
  }

  // The source filter drops the feed that does not apply before anything counts
  // rows: in T3 mode the Herdr panes and the registry go, in Herdr mode the T3
  // rows go, and `all` keeps everything.
  if (effectiveSource === 't3' || effectiveSource === 'herdr') {
    const kept = filterBySource(rows, effectiveSource);
    rows.length = 0;
    for (const r of kept) rows.push(r);
  }

  rows.sort((x, y) => wsOrder.get(x.workspace) - wsOrder.get(y.workspace) || (y.status === 'blocked') - (x.status === 'blocked'));
  if (sort === 'ram' || sort === true) sortRowsByRam(rows);
  // Archived ledger rows and terminal headless rows stay out of the default view;
  // the sort above already ran, so turning them on does not reshuffle the visible rows.
  const isRetiredHeadless = (r) => r.mode === 'headless' && (r.status === 'done' || r.status === 'failed');
  const retiredCount = showArchived ? 0 : rows.filter((r) => r.archived !== true && isRetiredHeadless(r)).length;
  // Every live pane row, independent of hidePanes, so callers can count them.
  const paneRows = rows.filter((r) => r.mode === 'pane');
  const paneCount = paneRows.length;
  // Roostr is worker first; a legacy Herdr pane is opt-in noise unless shown.
  let visibleRows = (showArchived ? rows : rows.filter((r) => r.archived !== true && !isRetiredHeadless(r)))
    .filter((r) => !hidePanes || r.mode !== 'pane' || r.isOrchestrator);
  const headSet = headNameSet(headName, headNames);
  if (hereThreadId) {
    const rawId = String(hereThreadId).trim();
    const targetOrchId = rawId.startsWith('t3:thread:') ? rawId : `t3:thread:${rawId}`;
    visibleRows = visibleRows.filter((r) => {
      if (r.paneId === targetOrchId || r.id === targetOrchId) return true;
      if (r.parentId === targetOrchId || r.orchestrator === targetOrchId) return true;
      if (r.owner === rawId || r.owner === targetOrchId) return true;
      return false;
    });
  } else if (hereCwd) {
    const root = path.resolve(String(hereCwd));
    const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    const matchesHere = (cwd) => {
      if (!cwd) return false;
      const resolved = path.resolve(String(cwd));
      return resolved === root || resolved.startsWith(rootPrefix);
    };
    const matchingOwners = new Set();
    for (const r of visibleRows) {
      if (r.mode === 'pane' || isOrchestratorRow(r, headSet)) continue;
      if (!matchesHere(r.cwd)) continue;
      for (const k of [r.owner, r.orchestrator, r.parentId]) if (k) matchingOwners.add(k);
    }
    visibleRows = visibleRows.filter((r) => {
      if (r.mode === 'pane') return true;
      if (isOrchestratorRow(r, headSet)) {
        return matchesHere(r.cwd)
          || matchingOwners.has(r.id)
          || matchingOwners.has(r.name)
          || matchingOwners.has(r.paneId)
          || (r.parentId && matchingOwners.has(r.parentId));
      }
      return matchesHere(r.cwd);
    });
  }

  for (const r of visibleRows) {
    r.taskLabel = taskLabelFor(r.task, taskTitles);
    // Only a single path token gets the dim full-path line. Prose that happens to
    // contain a slash (a prompt with a file reference) stays a one-line label.
    r.taskPath = isPathLike(r.task) && !/\s/.test(r.task.trim()) ? r.task : null;
  }
  // Orchestrators are permanent identities: they render even with no workers and
  // even when their last state is done or failed. Only an explicit archive hides
  // one, and the default view already dropped archived rows above.
  const orchestrators = buildTree(visibleRows, { headName, headNames });
  const isOrch = (r) => isOrchestratorRow(r, headSet);
  const workerRows = visibleRows.filter((r) => r.mode !== 'pane' && !isOrch(r));

  const crewChecks = [];
  for (const crew of crews.values()) {
    if (!trusted(crew)) continue;
    for (const c of crew.checks) crewChecks.push({ name: c.name, state: checks.state(c.run, crew.dir) });
  }
  const all = [...crews.values()];
  const trustedCrews = all.filter(trusted);
  const daily = trustedCrews.map((c) => c.dailyBudget).filter(Boolean);
  const crewTagScope = trustedCrews.some((c) => c.tagScope === 'all') ? 'all' : 'here';
  const resolvedTagScope = tagScope === 'all' || tagScope === 'here' ? tagScope : crewTagScope;
  const primaryCrew = trustedCrews[0] || null;
  return {
    rows: visibleRows,
    orchestrators,
    workerRows,
    paneRows,
    orchestratorCount: orchestrators.length,
    workerCount: workerRows.length,
    paneCount,
    hiddenPanes: hidePanes ? paneCount : 0,
    retiredCount,
    crews: all,
    untrusted: all.filter((c) => !trusted(c) && (
      c.checks.length || Object.keys(c.panes).length || c.budget !== null || c.dailyBudget !== null || c.tags !== null
    )),
    dailyBudget: daily.length ? Math.min(...daily) : null,
    crewChecks,
    checkList,
    now,
    workspaces: wsLabel,
    live,
    tagScope: resolvedTagScope,
    checkConcurrency: primaryCrew ? primaryCrew.checkConcurrency : 3,
    checkTimeoutMs: primaryCrew ? primaryCrew.checkTimeoutMs : 2000,
    explabsEnabled: trustedCrews.some((c) => c.explabsEnabled),
    hostMem,
    herdrOnline,
    source: effectiveSource,
  };
}


function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}


function fmtTokens(n) {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
}


function fmtCost(n) {
  return n >= 100 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`;
}


// How full a budget is: 'over' at 100%, 'near' from 80%, else null.
function budgetState(cost, budget) {
  if (cost === null || !budget) return null;
  if (cost >= budget) return 'over';
  return cost >= budget * 0.8 ? 'near' : null;
}

const BUDGET_PAINT = { over: C.red, near: C.amber };


function fmtCtx(n) {
  return `${Math.round(n)}%`;
}


// KiB as megabytes, or gigabytes from 1000M up.
function fmtRam(kb) {
  const mb = kb / 1024;
  return mb < 1000 ? `${Math.round(mb)}M` : `${(mb / 1024).toFixed(1)}G`;
}


// A model name short enough for the agent column: "claude-opus-5-5" and
// "Claude Opus 5.5" become "Opus 5.5"; a provider prefix ("openai/...") goes.
function shortModel(m) {
  const s = String(m).replace(/\[.*?\]/g, '').trim().replace(/^[^/\s]+\//, '');
  const id = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/i.exec(s);
  if (id) return `${id[1][0].toUpperCase()}${id[1].slice(1)} ${id[2]}${id[3] ? `.${id[3]}` : ''}`;
  return s.replace(/^claude\s+/i, '');
}


function toJsonRows(model) {
  return model.rows.map((r) => {
    const { crew, ...rest } = r;
    return { ...rest, crewFile: crew ? crew.file : null };
  });
}


// The board snapshot is also a stable API: older callers spread the summary and
// compare it whole. The new counts are serialized in JSON (through toJSON) but
// kept non-enumerable so that spread still yields the pre-existing shape.
function withCounts(base, counts) {
  const summary = { ...base };
  for (const [key, value] of Object.entries(counts)) {
    Object.defineProperty(summary, key, { value, enumerable: false, configurable: true });
  }
  Object.defineProperty(summary, 'toJSON', {
    value: () => ({ ...summary, ...counts }),
    enumerable: false,
  });
  return summary;
}

function toJson(model) {
  const base = { total: model.rows.length, working: 0, idle: 0, blocked: 0, done: 0, unknown: 0 };
  const orchestrators = Number.isFinite(model.orchestratorCount)
    ? model.orchestratorCount
    : (model.orchestrators || []).length;
  const workers = Number.isFinite(model.workerCount)
    ? model.workerCount
    : model.rows.filter((r) => r.mode !== 'pane' && !ORCH_ROLES.has(String(r.role || '').toLowerCase())).length;
  const panes = Number.isFinite(model.paneCount)
    ? model.paneCount
    : model.rows.filter((r) => r.mode === 'pane').length;
  const summary = withCounts(base, { orchestrators, workers, panes });
  let totalCost = null;
  for (const r of model.rows) {
    if (['working', 'idle', 'blocked', 'done'].includes(r.status)) summary[r.status]++;
    else summary.unknown++;
    if (r.cost && Number.isFinite(r.cost.v)) {
      totalCost = (totalCost === null ? 0 : totalCost) + r.cost.v;
    }
  }
  summary.totalCost = totalCost;
  const scope = model.scopeLabel || 'all';
  return {
    schema: 1,
    version: VERSION,
    commit: COMMIT || null,
    generatedAt: new Date(Number.isFinite(model.now) ? model.now : Date.now()).toISOString(),
    scope,
    workspace: scope === 'all' ? null : scope,
    summary,
    hostMem: model.hostMem || null,
    panes: toJsonRows(model),
  };
}

// ------------------------------------------------------------------ runtime



Object.assign(module.exports, { BUDGET_PAINT, DEFAULT_TITLES, ORCH_ROLES, SOURCES, TASK_LABEL_MAX, blockedChildren, budgetState, buildModel, buildTree, matchWorkspace, fmtCost, fmtCtx, fmtDuration, fmtRam, fmtTokens, filterBySource, headNameSet, headlessRow, isBoardAgent, isOrchestratorRow, isPathLike, loadTaskTitles, needsScreen, orchestratorSummary, resolveSource, rowSource, selectAgents, shortModel, sortRowsByRam, taskLabelFor, taskTitlesFrom, titleTask, toJson, toJsonRows, treeIsOpen, treeOpenDefault, visibleTree });

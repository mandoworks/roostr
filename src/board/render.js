'use strict';
// src/board/render.js
// Part of the modular board (zero external dependencies). See src/board.js for
// the backward-compatible barrel that re-exports every symbol.


const os = require('os');
const path = require('path');
const ram = require('../ram');
const { VERSION, COMMIT, label: buildLabel } = require('../version');
const state = require('../state');
const ui = require('../ui');
const names = require('../names');
const surge = require('../surge');
const summary = require('../summary');
const { C, bold } = ui;

const _state = require('./state');
const _model = require('./model');
const _views = require('./views');
const _index = require('./index');

const VERSION_LABEL = buildLabel();


// A terminal chunk while a task is being edited. Enter, Escape and Backspace
// only count when the chunk is exactly that key; anything else is text, so a
// paste cannot press a board shortcut or quit.
function editChunk(chunk) {
  if (chunk === '\r' || chunk === '\n') return { action: 'save' };
  if (chunk === '\x1b' || chunk === '\x03') return { action: 'cancel' };
  if (chunk === '\x7f' || chunk === '\b') return { action: 'backspace' };
  if (chunk.startsWith('\x1b')) return { action: 'ignore' };
  return { action: 'text', text: String(chunk).replace(/[\x00-\x1f\x7f]/g, ' ') };
}


// The label the board writes when you edit a task line: the label's own name
// (or the worker name), the new task, and the row's current colour tag.
function editedLabel(r, task) {
  const name = r.labelName || r.name;
  const tag = r.tag ? `${r.tag} ` : '';
  const t = String(task).replace(/\s+/g, ' ').trim();
  return t ? `${tag}${name}${_state.SEP}${t}` : `${tag}${name}`;
}

// ------------------------------------------------------------------ render


// Table columns in display order: state, worker (name else id), model, effort,
// skills, RAM, cost, ctx, tokens, tag. A narrow terminal first drops the state
// word (keeping glyph and age), then columns give way in `drop` order, lowest
// first: tag, tokens, ctx, skills, cost, eff, ram. State, worker and model never
// drop; the section header is the owner, so there is no owner column.
const COLUMNS = [
  { key: 'state', head: 'state' },
  { key: 'worker', head: 'worker', max: 32 },
  { key: 'agent', head: 'model', max: 20 },
  { key: 'effort', head: 'eff', drop: 6 },
  { key: 'skills', head: 'skills', drop: 4 },
  { key: 'ram', head: 'ram', right: true, drop: 7 },
  { key: 'cost', head: 'cost', right: true, drop: 5 },
  { key: 'ctx', head: 'ctx', right: true, drop: 3 },
  { key: 'tokens', head: 'tokens', right: true, drop: 2 },
  { key: 'tag', head: '', drop: 1 },
];

// In "line" view the task line keeps at least this many cells before columns
// start to go. "auto" puts a task beside its row when it fits, else under it;
// "wrap" always puts it under.
const MIN_TASK = 24;

const VIEWS = ['auto', 'line', 'wrap', 'cards'];

const TAG_MODES = ['tokens', 'label', 'metadata', 'off'];


// Reasoning effort as it fits in the eff column.
const EFFORT = { low: 'low', medium: 'med', high: 'high', xhigh: 'xh', max: 'max' };


// An orchestrator is live while it works or its heartbeat is fresh; otherwise
// it is idle. It is never "ended": the identity is permanent.
function isLiveRow(r, now) {
  if (!r) return false;
  if (r.status === 'working') return true;
  const hb = r.heartbeatAt ? (typeof r.heartbeatAt === 'number' ? r.heartbeatAt : Date.parse(r.heartbeatAt)) : NaN;
  return Number.isFinite(hb) && (now - hb) <= 120e3;
}


// An orchestrator row, whichever shape it arrived in.
function isOrchRow(r) {
  return Boolean(r) && (r.isOrchestrator === true || r.mode === 'orchestrator'
    || _model.ORCH_ROLES.has(String(r.role || '').toLowerCase()));
}


// Every visible worker row, for the pulse and the banner: the orchestrators
// never mix in, and a legacy pane census stands in when workerRows is empty.
function workerView(model) {
  const treeChildren = Array.isArray(model.orchestrators) ? model.orchestrators.flatMap((n) => n.children || []) : null;
  if (Array.isArray(model.workerRows) && model.workerRows.length) return model.workerRows.filter((r) => !isOrchRow(r));
  if (treeChildren && treeChildren.length) return treeChildren.filter((r) => !isOrchRow(r));
  return (model.rows || []).filter((r) => !isOrchRow(r));
}


// The agent column: the model when known, else "?".
function agentCell(r) {
  if (!r.model || r.model.v === null) return { text: '?', paint: C.dim };
  const base = _model.shortModel(r.model.v);
  const isSurging = Boolean(r.surge || r.surgeMarker || (r.now && surge.isSurgeWindow(r.now) && surge.isDeepSeekModel(r.model.v)));
  if (isSurging) {
    return { text: `${base} 2×`, paint: C.amber };
  }
  return { text: base, paint: r.model.src === 'screen' ? C.screen : C.text };
}


// Reasoning effort cell: "low", "med", "high", or "?" when unknown.
function effortCell(r) {
  if (!r.effort) return { text: '?', paint: C.dim };
  const label = EFFORT[r.effort] || r.effort;
  return { text: label, paint: C.text };
}


// Plain text and a painter for every cell of a row. Exact values in normal
// text, screen values tinted, "?" dim (red is kept for blocked workers).
function tabBadge(r) {
  if (!r) return null;
  const hasNamedTab = Boolean(r.tab && !/^\d+$/.test(r.tab));
  if (!(r.tabNumber > 1 || hasNamedTab)) return null;
  return `[t${r.tabNumber || 1}${hasNamedTab ? `:${r.tab}` : ''}]`;
}


// A synthetic head-honcho node has no worker row of its own; give it just
// enough of one to flow through the shared cell code.
function orchestratorPseudo(node, now) {
  return {
    _synthetic: true,
    paneId: node.id, name: node.name, displayName: node.name, isNamed: true, label: null,
    role: node.role || 'orchestrator', isOrchestrator: true, parentId: null, about: null, task: null, taskSrc: 'unknown',
    kind: 'orchestrator', model: { v: null, src: 'unknown' }, effort: null, status: 'working',
    statusFor: 0, statusExact: true, ctx: { v: null, src: 'unknown' }, tokens: { v: null, src: 'unknown' },
    cost: { v: null, src: 'unknown' }, ram: { v: null, src: 'unknown' }, budget: null, tab: null,
    tabNumber: 1, tag: null, displayAgent: null, labelName: null, badges: [], archived: false,
    surge: false, surgeMarker: null, mode: 'orchestrator', source: 'reported', session: null,
    skills: null, skillsRead: null, modelStats: null,
    cwd: null, logFile: null, threadLink: null, pid: null, command: null, hibernated: false, now,
  };
}


function treeEntries(model, treeOpen) {
  // Hand-built models in tests have no tree; fall back to the flat rows so a
  // selected index still means something.
  if (!Array.isArray(model.orchestrators)) {
    return (model.rows || []).map((row, index) => ({ row, depth: 0, index, open: true, node: null }));
  }
  return _model.visibleTree(model, treeOpen).map((e) => ({
    ...e,
    row: e.row || orchestratorPseudo(e.node, model.now),
  }));
}

function entryRow(model, treeOpen, index) {
  const entry = treeEntries(model, treeOpen)[index];
  return entry ? entry.row : null;
}


// A hibernated worker freed its RAM on purpose, so a reading of zero is a state,
// not a measurement: the row says "sleeping" rather than a bare "0B".
function ramCell(r) {
  const f = r.ram || { v: null, src: 'unknown' };
  if (r.hibernated === true || f.v === 0) return { text: 'sleeping', paint: C.amber };
  if (f.v === null) return { text: '?', paint: C.dim };
  return { text: _model.fmtRam(f.v), paint: f.src === 'screen' ? C.screen : C.text };
}


// The worker cell: the optional alias when there is one, else the id. When both
// exist and the column has room, the id rides dim in parentheses.
function workerCell(r) {
  const tb = tabBadge(r);
  const idPart = tb ? `${r.paneId} ${tb}` : r.paneId;
  const named = Boolean(r.name && r.name !== r.paneId);
  if (!named) return { text: idPart, paint: C.dim };
  const text = `${r.name} (${idPart})`;
  return {
    text,
    paint: (s) => {
      const at = s.indexOf(` (${r.paneId}`);
      if (at < 0) return bold(C.title(s));
      return bold(C.title(s.slice(0, at))) + C.dim(s.slice(at));
    },
  };
}


function rowCells(r, shortState) {
  const paintStatus = _state.STATUS_PAINT[r.status] || C.dim;
  const time = r.statusExact ? _model.fmtDuration(r.statusFor) : `≥${_model.fmtDuration(r.statusFor)}`;
  const glyph = _state.STATUS_GLYPH[r.status] || '?';
  const label = shortState ? glyph : `${glyph} ${r.status}`;
  const asleep = r.hibernated === true;
  const readSkills = Object.values(r.skillsRead || {}).filter(Boolean).length;
  const skillsText = Array.isArray(r.skills) && r.skills.length ? `${readSkills}/${r.skills.length}` : '?';
  const val = (f, fmt) => (f.v === null
    ? { text: '?', paint: C.dim }
    : { text: fmt(f.v), paint: f.src === 'screen' ? C.screen : C.text });
  return {
    tag: { text: r.tag || '', paint: (s) => s },
    worker: workerCell(r),
    agent: agentCell(r),
    effort: effortCell(r),
    skills: { text: skillsText, paint: skillsText === '?' ? C.dim : C.text },
    state: {
      text: `${label} ${time}${asleep ? ' hibernated' : ''}`,
      paint: (s) => {
        const head = paintStatus(s.slice(0, label.length));
        const rest = s.slice(label.length);
        if (!asleep) return head + C.dim(rest);
        const at = rest.indexOf('hibernated');
        if (at < 0) return head + C.dim(rest);
        return head + C.dim(rest.slice(0, at)) + bold(C.amber(rest.slice(at)));
      },
    },
    ctx: ctxCell(r, val(r.ctx, _model.fmtCtx)),
    tokens: val(r.tokens, _model.fmtTokens),
    cost: costCell(r, estimatedCost(r, val(r.cost, _model.fmtCost))),
    ram: ramCell(r),
  };
}


function ctxState(ctx) {
  if (ctx === null || typeof ctx !== 'number') return null;
  if (ctx >= 85) return 'critical';
  if (ctx >= 75) return 'high';
  if (ctx >= 50) return 'warn';
  if (ctx >= 30) return 'warm';
  return null;
}

const CTX_PAINT = {
  critical: (s) => bold(C.red(s)),
  high: (s) => bold(C.amber(s)),
  warn: (s) => C.amber(s),
  warm: (s) => C.cyan(s),
};


function ctxCell(r, cell) {
  const st = ctxState(r.ctx.v);
  return st ? { text: cell.text, paint: CTX_PAINT[st] } : cell;
}


// The line a click on a surge badge or a ctx cell flashes.
const SURGE_TOOLTIP = '▲ 2× peak hours (14:00 to 18:00 UTC): 5h rolling quota burns twice as fast';

function ctxTooltip(r) {
  const v = Math.round(r.ctx.v);
  const tail = r.ctx.v >= 85 ? 'critical context ceiling; hand off or split worker'
    : r.ctx.v >= 50 ? 'context dilution zone (>50k tokens); run /clear before next task'
      : 'healthy context window (<30% warm reuse threshold)';
  return `ctx ${v}%: ${tail}`;
}


// An API estimate is not a bill: it carries a tilde and the screen tint.
function estimatedCost(r, cell) {
  if (r.cost.src !== 'estimate' || r.cost.v === null) return cell;
  return { text: `~${cell.text}`, paint: C.screen };
}


// The cost cell turns amber near the worker's budget and red over it.
function costCell(r, cell) {
  const b = _model.budgetState(r.cost.v, r.budget);
  return b ? { text: cell.text, paint: (s) => bold(_model.BUDGET_PAINT[b](s)) } : cell;
}


function badgeTexts(r) {
  return r.badges.map((b) => (b.kind === 'unknown' ? ` ? ${b.name} ` : ` ${b.name} `));
}


function taskWidth(r) {
  const t = r.task === null ? 1 : ui.strWidth(r.task);
  return t + badgeTexts(r).reduce((n, b) => n + b.length + 1, 0);
}


// The task line with its badges. When space is short, badges give way (last
// first) before the task text drops below 12 cells.
function taskCell(r, width) {
  const texts = badgeTexts(r);
  const taskLen = r.task === null ? 1 : ui.strWidth(r.task);
  let n = texts.length;
  const badgeW = () => texts.slice(0, n).reduce((w, b) => w + b.length + 1, 0);
  while (n > 0 && width - badgeW() < Math.min(taskLen, 12)) n--;
  const paint = r.taskSrc === 'screen' ? C.screen : C.text;
  const task = r.task === null ? C.dim('?') : paint(ui.truncate(r.task, Math.max(4, width - badgeW())));
  const badges = r.badges.slice(0, n).map((b, i) => {
    if (b.kind === 'compact') {
      if (b.level === 'critical') return bold(C.red(texts[i]));
      if (b.level === 'high') return bold(C.amber(texts[i]));
      return C.amber(texts[i]);
    }
    if (b.kind === 'report') return bold(C.gold(texts[i]));
    if (b.kind === 'unknown') return C.dim(texts[i]);
    if (b.kind === 'archived') return C.dim(texts[i]);
    return C.green(texts[i]);
  }).join(' ');
  return task + (badges ? ` ${badges}` : '');
}


// Auto-omit optional columns whose values are all null/empty across visible
// non-synthetic rows so standalone headless boards stay uncluttered.
function isOptionalColumnEmpty(key, rows) {
  const data = rows.filter((r) => r && !r._synthetic);
  if (!data.length) return false;
  // ctx, tokens and cost always render: an unknown row shows a dim "?".
  if (key === 'effort') return data.every((r) => !r.effort);
  if (key === 'skills') return data.every((r) => !Array.isArray(r.skills) || !r.skills.length);
  if (key === 'tag') return data.every((r) => !r.tag);
  return false;
}


// Size every column to its widest cell, then give way until the row fits:
// in "line" view the task line needs MIN_TASK cells beside the columns; in
// "wrap" view it sits on its own line under them.
function fitColumns(rows, width, view) {
  const room = view === 'line' ? Math.min(MIN_TASK, Math.max(1, ...rows.map(taskWidth))) : 0;
  const activeColumns = COLUMNS.filter((c) => !isOptionalColumnEmpty(c.key, rows));
  for (const shortState of [false, true]) {
    const cells = rows.map((r) => rowCells(r, shortState));
    let cols = activeColumns.map((c) => ({
      ...c,
      w: Math.min(c.max || Infinity, Math.max(ui.strWidth(c.head), ...cells.map((x) => ui.strWidth(x[c.key].text)))),
    }));
    const used = () => 5 + cols.reduce((n, c) => n + c.w + 1, 0);
    if (!shortState && used() + room > width) continue;
    const order = cols.filter((c) => c.drop).sort((a, b) => a.drop - b.drop);
    while (used() + room > width && order.length) {
      const d = order.shift();
      cols = cols.filter((c) => c !== d);
    }
    return { cols, cells, taskW: Math.max(4, width - used()) };
  }
  return null;
}


function crewTitle(model) {
  if (model && model.scopeLabel === 'all') {
    const cwd = path.resolve(process.cwd());
    const localCrews = [...new Set((model.crews || [])
      .filter((c) => c && c.dir && (cwd === path.resolve(c.dir) || cwd.startsWith(`${path.resolve(c.dir)}${path.sep}`)))
      .map((c) => c.name)
      .filter(Boolean))];
    if (localCrews.length) return localCrews.join(', ');
    return path.basename(cwd);
  }
  const crewNames = [...new Set((model.crews || []).map((c) => c.name).filter(Boolean))];
  if (crewNames.length) return crewNames.join(', ');
  if (model.scopeLabel && model.scopeLabel !== 'all') return model.scopeLabel;
  return path.basename(process.cwd());
}


function clock(now) {
  const d = new Date(now);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}


// The clickable menu bar. Returns the line and its hit regions.
function menuBar(arg1, arg2, arg3, arg4, arg5, arg6) {
  let menu;
  let width;
  let hitsArg = null;
  let yArg = 0;
  let activeDrawer = null;

  if (typeof arg2 === 'number' && typeof arg1 === 'object' && arg1 && !arg1.rows) {
    menu = arg1;
    width = arg2;
    activeDrawer = arg3 || (menu && menu.activeDrawer) || null;
  } else if (typeof arg2 === 'number' && typeof arg3 === 'object' && arg3) {
    menu = arg3;
    width = arg2;
    hitsArg = arg4;
    yArg = typeof arg5 === 'number' ? arg5 : 0;
    activeDrawer = arg6 || (menu && menu.activeDrawer) || null;
  } else {
    menu = (typeof arg1 === 'object' && arg1 && !arg1.rows) ? arg1 : (arg3 || {});
    width = typeof arg2 === 'number' ? arg2 : 100;
    activeDrawer = arg3 || (menu && menu.activeDrawer) || null;
  }

  const provider = ui.clean(menu.provider);
  const items = [
    ['view', `view: ${menu.view}`],
    ['scope', `scope: ${menu.scope}`],
  ];
  if (menu.source) {
    const srcLabel = menu.source === 'auto' && menu.resolvedSource ? `auto(${menu.resolvedSource})` : menu.source;
    items.push(['source', `J jefas: ${srcLabel}`]);
  }
  if (menu.approvals) {
    items.push(['approvals', 'A approvals']);
  }
  if (menu.spawn) {
    items.push(['spawn', 'S spawn']);
  }
  if (menu.skills) {
    items.push(['skills', 'K skills']);
  }
  if (menu.paneCount || menu.paneMode) {
    items.push(['panemode', menu.paneMode ? 'P workers' : 'P panes']);
  }
  items.push(['options', 'o options']);
  if (menu.orchestration) {
    items.push(
      ['orchestrate', 'O orchestrate']
    );
  }
  if (provider) {
    const sub = menu.subview && menu.subview !== 'all'
      ? (menu.subview.startsWith(provider + ' ') ? menu.subview.slice(provider.length + 1) : menu.subview)
      : null;
    items.push(['provider', sub ? `usage: ${provider} (${sub})` : `usage: ${provider}`]);
  }
  items.push(['today', 'd today']);
  if (menu.update) items.push(['update', menu.update]);
  items.push(['help', '? keys']);
  items.push(['refresh', 'r refresh']);
  let line = '';
  let x = 0;
  const hits = [];
  for (const [action, rawText] of items) {
    const isActive = Boolean(activeDrawer && activeDrawer === action);
    const text = isActive ? `▾ ${rawText}` : rawText;
    const t = `[${text}]`;
    if (x + ui.strWidth(t) > width) break;
    const h = { action, x0: x, x1: x + ui.strWidth(t) - 1 };
    hits.push(h);
    if (hitsArg && Array.isArray(hitsArg)) hitsArg.push({ ...h, y: yArg });
    line += (isActive ? bold(C.cyan(t)) : C.cyan(t)) + ' ';
    x += ui.strWidth(t) + 1;
  }
  const pKeys = provider ? (menu.hasSubviews ? ' p [' : ' p') : '';
  const orchKeys = menu.orchestration ? ' O C' : '';
  const hint = menu.notice
    ? bold(C.green(` ✓ ${menu.notice}`))
    : ` ↑↓ ↵ · right click menu · e v w s o d K${orchKeys}${pKeys}${menu.trust ? ' a' : ''}${menu.update ? ' u' : ''} ? q`;
  if (x + ui.strWidth(hint) <= width) line += (menu.notice ? hint : C.dim(hint));
  return { line, hits };
}


// A workspace group header in the all workspaces view: the name framed by
// heavy rules in its workspace colour, then its worker count and any blocked
// workers. ▾ open, ▸ folded; clicking it toggles.
function wsHeader(name, rows, folded, paint) {
  const blocked = rows.filter((r) => r.status === 'blocked').length;
  const count = `${rows.length} worker${rows.length === 1 ? '' : 's'}`;
  const mark = folded ? '▸' : '▾';
  const rule = paint('━━━━━━');
  return `${paint(mark)} ${rule} ${bold(paint(name))} ${rule}  ${C.text(count)}${blocked ? `  ${C.red(`◼ ${blocked} blocked`)}` : ''}`;
}


// Pane mode: a flat table of the live Herdr panes, the full pane id first. It
// never mixes into the worker tree; it is a separate view (`P`).
const PANE_COLUMNS = [
  { key: 'pane', head: 'pane' },
  { key: 'workspace', head: 'workspace' },
  { key: 'agent', head: 'agent' },
  { key: 'state', head: 'state' },
  { key: 'model', head: 'model', max: 20 },
  { key: 'ram', head: 'ram', right: true },
];

function paneTableLines(paneRows, width, selected) {
  const rows = Array.isArray(paneRows) ? paneRows : [];
  const hits = [];
  if (!rows.length) return { lines: [C.dim('  no live Herdr panes · P workers')], hits };
  const cells = rows.map((r) => ({
    pane: { text: r.paneId, paint: C.text },
    workspace: { text: r.workspace || '?', paint: C.text },
    agent: { text: r.displayAgent || r.kind || '?', paint: C.text },
    state: rowCells(r, true).state,
    model: agentCell(r),
    ram: ramCell(r),
  }));
  const cols = PANE_COLUMNS.map((c) => ({
    ...c,
    w: Math.min(c.max || Infinity, Math.max(ui.strWidth(c.head), ...cells.map((x) => ui.strWidth(x[c.key].text)))),
  }));
  // Narrow terminals give up columns from the right, never the pane id.
  const used = () => 2 + cols.reduce((n, c) => n + c.w + 1, 0);
  for (let i = cols.length - 1; i >= 1 && used() > width; i--) cols.splice(i, 1);
  const head = '  ' + cols.map((c) => (c.right ? ui.padStart(c.head, c.w) : ui.padEnd(c.head, c.w))).join(' ');
  const lines = [C.dim(head)];
  rows.forEach((r, i) => {
    const line = '  ' + cols.map((c) => ui.cell(cells[i][c.key].text, c.w, cells[i][c.key].paint, c.right)).join(' ');
    const bg = i === selected ? BG.selected : r.status === 'blocked' ? BG.alarm : null;
    let colX = 2;
    for (const c of cols) {
      if (c.key === 'pane' && colX < width) {
        hits.push({ action: 'copy-id', paneId: r.paneId, index: i, y: lines.length, x0: Math.max(0, colX - 1), x1: Math.min(width - 1, colX + c.w) });
      }
      colX += c.w + 1;
    }
    hits.push({ action: 'row', index: i, y: lines.length, x0: 0, x1: width - 1 });
    lines.push(bgLine(ui.clip(line, width), bg, width));
  });
  return { lines, hits };
}


// The alarm line at the top: blocked workers, workers over budget, and today's
// spend over the daily budget. Each alert keeps its kind so blocked reads
// differently from a budget warning. Empty when all is well.
function banner(model) {
  const parts = [];
  const rows = workerView(model);
  const blocked = rows.filter((r) => r.status === 'blocked');
  if (blocked.length) {
    const who = blocked.map((r) => `${r.name} ${_model.fmtDuration(r.statusFor)}`).join(' · ');
    parts.push({ kind: 'blocked', text: `◼ ${blocked.length} BLOCKED: ${who}` });
  }
  const compact = rows.filter((r) => r.ctx && typeof r.ctx.v === 'number' && r.ctx.v >= 75);
  if (compact.length) {
    const who = compact.map((r) => `${r.name} ${Math.round(r.ctx.v)}%`).join(' · ');
    parts.push({ kind: 'compact', text: `⚡ ${compact.length} HIGH CTX: ${who} (compact recommended)` });
  }
  const over = rows.filter((r) => _model.budgetState(r.cost.v, r.budget) === 'over');
  if (over.length) {
    const who = over.map((r) => `${r.name} ${_model.fmtCost(r.cost.v)}/${_model.fmtCost(r.budget)}`).join(' · ');
    parts.push({ kind: 'budget', text: `$ ${over.length} OVER BUDGET: ${who}` });
  }
  const ts = model.tokscale;
  if (ts && _model.budgetState(ts.total, model.dailyBudget) === 'over') {
    parts.push({ kind: 'daily', text: `$ TODAY ${_model.fmtCost(ts.total)}/${_model.fmtCost(model.dailyBudget)}` });
  }
  const s = surge.surgeBanner(model);
  if (s) {
    parts.push({ kind: s.kind, text: s.text });
  }
  return parts;
}


// One line per usage source: a bar per window, coloured by how full it is,
// and when it resets.
function limitsLine(l, now, hits = null, index = 0) {
  let x = 0;
  const src = ui.clean(l.source);
  x += ui.strWidth(src) + 2;

  const parts = l.windows.map((w, wi) => {
    if (wi > 0) x += 3;
    if (w.used == null) {
      if (w.name.startsWith('[')) {
        x += ui.strWidth(w.name);
        return bold(C.cyan(w.name));
      }
      const plain = w.cap ? `${w.name} ?/${w.cap}` : w.name;
      x += ui.strWidth(plain);
      return w.cap ? `${C.text(w.name)} ${C.dim(`?/${w.cap}`)}` : C.text(w.name);
    }
    const pct = Math.max(0, Math.min(100, w.used));
    const fill = Math.round(pct / 10);
    const paint = pct >= 85 ? C.red : pct >= 60 ? C.amber : C.green;
    const barWidth = ui.strWidth(w.name) + 1 + 10 + 1 + ui.strWidth(`${Math.round(w.used)}%`);
    if (hits) {
      hits.push({
        action: 'tooltip',
        text: `${w.name}: ${Math.round(w.used)}% quota used${w.resets ? ` (resets ${_views.fmtReset(w.resets * 1000, now)})` : ''}`,
        x0: x,
        x1: x + barWidth - 1,
        index,
      });
    }
    x += barWidth;

    const cap = w.cap ? ` ${C.dim(`(${w.cap})`)}` : '';
    if (w.cap) x += ui.strWidth(` (${w.cap})`);

    const reset = w.resets ? ` ${C.dim(`resets ${_views.fmtReset(w.resets * 1000, now)}`)}` : '';
    if (w.resets) x += ui.strWidth(` resets ${_views.fmtReset(w.resets * 1000, now)}`);

    let pace = '';
    if (w.pace >= 0.05) {
      const p = w.pace;
      const paceVal = p >= 10 ? Math.round(p) : p.toFixed(1);
      const paceStr = ` ⚡ ${paceVal}×`;
      const paceWidth = ui.strWidth(paceStr);
      if (hits) {
        hits.push({
          action: 'tooltip',
          text: `⚡ burn pace: ${paceVal}× sustainable rate (${p >= 2 ? 'critically high burn' : p >= 1 ? 'faster than sustainable pace' : 'healthy pace'})`,
          x0: x + 1,
          x1: x + paceWidth - 1,
          index,
        });
      }
      x += paceWidth;
      const paintPace = p >= 2 ? C.red : p >= 1 ? C.amber : C.green;
      pace = ` ${bold(paintPace(`⚡ ${paceVal}×`))}`;
    }

    let eta = '';
    if (w.eta) {
      const etaStr = ` ⚠ out in ~${_model.fmtDuration(w.eta - now)}`;
      const etaWidth = ui.strWidth(etaStr);
      if (hits) {
        hits.push({
          action: 'tooltip',
          text: `⚠ quota run-out: window exhausts in ~${_model.fmtDuration(w.eta - now)} at current burn rate`,
          x0: x + 1,
          x1: x + etaWidth - 1,
          index,
        });
      }
      x += etaWidth;
      eta = ` ${bold(C.amber(`⚠ out in ~${_model.fmtDuration(w.eta - now)}`))}`;
    }

    return `${C.text(w.name)} ${paint('█'.repeat(fill))}${C.dim('░'.repeat(10 - fill))} ${paint(`${Math.round(w.used)}%`)}${cap}${reset}${pace}${eta}`;
  });
  return `${bold(C.accent(ui.clean(l.source)))}  ${parts.join('   ')}`;
}


// A background across the full width: grey for the selected row, dark red
// for a blocked one and the banner.
const BG = { selected: 237, alarm: 52 };

function bgLine(line, bg, width) {
  if (!bg) return line;
  const pad = ' '.repeat(Math.max(0, width - ui.strWidth(line)));
  if (!ui.colorOn()) {
    // Reverse video is an attribute, so a selection still reads with no colour.
    return bg === BG.selected ? `\x1b[7m${line}${pad}\x1b[27m` : line;
  }
  return `\x1b[48;5;${bg}m${line}${pad}\x1b[49m`;
}


// options: width, height, error, load, view, `provider` (whose usage bars
// show; the first one when unset), `subview` (specific source or 'all'),
// and for the live board `menu`
// ({ tags, view, scope, provider, subview }), `help` (show the keys instead of the
// rows), `selected` (row index), `detail` (show the selected row's detail
// box), `edit` ({ text }),
// `folded` (a Set of workspace names shown as one line) and `hits` (an array
// the click regions are pushed into).
function render(model, {
  width = 100, height = 0, error = null, load = os.loadavg(), view = 'auto', menu = null, selected = -1, edit = null, hits = null,
  folded = new Set(), provider = null, subview = null, help = false, detail = false, today = false, metric = 'tokens',
  backups = null, logView = null, setup = null, headPicker = null, options = false, orchestrate = null, approvals = null, spawn = null, skills = null,
  treeOpen = null, contextMenu = null, paneMode = false, stop = null,
} = {}) {
  const lines = [];
  const regions = [];
  const wsList = [...new Set(model.rows.map((r) => r.workspace))];
  const wsPaint = (name) => ui.WS[Math.max(0, wsList.indexOf(name)) % ui.WS.length];
  // Line 0 is a four-zone live status bar: the crew, the crew pulse, today's
  // spend and burn pace, then the clock and load. The Herdr pane header already
  // carries the board name, so the line does not repeat it.
  // Only workers count: orchestrators are permanent identities, never a
  // working row. `model.workerRows` is the truth; a legacy pane board with no
  // registry worker still shows its census under the section header, so the
  // tree children stand in when workerRows is empty.
  const workerSource = workerView(model);
  const statusOf = (s) => workerSource.filter((r) => r.status === s).length;
  const working = statusOf('working');
  const idle = statusOf('idle');
  const blocked = statusOf('blocked');
  const done = statusOf('done');
  const orchCount = Number.isFinite(model.orchestratorCount) ? model.orchestratorCount : (model.orchestrators || []).length;
  const workerCount = workerSource.length;
  const crewName = ui.clean(crewTitle(model));
  const tight = width < 110;
  const z1 = bold(C.accent(`${orchCount} jefa${orchCount === 1 ? '' : 's'} · ${workerCount} worker${workerCount === 1 ? '' : 's'}`))
    + (crewName && !tight ? C.dim(`   ${crewName}`) : '');
  const tiny = width < 90;
  let z2 = tiny
    ? `${C.green(`● ${working}`)} · ${C.amber(`○ ${idle}`)}${blocked > 0 ? ` · ${bold(C.red(`◼ ${blocked}`))}` : ''}${done > 0 ? ` · ${C.cyan(`✓ ${done}`)}` : ''}`
    : `${C.green(`● ${working} working`)} · ${C.amber(`○ ${idle} idle`)}`;
  if (!tiny) {
    if (blocked > 0) z2 += ` · ${bold(C.red(`◼ ${blocked} blocked`))}`;
    if (done > 0) z2 += ` · ${C.cyan(`✓ ${done} done`)}`;
  }
  const ts0 = model.tokscale;
  let z3 = ts0 ? C.text(`today ${_model.fmtCost(ts0.total)}`) : '';
  const hm = model.hostMem;
  if (hm && (Number.isFinite(hm.physFreeKb) || Number.isFinite(hm.swapUsedKb))) {
    const phys = Number.isFinite(hm.physFreeKb) ? `${_model.fmtRam(hm.physFreeKb)} free` : '?';
    const swap = Number.isFinite(hm.swapUsedKb) ? `${_model.fmtRam(hm.swapUsedKb)} used` : '?';
    z3 += (z3 ? '   ' : '') + C.text(`mem ${phys} · swap ${swap}`);
  }
  let maxPace = 0;
  for (const l of (model.limits || [])) {
    for (const w of (l.windows || [])) if (typeof w.pace === 'number' && w.pace > maxPace) maxPace = w.pace;
  }
  const paceLabel = maxPace >= 10 ? String(Math.round(maxPace)) : maxPace.toFixed(1);
  if (maxPace >= 0.05) {
    const paintPace = maxPace >= 2 ? C.red : maxPace >= 1 ? C.amber : C.green;
    z3 += (z3 ? ' ' : '') + bold(paintPace(`⚡ ${paceLabel}×`));
  }
  const loads = load.map((n) => n.toFixed(2));
  const z4 = width < 105 ? `${clock(model.now)} · load ${loads[0]}` : `${clock(model.now)}  load ${loads.join(' ')}`;
  const offered = menu && menu.update ? menu.update : null;
  const versionText = offered ? `${VERSION_LABEL} ⬆` : VERSION_LABEL;
  const versionPaint = offered ? bold(C.amber(versionText)) : C.dim(versionText);
  const zRight = (z3 ? z3 + '   ' : '') + z4 + '   ' + versionPaint;
  const zLeft = `${z1}   ${z2}`;
  const gap = Math.max(1, width - ui.strWidth(zLeft) - ui.strWidth(zRight));
  lines.push(zLeft + ' '.repeat(gap) + zRight);
  // Click regions on line 0: crew pulse, today spend, burn pace, and load.
  const z2x = ui.strWidth(z1) + 3;
  regions.push({ action: 'tooltip', y: 0, x0: z2x, x1: z2x + ui.strWidth(z2) - 1, text: `crew pulse: ${working} working, ${idle} idle${blocked ? `, ${blocked} blocked` : ''}${done ? `, ${done} done` : ''}` });
  const z3x = ui.strWidth(zLeft) + gap;
  if (ts0) {
    regions.push({ action: 'today', y: 0, x0: z3x, x1: z3x + ui.strWidth(`today ${_model.fmtCost(ts0.total)}`) - 1 });
  }
  if (maxPace >= 0.05) {
    const bolt = `⚡ ${paceLabel}×`;
    const boltX = z3x + ui.strWidth(z3) - ui.strWidth(bolt);
    regions.push({ action: 'tooltip', y: 0, x0: boltX, x1: boltX + ui.strWidth(bolt) - 1, text: `⚡ burn pace: ${paceLabel}× sustainable rate (${maxPace >= 2 ? 'critically high burn' : maxPace >= 1 ? 'faster than sustainable pace' : 'healthy pace'})` });
  }
  const z4x = z3x + (z3 ? ui.strWidth(z3) + 3 : 0);
  const loadAt = z4x + z4.indexOf('load ');
  const cores = os.cpus ? os.cpus().length : 0;
  regions.push({ action: 'tooltip', y: 0, x0: loadAt, x1: Math.min(width - 1, z4x + ui.strWidth(z4) - 1), text: `load 1m/5m/15m: ${loads.join(', ')} across ${cores} CPU core${cores === 1 ? '' : 's'}` });
  const verX = z4x + ui.strWidth(z4) + 3;
  regions.push({
    action: 'tooltip', y: 0, x0: verX, x1: Math.min(width - 1, verX + ui.strWidth(versionText) - 1),
    text: `roostr ${VERSION_LABEL} on this device${offered ? ` · v${offered} available, press u` : ' · run scripts/update.sh to match another device'}`,
  });
  if (menu) {
    const activeDrawer = contextMenu ? 'context' : (orchestrate ? 'orchestrate' : (skills ? 'skills' : (today ? 'today' : (logView ? 'log' : (backups ? 'backups' : (options ? 'options' : (spawn ? 'spawn' : (help ? 'help' : null))))))));
    const bar = menuBar(menu, width, activeDrawer);
    for (const h of bar.hits) regions.push({ ...h, y: lines.length });
    lines.push(bar.line);
  }

  if (model.crewChecks.length) {
    const pills = model.crewChecks.map((c) => {
      const name = ui.clean(c.name);
      if (c.state === true) return C.green(`● ${name}`);
      if (c.state === false) return C.dim(`○ ${name}`);
      return C.dim(`? ${name}`);
    });
    // Clicking a check pill flashes whether it is passing, failing, or not run.
    let cx = 0;
    model.crewChecks.forEach((c, i) => {
      const w = ui.strWidth(pills[i]);
      const state = c.state === true ? 'passing' : (c.state === false ? 'failing' : 'not yet evaluated');
      regions.push({ action: 'tooltip', y: lines.length, x0: cx, x1: cx + w - 1, text: `check ${ui.clean(c.name)}: ${state}` });
      cx += w + 2;
    });
    lines.push(pills.join('  '));
  }
  for (const crew of model.crews) {
    for (const e of crew.errors) lines.push(C.red(ui.clean(`crew file ${crew.file}: ${e}`)));
  }
  for (const crew of model.untrusted || []) {
    const how = menu ? 'press a (or click) to allow' : 'open roostr and press a to allow';
    regions.push({ action: 'trust', y: lines.length, x0: 0, x1: width - 1 });
    lines.push(C.amber(ui.clean(`crew file new or changed, off until you allow it: ${how} · ${crew.file}`)));
  }
  const alerts = banner(model);
  if (alerts.length) {
    const line = alerts.map((a) => (a.kind === 'blocked' ? bold(C.red(a.text)) : a.kind === 'compact' ? bold(C.amber(a.text)) : C.amber(a.text))).join(C.dim(' │ '));
    lines.push(ui.clip(line, width));
  }
  if (error) lines.push(C.red(ui.clean(`herdr: ${error}`)));
  for (const w of model.configWarnings || []) lines.push(C.amber(ui.clean(`config: ${w}`)));
  lines.push(C.dim('─'.repeat(width)));

  if (approvals) {
    const ap = _views.approvalLines(approvals, width, model.now);
    for (const h of ap.hits || []) regions.push({ ...h, y: lines.length + h.y });
    lines.push(...ap.lines);
  } else if (skills) {
    const sk = _views.skillLines(skills, width);
    for (const h of sk.hits || []) regions.push({ ...h, y: lines.length + h.y });
    lines.push(...sk.lines);
  } else if (spawn) {
    const sp = _views.spawnLines(spawn, width, model.now);
    for (const h of sp.hits || []) regions.push({ ...h, y: lines.length + h.y });
    lines.push(...sp.lines);
  } else if (orchestrate) {
    const orch = _views.orchestrateLines(orchestrate, model, width);
    for (const h of orch.hits) regions.push({ ...h, y: lines.length + h.y });
    lines.push(...orch.lines);
  } else if (setup) {
    lines.push(..._views.setupLines(setup, width));
  } else if (help && menu) {
    lines.push(..._views.helpLines(menu, _views.providers(model.limits), width));
  } else if (headPicker) {
    lines.push(..._views.headLines(headPicker, width));
  } else if (today) {
    const td = _views.todayLines(model, width, metric);
    for (const h of td.hits) regions.push({ ...h, y: lines.length + h.y });
    lines.push(...td.lines);
  } else if (logView) {
    lines.push(..._views.logViewLines(logView, width, model.now));
  } else if (backups) {
    lines.push(..._views.backupLines(backups, width, model.now));
  } else if (options) {
    lines.push(..._views.optionsLines(model, menu, width, metric));
  } else if (paneMode) {
    const pt = paneTableLines(model.paneRows, width, selected);
    for (const h of pt.hits) regions.push({ ...h, y: lines.length + h.y });
    lines.push(...pt.lines);
  } else if (view === 'cards') {
    const multiWs = new Set(model.rows.map((r) => r.workspace)).size > 1;
    let lastWs = null;
    model.rows.forEach((r, i) => {
      if (multiWs && r.workspace !== lastWs) {
        regions.push({ action: 'fold', workspace: r.workspace, y: lines.length, x0: 0, x1: width - 1 });
        lines.push(wsHeader(r.workspace, model.rows.filter((x) => x.workspace === r.workspace), folded.has(r.workspace), wsPaint(r.workspace)));
        lastWs = r.workspace;
      }
      if (multiWs && folded.has(r.workspace)) return;

      const isSel = i === selected;
      const bg = isSel ? BG.selected : (r.status === 'blocked' ? BG.alarm : null);
      const c = rowCells(r, false);
      const tagStr = r.tag ? `${r.tag} ` : '';
      const namePaint = r.status === 'blocked' ? C.red : (r.isNamed || r.name !== r.paneId ? C.title : C.dim);
      const nameText = bold(namePaint(r.name));
      const effStr = r.effort ? ` (${r.effort})` : '';
      const modelStr = r.model.v ? `${_model.shortModel(r.model.v)}${effStr}` : '?';
      const surgeBadge = (r.surge || r.surgeMarker) ? ` ${bold(C.amber('▲ 2× SURGE'))}` : '';
      const archivedBadge = r.archived ? ` ${C.dim('[archived]')}` : '';
      const tb = tabBadge(r);
      const headLeft = `${tagStr}${nameText} ${C.dim(`(${r.kind})`)} · ${C.cyan(r.paneId)}${tb ? ` ${C.dim(tb)}` : ''} · ${C.text(modelStr)}${surgeBadge}${archivedBadge}`;
      const headRight = c.state.paint(c.state.text);
      const gap1 = Math.max(2, width - 4 - ui.strWidth(headLeft) - ui.strWidth(headRight));
      const line1 = `  ${headLeft}${' '.repeat(gap1)}${headRight}`;

      let ctxMeter = '';
      if (r.ctx && typeof r.ctx.v === 'number') {
        const fill = Math.max(0, Math.min(10, Math.round(r.ctx.v / 10)));
        const paintCtx = r.ctx.v >= 85 ? C.red : (r.ctx.v >= 50 ? C.amber : C.green);
        ctxMeter = `ctx ${paintCtx('█'.repeat(fill))}${C.dim('░'.repeat(10 - fill))} ${paintCtx(`${Math.round(r.ctx.v)}%`)} · `;
      }
      const line2 = `    ${ctxMeter}${c.tokens.paint(c.tokens.text)} tokens · ${c.cost.paint(c.cost.text)} · ram ${c.ram.paint(c.ram.text)}`;

      const taskContent = r.task ? C.text(ui.clean(r.task)) : C.dim('no task assigned');
      const line3 = `    ${C.dim('task:')} ${taskContent}`;

      // Narrow regions first: they must win over the full-width row regions.
      if (surgeBadge) {
        const surgeX = 2 + ui.strWidth(headLeft) - ui.strWidth(surgeBadge);
        regions.push({ action: 'tooltip', index: i, y: lines.length, x0: surgeX, x1: surgeX + ui.strWidth(surgeBadge) - 1, text: SURGE_TOOLTIP });
      }
      regions.push({ action: 'copy-id', paneId: r.paneId, index: i, y: lines.length, x0: 0, x1: width - 1 });
      regions.push({ action: 'jump', paneId: r.paneId, index: i, y: lines.length, x0: 0, x1: width - 1 });
      regions.push({ action: 'row', index: i, y: lines.length, x0: 0, x1: width - 1 });
      lines.push(bgLine(ui.clip(line1, width), bg, width));

      if (ctxMeter) {
        regions.push({ action: 'tooltip', index: i, y: lines.length, x0: 4, x1: 4 + ui.strWidth(ctxMeter) - 1, text: ctxTooltip(r) });
      }
      regions.push({ action: 'detail', paneId: r.paneId, index: i, y: lines.length, x0: 0, x1: width - 1 });
      regions.push({ action: 'row', index: i, y: lines.length, x0: 0, x1: width - 1 });
      lines.push(bgLine(ui.clip(line2, width), bg, width));

      regions.push({ action: 'edit', paneId: r.paneId, index: i, y: lines.length, x0: 0, x1: width - 1 });
      regions.push({ action: 'row', index: i, y: lines.length, x0: 0, x1: width - 1 });
      lines.push(bgLine(ui.clip(line3, width), bg, width));

      lines.push('');
    });
    if (model.rows.length === 0) lines.push(C.dim('  no workers'));
  } else {
    const entries = treeEntries(model, treeOpen);
    const { cols, cells, taskW } = fitColumns(entries.map((e) => e.row), width, view);
    const indent = 3;
    const headPrefix = ' '.repeat(indent + 2);
    const head = headPrefix + cols.map((c) => (c.right ? ui.padStart(c.head, c.w) : ui.padEnd(c.head, c.w))).join(' ');
    lines.push(C.dim(view === 'line' && ui.strWidth(head) + 10 <= width ? `${head} task line` : head));

    entries.forEach((e) => {
      const r = e.row;
      const i = e.index;
      const isOrch = e.depth === 0;
      const mark = isOrch ? `${e.open ? '▾' : '▸'} ` : `${' '.repeat(indent)}└ `;
      const colStart = ui.strWidth(mark);
      const line = mark + cols.map((c) => ui.cell(cells[i][c.key].text, c.w, cells[i][c.key].paint, c.right)).join(' ');
      const bg = i === selected ? BG.selected : r.status === 'blocked' ? BG.alarm : null;
      let colX = colStart;
      for (const c of cols) {
        if (c.key === 'worker' && colX < width) {
          regions.push({ action: 'jump', paneId: r.paneId, index: i, y: lines.length, x0: Math.max(0, colX - 1), x1: Math.min(width - 1, colX + c.w) });
          regions.push({ action: 'copy-id', paneId: r.paneId, index: i, y: lines.length, x0: Math.max(0, colX - 1), x1: Math.min(width - 1, colX + c.w) });
        } else if (c.key === 'tag' && colX < width) {
          regions.push({ action: 'jump', paneId: r.paneId, index: i, y: lines.length, x0: Math.max(0, colX - 1), x1: Math.min(width - 1, colX + c.w) });
        } else if (c.key === 'state' && colX < width) {
          const canRecover = r.status === 'blocked' && _index.orchestrationEnabled(model.config, { menu });
          regions.push({ action: canRecover ? 'recover' : 'detail', paneId: r.paneId, index: i, y: lines.length, x0: Math.max(0, colX - 1), x1: Math.min(width - 1, colX + c.w) });
        } else if (c.key === 'agent' && (r.surge || r.surgeMarker) && colX < width) {
          regions.push({ action: 'tooltip', index: i, y: lines.length, x0: Math.max(0, colX - 1), x1: Math.min(width - 1, colX + c.w), text: SURGE_TOOLTIP });
        } else if (c.key === 'ctx' && r.ctx && typeof r.ctx.v === 'number' && colX < width) {
          regions.push({ action: 'tooltip', index: i, y: lines.length, x0: Math.max(0, colX - 1), x1: Math.min(width - 1, colX + c.w), text: ctxTooltip(r) });
        }
        colX += c.w + 1;
      }
      if (isOrch) {
        regions.push({ action: 'fold-tree', treeId: e.node.id, index: i, y: lines.length, x0: 0, x1: width - 1 });
        const bad = _model.blockedChildren(e.node).length;
        const summary = `  ${_model.orchestratorSummary(e.node)}`;
        // An orchestrator never shows a state timer, hb, model, ram or cost: its
        // record is an identity, not a measurement. A real one adds live/idle
        // and its task; a synthetic head stays a bare section header.
        if (e.node.synthetic) {
          const orchLine = `${mark}🐓 ${bold(C.title(e.node.name))}${C.text(summary)}`;
          lines.push(bgLine(ui.clip(orchLine, width), bg, width));
          return;
        }
        const orchName = (r && (r.owner || r.name)) || e.node.name || '';
        let orchLine = `${mark}🐓 ${bold(C.title(orchName))} 🐓${C.text(summary)}`;
        const metrics = [];
        if (r && r.model && r.model.v) metrics.push(_model.shortModel(r.model.v));
        if (r && r.ram && Number.isFinite(r.ram.v)) metrics.push(_model.fmtRam(r.ram.v));
        if (r && r.ctx && Number.isFinite(r.ctx.v)) metrics.push(`ctx ${_model.fmtCtx(r.ctx.v)}`);
        if (r && r.tokens && Number.isFinite(r.tokens.v)) metrics.push(_model.fmtTokens(r.tokens.v));
        if (r && r.cost && Number.isFinite(r.cost.v)) metrics.push(_model.fmtCost(r.cost.v));
        if (metrics.length) orchLine += C.dim(` · ${metrics.join(' · ')}`);
        if (r && r.task) orchLine += C.dim(` · ${ui.truncate(ui.clean(r.task), 40)}`);
        orchLine += C.dim(isLiveRow(r, model.now) ? ' · live' : ' · idle');
        lines.push(bgLine(ui.clip(orchLine, width), bg, width));
        return;
      }
      const below = view !== 'line';
      if (!below && colX < width) {
        regions.push({ action: 'edit', paneId: r.paneId, index: i, y: lines.length, x0: colX, x1: width - 1 });
      }
      regions.push({ action: 'row', index: i, y: lines.length, x0: 0, x1: width - 1 });
      if (below) {
        lines.push(bgLine(ui.clip(line, width), bg, width));
        regions.push({ action: 'edit', paneId: r.paneId, index: i, y: lines.length, x0: 0, x1: width - 1 });
        lines.push(bgLine(ui.clip(' '.repeat(indent) + taskCell({ ...r, task: r.taskLabel }, width - indent), width), bg, width));
        if (r.taskPath) {
          lines.push(bgLine(ui.clip(' '.repeat(indent) + C.dim(ui.truncate(r.taskPath, Math.max(10, width - indent))), width), bg, width));
        }
      } else {
        lines.push(bgLine(ui.clip(`${line} ${taskCell({ ...r, task: r.taskLabel }, taskW)}`, width), bg, width));
      }
    });
    if (entries.length === 0) lines.push(C.dim('  no workers running · S spawn'));
  }

  if (contextMenu) {
    lines.push(C.dim('─'.repeat(width)));
    const cm = contextMenuLines(contextMenu, model, width, contextMenu.row || entryRow(model, treeOpen, contextMenu.index));
    for (const h of cm.hits || []) regions.push({ ...h, y: lines.length + h.y });
    lines.push(...cm.lines);
  }

  let foot = [
    C.dim('↑↓ select · ↵ logs · D detail · S spawn · ? keys · q quit'),
    model.retiredCount ? C.dim(`${model.retiredCount} retired (h)`) : '',
  ].filter(Boolean).join('  ');
  if (ui.strWidth(foot) > width) {
    foot = [
      C.dim('↑↓ · ↵ logs · D detail · ? keys · q quit'),
      model.retiredCount ? C.dim(`${model.retiredCount} retired (h)`) : '',
    ].filter(Boolean).join('  ');
  }
  if (orchestrate) {
    const hint = orchestrate.tab === 'models'
      ? 'tab/1-5 tabs · ↑↓ row · ←→ target · p pin · d disable · ↵ detail · s sort · o order · esc close'
      : 'tab/1-5 switch · o cycle head · N spawn · p plan repo · ↑↓ row · ←→ tool · space effort · ↵ model · f fallbacks · s summary · esc close';
    foot = C.dim(hint);
  }
  else if (setup) foot = C.dim('↑↓ row · space effort/toggle · ←→ tool · enter model · f fallbacks · esc cancel');
  else if (headPicker) foot = C.dim('↑↓ pick · enter confirm · y start · esc close');
  else if (paneMode) foot = C.dim('↑↓ select · ↵ logs · y copy id · f focus · D detail · P workers · ? keys · q quit');
  if (edit) {
    const r = entryRow(model, treeOpen, selected);
    const current = edit.current || (r ? r.name : '?');
    const prompt = edit.kind === 'rename'
      ? `rename ${current}: `
      : `task for ${r ? r.name : '?'}: `;
    const keys = '  ↵ save · esc cancel';
    const room = Math.max(4, width - prompt.length - keys.length - 1);
    const text = ui.strWidth(edit.text) > room ? `…${edit.text.slice(-(room - 1))}` : edit.text;
    foot = bold(C.gold(prompt)) + C.text(text) + C.gold('█') + C.dim(keys);
  }
  if (contextMenu) foot = C.dim('menu: o viewer · t tail · r resume · y id · n rename · a approvals · Del stop · c close · esc close');
  if (stop) foot = bold(C.amber(ui.clean(stop.message || 'confirm?')));

  const all = _views.providers(model.limits);
  const shown = provider === 'off' ? 'off' : (all.includes(provider) ? provider : all[0]);
  const choices = [...all, 'off'];
  const provLimits = shown === 'off' ? [] : (model.limits || []).filter((l) => _views.providerOf(l.source) === shown);
  const sources = [...new Set(provLimits.map((l) => l.source))];
  const activeSub = (subview && sources.includes(subview)) ? subview : 'all';
  const visibleLimits = activeSub === 'all' ? provLimits : provLimits.filter((l) => l.source === activeSub);
  const subChoices = ['all', ...sources];
  const nextSub = subChoices[(subChoices.indexOf(activeSub) + 1) % subChoices.length];
  const nextSubLabel = nextSub === 'all' ? 'all' : (nextSub.startsWith(shown + ' ') ? nextSub.slice(shown.length + 1) : nextSub);
  const usageHits = hits ? [] : null;
  const usage = shown === 'off'
    ? []
    : visibleLimits.map((l, i) => {
        const nextProv = all.length > 1 && i === 0 ? `   p ▸ ${choices[(choices.indexOf(shown) + 1) % choices.length]}` : '';
        const nextSubHint = sources.length > 1 && i === 0 ? `   P ▸ ${nextSubLabel}` : '';
        const line = limitsLine(l, model.now, usageHits, i);
        let curX = ui.strWidth(line);
        if (usageHits && nextProv) {
          usageHits.push({ action: 'provider', x0: curX + 3, x1: curX + ui.strWidth(nextProv) - 1, index: i });
          curX += ui.strWidth(nextProv);
        }
        if (usageHits && nextSubHint) {
          usageHits.push({ action: 'subview', x0: curX + 3, x1: curX + ui.strWidth(nextSubHint) - 1, index: i });
        }
        const nextProvPaint = nextProv ? C.dim(nextProv) : '';
        const nextSubPaint = nextSubHint ? C.dim(nextSubHint) : '';
        return ui.clip(line + nextProvPaint + nextSubPaint, width);
      });
  const selEntry = treeEntries(model, treeOpen)[selected] || null;
  const boxRow = selEntry ? selEntry.row : entryRow(model, treeOpen, selected);
  const box = detail && !help && !today && !backups && !logView && !options && !orchestrate && !contextMenu && boxRow
    ? _views.detailBox(boxRow, width, model.tokscale, menu && menu.notice, model.now, {
      herdrOnline: model.herdrOnline,
      node: selEntry ? selEntry.node : null,
      isOrchestrator: isOrchRow(boxRow),
    })
    : null;
  const body = lines.map((l) => ui.clip(l, width));
  const footer = ui.clip(foot, width);

  if (height <= 0) {
    const out = [...body];
    if (hits) {
      for (const h of regions) if (h.x0 >= 0 && h.x0 < width && h.x1 < width) hits.push(h);
    }
    if (box) {
      if (hits) {
        for (const h of box.hits) {
          if (h.x0 >= 0 && h.x0 < width && h.x1 < width) hits.push({ ...h, y: body.length + h.y });
        }
      }
      out.push(...box.lines);
    }
    if (usageHits) {
      const usageBaseY = out.length;
      for (const h of usageHits) {
        if (h.x0 >= 0 && h.x0 < width && h.x1 < width) hits.push({ ...h, y: usageBaseY + h.index });
      }
    }
    out.push(...usage);
    out.push(footer);
    if (hits && menu) {
      hits.push({ action: 'help', y: out.length - 1, x0: 0, x1: width - 1 });
    }
    return out.join('\n');
  }

  if (height === 1) return footer;

  // The frame is title, body, box or separator, usage, footer. Lines give way
  // in this order: extra box lines, the box, usage, then body from the bottom.
  const title = body[0] || '';
  const rest = body.slice(1).map((line, i) => ({ line, index: i + 1 }));
  const room = Math.max(0, height - 2);
  let sep = box ? 0 : 1;
  if (room === 0) sep = 0;
  let boxPresent = Boolean(box);
  let boxKept = box ? box.lines.map(() => true) : [];
  const use = usage.slice();
  const total = () => rest.length + (boxPresent ? boxKept.filter(Boolean).length : sep) + use.length;

  if (boxPresent) {
    for (const at of box.dropOrder) {
      if (total() <= room) break;
      boxKept[at] = false;
    }
    if (total() > room) {
      boxPresent = false;
      boxKept = [];
      sep = room > 0 ? 1 : 0;
    }
  }
  while (use.length && total() > room) use.pop();

  let dropped = 0;
  if (total() > room) {
    // Reserve room for the summary and for the separator below the body.
    const keep = Math.max(0, room - (boxPresent ? 0 : sep) - 1);
    while (rest.length > keep) {
      rest.pop();
      dropped++;
    }
  }
  if (dropped > 0) {
    const summary = () => ui.clip(C.dim(`  … ${dropped} more lines`), width);
    if (total() + 1 <= room) rest.push({ line: summary(), index: null });
    else if (rest.length) {
      rest.pop();
      dropped++;
      rest.push({ line: summary(), index: null });
    }
  }

  const middle = rest.length + (boxPresent ? boxKept.filter(Boolean).length : sep) + use.length;
  const pad = Math.max(0, room - middle);
  const out = [title];
  const origin = [{ kind: 'body', index: 0 }];
  for (const r of rest) {
    out.push(r.line);
    origin.push(r.index === null ? null : { kind: 'body', index: r.index });
  }
  for (let i = 0; i < pad; i++) {
    out.push('');
    origin.push(null);
  }
  if (boxPresent) {
    box.lines.forEach((line, i) => {
      if (!boxKept[i]) return;
      out.push(line);
      origin.push({ kind: 'box', index: i });
    });
  } else if (sep) {
    out.push(C.dim('─'.repeat(width)));
    origin.push(null);
  }
  for (let i = 0; i < use.length; i++) {
    out.push(use[i]);
    origin.push({ kind: 'usage', index: i });
  }
  out.push(footer);
  origin.push(null);

  if (hits) {
    const at = (kind, index) => origin.findIndex((o) => o && o.kind === kind && o.index === index);
    for (const h of regions) {
      if (!(h.x0 >= 0 && h.x0 < width && h.x1 < width)) continue;
      const y = at('body', h.y);
      if (y >= 0) hits.push({ ...h, y });
    }
    if (boxPresent) {
      for (const h of box.hits) {
        if (!(h.x0 >= 0 && h.x0 < width && h.x1 < width)) continue;
        const y = at('box', h.y);
        if (y >= 0) hits.push({ ...h, y });
      }
    }
    if (usageHits) {
      for (const h of usageHits) {
        if (!(h.x0 >= 0 && h.x0 < width && h.x1 < width)) continue;
        const y = at('usage', h.index);
        if (y >= 0) hits.push({ ...h, y });
      }
    }
    if (hits) {
      hits.push({ action: 'help', y: out.length - 1, x0: 0, x1: width - 1 });
    }
  }
  return out.join('\n');
}



function contextMenuLines(menu, model, width, target = null) {
  const cm = _views.contextMenuLines(menu, model, width, target);
  const row = target || (model && model.rows ? model.rows[menu && menu.index] : null);
  const canRename = Boolean(row && (row.role === 'orchestrator' || row.synthetic || row.name));
  const isOrch = Boolean(row) && _model.isOrchestratorRow(row, new Set());
  const insertAt = Math.max(0, cm.lines.length - 1);
  const extraLines = [];
  const extraHits = [];

  const label = `[n] Rename${canRename ? '' : ' · no worker'}`;
  extraLines.push(canRename ? `  ${C.text(label)}` : C.dim(`  ${label}`));
  extraHits.push({ action: 'ctx:rename', index: menu && menu.index, y: insertAt, x0: 0, x1: Math.max(0, width - 1), disabled: !canRename, text: canRename ? 'Rename' : 'no worker' });

  if (isOrch) {
    const canArchive = !row.synthetic;
    const archiveLabel = `[x] Close / Archive${canArchive ? '' : ' · synthetic group'}`;
    extraLines.push(canArchive ? `  ${C.text(archiveLabel)}` : C.dim(`  ${archiveLabel}`));
    extraHits.push({ action: 'ctx:archive-orchestrator', index: menu && menu.index, y: insertAt + 1, x0: 0, x1: Math.max(0, width - 1), disabled: !canArchive, text: canArchive ? 'Close / Archive' : 'synthetic group' });
  }

  const lines = [...cm.lines.slice(0, insertAt), ...extraLines, ...cm.lines.slice(insertAt)];
  const hits = [...(cm.hits || []), ...extraHits];
  return { lines, hits };
}

Object.assign(module.exports, { BG, COLUMNS, CTX_PAINT, EFFORT, MIN_TASK, PANE_COLUMNS, SURGE_TOOLTIP, TAG_MODES, VERSION_LABEL, VIEWS, agentCell, badgeTexts, banner, bgLine, clock, contextMenuLines, costCell, crewTitle, ctxCell, ctxState, ctxTooltip, editChunk, editedLabel, effortCell, estimatedCost, fitColumns, isLiveRow, isOrchRow, limitsLine, menuBar, paneTableLines, ramCell, render, rowCells, tabBadge, taskCell, taskWidth, treeEntries, workerCell, workerView, wsHeader });

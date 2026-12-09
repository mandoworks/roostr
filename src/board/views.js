'use strict';
// src/board/views.js
// Part of the modular board (zero external dependencies). See src/board.js for
// the backward-compatible barrel that re-exports every symbol.


const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const codex = require('../codex');
const advisor = require('../advisor');
const config = require('../config');
const state = require('../state');
const stateDirResolver = require('../state-dir');
const sessions = require('../sessions');
const backup = require('../backup');
const ledger = require('../ledger');
const activeSessions = require('../active-sessions');
const ui = require('../ui');
const names = require('../names');
const tasks = require('../tasks');
const analytics = require('../analytics');
const daemon = require('../daemon');
const summary = require('../summary');
const { C, bold } = ui;

const _state = require('./state');
const _model = require('./model');
const _render = require('./render');
const _index = require('./index');

// One colour per agent, the same in the share bar, the chart and the rows.
const AGENT_COLOUR = { opencode: 0, kilo: 2, codex: 3, antigravity: 4, 'antigravity-cli': 4, gemini: 4, claude: 5 };

function agentPaint(name, order) {
  if (name in AGENT_COLOUR) return ui.WS[AGENT_COLOUR[name]];
  const spare = [1, 6, 7];
  return ui.WS[spare[Math.max(0, order.indexOf(name)) % spare.length]];
}


function tokensOf(c) {
  return c.input + c.output + c.cacheRead + c.cacheWrite;
}


// Split `total` cells between `parts` by size, rounding so they add up.
function apportion(parts, total) {
  const sum = parts.reduce((n, p) => n + p, 0);
  if (!(sum > 0)) return parts.map(() => 0);
  const exact = parts.map((p) => (p / sum) * total);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((n, p) => n + p, 0);
  const byRest = exact.map((e, i) => [e - Math.floor(e), i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of byRest) if (left-- > 0) out[i]++;
  return out;
}


// A stable colour per model name, so the bar, the legend and the table agree
// even when the metric reorders them.
function modelPaint(name) {
  return ui.WS[_state.hash(name) % ui.WS.length];
}


// Models merged under their short name, largest first for the active metric.
function collectModels(ts, metric) {
  const byName = new Map();
  for (const [name, c] of Object.entries((ts && ts.models) || {})) {
    const short = ui.clean(_model.shortModel(name));
    const m = byName.get(short) || {
      name: short, tokens: 0, cost: 0, sessions: null, clients: new Set(),
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    };
    m.tokens += tokensOf(c);
    m.cost += Number.isFinite(c.cost) ? c.cost : 0;
    m.input += Number.isFinite(c.input) ? c.input : 0;
    m.output += Number.isFinite(c.output) ? c.output : 0;
    m.cacheRead += Number.isFinite(c.cacheRead) ? c.cacheRead : 0;
    m.cacheWrite += Number.isFinite(c.cacheWrite) ? c.cacheWrite : 0;
    if (Number.isFinite(c.sessions)) m.sessions = (m.sessions || 0) + c.sessions;
    if (Array.isArray(c.clients)) for (const client of c.clients) m.clients.add(ui.clean(client));
    byName.set(short, m);
  }
  return [...byName.values()]
    .map((m) => ({ ...m, clients: [...m.clients].sort() }))
    .sort((a, b) => (metric === 'cost' ? b.cost - a.cost : b.tokens - a.tokens) || a.name.localeCompare(b.name));
}


// The model share bar and its legend, in the active metric. Models that do not
// fit in the legend are dropped, with an ellipsis, never wrapped.
function modelShareLines(items, width, metric) {
  const val = (m) => (metric === 'cost' ? m.cost : m.tokens);
  const sum = items.reduce((n, m) => n + val(m), 0);
  const barW = Math.max(10, width - 4);
  const cells = apportion(items.map(val), barW);
  const bar = '  ' + (cells.some((x) => x > 0)
    ? items.map((m, i) => modelPaint(m.name)('█'.repeat(cells[i]))).join('')
    : C.dim('░'.repeat(barW)));
  const parts = items.map((m) => {
    const pct = sum > 0 ? Math.round((val(m) / sum) * 100) : 0;
    return {
      plain: `${m.name} ${pct}%`,
      painted: `${modelPaint(m.name)('■')} ${C.text(m.name)} ${C.dim(`${pct}%`)}`,
    };
  });
  let legend = '  ';
  let shown = 0;
  for (const p of parts) {
    const sep = shown ? '   ' : '';
    if (ui.strWidth(legend) + ui.strWidth(sep) + ui.strWidth(p.plain) > width) break;
    legend += sep + p.painted;
    shown++;
  }
  if (shown < parts.length) {
    const more = ' …';
    if (ui.strWidth(legend) + ui.strWidth(more) <= width) legend += C.dim(more);
  }
  return [bar, legend];
}


const MODEL_COLUMNS = [
  { key: 'model', head: 'model' },
  { key: 'agents', head: 'agents' },
  { key: 'tokens', head: 'tokens', right: true },
  { key: 'cost', head: 'cost', right: true },
  { key: 'sessions', head: 'sessions', right: true },
  { key: 'in', head: 'in', right: true, split: true },
  { key: 'out', head: 'out', right: true, split: true },
  { key: 'cache', head: 'cache', right: true, split: true },
];

const MODEL_LIMIT = 8;

const MODEL_NAME_MAX = 22;

const MODEL_GAP = '  ';


function modelCells(items) {
  return items.map((m) => ({
    model: m.name,
    agents: m.clients.length ? m.clients.join(', ') : '?',
    tokens: _model.fmtTokens(m.tokens),
    cost: _model.fmtCost(m.cost),
    sessions: m.sessions == null ? '?' : String(m.sessions),
    in: _model.fmtTokens(m.input),
    out: _model.fmtTokens(m.output),
    cache: _model.fmtTokens(m.cacheRead + m.cacheWrite),
  }));
}


// Widths for one table shape. The model column is capped so a single long id
// cannot crowd out the numbers. Only the essential table (no agents, no split)
// shrinks the model column to fit; anything else gives a column up instead.
function modelLayout(rows, width, shape) {
  const cols = MODEL_COLUMNS.filter((c) => (c.split ? shape.split : true) && (c.key === 'agents' ? shape.agents : true));
  const widths = cols.map((c) => {
    const natural = Math.max(ui.strWidth(c.head), ...rows.map((r) => ui.strWidth(r[c.key])));
    return c.key === 'model' ? Math.min(natural, MODEL_NAME_MAX) : natural;
  });
  let total = 2 + widths.reduce((n, w) => n + w, 0) + MODEL_GAP.length * (cols.length - 1);
  if (total > width) {
    if (shape.split || shape.agents) return null;
    const rest = total - widths[0];
    widths[0] = width - rest;
    if (widths[0] < 4) return null;
    total = width;
  }
  return { cols, widths };
}


// A model table in the active order. Gives up the split columns first, then
// the agents column, then rows, so the terminal never overflows.
function modelTableLines(items, width) {
  const all = modelCells(items);
  const shapes = [
    { split: true, agents: true },
    { split: false, agents: true },
    { split: false, agents: false },
  ];
  let chosen = null;
  for (const shape of shapes) {
    for (let n = Math.min(all.length, MODEL_LIMIT); n >= 1; n--) {
      const rows = all.slice(0, n);
      const layout = modelLayout(rows, width, shape);
      if (layout) {
        chosen = { rows, layout, shown: n };
        break;
      }
    }
    if (chosen) break;
  }
  if (!chosen) return [];
  const { rows, layout, shown } = chosen;
  const line = (vals, paint) => '  ' + layout.cols.map((c, i) => (
    c.right ? ui.cell(vals[c.key], layout.widths[i], paint, true) : ui.cell(vals[c.key], layout.widths[i], paint)
  )).join(MODEL_GAP);
  const head = Object.fromEntries(layout.cols.map((c) => [c.key, c.head]));
  const lines = [line(head, C.dim), ...rows.map((r) => line(r, C.text))];
  const more = items.length - shown;
  if (more > 0) lines.push(C.dim(`  +${more} more`));
  return lines;
}


const EIGHTHS = ' ▁▂▃▄▅▆▇█';


// Tokens (or cost) per hour, one column per hour so far today, each stacked
// in agent colours. `hours` is tokscale.hourly()'s { 'HH': { client: { tokens, cost } } }.
function hourChart(hours, names, paintOf, metric, now, width, rows = 5) {
  const upTo = new Date(now).getHours();
  const n = upTo + 1;
  const colW = Math.max(1, Math.min(3, Math.floor((width - 2) / n)));
  const barW = colW > 1 ? colW - 1 : 1;
  const cols = [];
  for (let h = 0; h <= upTo; h++) {
    const per = (hours && hours[String(h).padStart(2, '0')]) || {};
    cols.push(names.map((c) => (per[c] ? per[c][metric] || 0 : 0)));
  }
  const max = Math.max(0, ...cols.map((v) => v.reduce((a, b) => a + b, 0)));
  const lines = [];
  for (let row = rows - 1; row >= 0; row--) {
    let line = '  ';
    for (const v of cols) {
      // The column in eighths of a cell, stacked bottom up in agent order.
      const units = max > 0 ? v.map((x) => (x / max) * rows * 8) : v.map(() => 0);
      const top = units.reduce((a, b) => a + b, 0);
      const lo = row * 8;
      let ch = ' ';
      let who = -1;
      if (top >= lo + 8) {
        ch = '█';
        let acc = 0;
        for (let i = 0; i < units.length; i++) {
          acc += units[i];
          if (acc > lo + 4) {
            who = i;
            break;
          }
        }
      } else if (top > lo) {
        ch = EIGHTHS[Math.max(1, Math.round(top - lo))];
        who = units.reduce((last, u, i) => (u > 0 ? i : last), -1);
      }
      const cell = ch.repeat(barW);
      line += (who >= 0 ? paintOf(names[who])(cell) : cell) + ' '.repeat(colW - barW);
    }
    lines.push(line);
  }
  const step = Math.max(1, Math.ceil(3 / colW));
  let labels = '  ';
  for (let h = 0; h <= upTo; h++) {
    if (h % step === 0 && ui.strWidth(labels) <= 2 + h * colW) labels += String(h).padStart(2, '0').padEnd(colW * step).slice(0, colW * step);
  }
  lines.push(C.dim(labels));
  return lines;
}


// Spend pace over the last three clock hours, projected to local midnight.
// Returns null until tokscale's hourly report has something to show.
function paceLine(model, totalTokens, metric) {
  const ts = model.tokscale;
  const h = model.hourly;
  if (!ts || !h || !h.hours) return null;
  const now = model.now;
  const d = new Date(now);
  const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const short = (now - midnight) / 3600000 < 3;
  const startHour = short ? 0 : d.getHours() - 2;
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), startHour).getTime();
  const elapsed = (now - start) / 3600000;
  if (!(elapsed > 0)) return null;
  let used = 0;
  for (let hour = startHour; hour <= d.getHours(); hour++) {
    const per = h.hours[String(hour).padStart(2, '0')] || {};
    for (const c of Object.values(per)) used += (metric === 'cost' ? c.cost : c.tokens) || 0;
  }
  const rate = used / elapsed;
  if (!(rate > 0)) return C.dim(`  nothing ${short ? 'since 00:00' : 'in the last 3 hours'}`);
  const when = short ? 'since 00:00' : 'over the last 3 hours';
  const total = metric === 'cost' ? ts.total : totalTokens;
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  const projected = total + rate * ((end - now) / 3600000);
  const fmt = metric === 'cost' ? _model.fmtCost : _model.fmtTokens;
  let text = `  ${fmt(rate)}/h ${when} · on pace for ${fmt(projected)} by midnight`;
  if (metric === 'cost' && model.dailyBudget != null) {
    text += ` · budget ${_model.fmtCost(model.dailyBudget)}`;
    return (projected > model.dailyBudget ? C.amber : C.dim)(text);
  }
  return C.dim(text);
}


// The today view: spend per agent from tokscale, a share bar, the hours so
// far stacked by agent, the agents and the top sessions. `metric` is
// 'tokens' or 'cost'.
function todayLines(model, width, metric = 'tokens') {
  const ts = model.tokscale;
  const now = model.now;
  const lines = [];
  let clients;
  let source;
  if (ts) {
    clients = Object.entries(ts.clients || {}).map(([name, c]) => ({ name, ...c, tokens: tokensOf(c) }));
    source = `via tokscale · ${_model.fmtDuration(Math.max(0, now - ts.at))} ago`;
  } else {
    // Without tokscale: what the open workers say, per agent kind.
    const by = {};
    for (const r of model.rows) {
      const c = by[r.kind] || (by[r.kind] = { name: r.kind, tokens: 0, cost: 0, sessions: 0 });
      c.tokens += r.tokens.v || 0;
      c.cost += r.cost.v || 0;
      c.sessions++;
    }
    clients = Object.values(by);
    source = 'open workers only';
  }
  const val = (c) => (metric === 'cost' ? c.cost : c.tokens);
  clients.sort((a, b) => val(b) - val(a) || a.name.localeCompare(b.name));
  const names = clients.map((c) => c.name);
  const paintOf = (name) => agentPaint(name, names);
  const totalTokens = clients.reduce((n, c) => n + c.tokens, 0);
  const totalCost = ts ? ts.total : clients.reduce((n, c) => n + c.cost, 0);
  const sessions = clients.reduce((n, c) => n + c.sessions, 0);
  const models = ts ? collectModels(ts, metric) : [];
  const hits = [];

  const head = `${bold(C.title('today'))}  ${C.text(`${_model.fmtTokens(totalTokens)} tokens · ${_model.fmtCost(totalCost)} · ${sessions} session${sessions === 1 ? '' : 's'}`)}`;
  const metricLabel = metric === 'cost' ? 'by cost' : 'by tokens';
  const right = C.dim(`${metricLabel} · ${source}`);
  const gap = width - ui.strWidth(head) - ui.strWidth(right);
  if (gap >= 2) {
    const metricX0 = width - ui.strWidth(right);
    hits.push({ action: 'metric', y: lines.length, x0: metricX0, x1: metricX0 + ui.strWidth(metricLabel) - 1 });
    lines.push(head + ' '.repeat(gap) + right);
  } else {
    lines.push(head);
  }
  const pace = paceLine(model, totalTokens, metric);
  if (pace) lines.push(pace);
  lines.push('');

  // The share bar: one row split by each agent's part of the day.
  const barW = Math.max(10, width - 4);
  const cells = apportion(clients.map(val), barW);
  lines.push('  ' + (cells.some((x) => x > 0)
    ? clients.map((c, i) => paintOf(c.name)('█'.repeat(cells[i]))).join('')
    : C.dim('░'.repeat(barW))));
  const sum = clients.reduce((n, c) => n + val(c), 0);
  lines.push('  ' + clients.map((c) => `${paintOf(c.name)('■')} ${C.text(ui.clean(c.name))} ${C.dim(`${sum > 0 ? Math.round((val(c) / sum) * 100) : 0}%`)}`).join('   '));
  lines.push('');

  if (models.length) {
    lines.push(...modelShareLines(models, width, metric));
    lines.push('');
  }

  if (ts) {
    const h = model.hourly;
    if (h && h.hours) lines.push(...hourChart(h.hours, names, paintOf, metric, now, width));
    else lines.push(C.dim('  hours: tokscale is reading each agent\'s day in the background, about a minute'));
    lines.push('');
  }

  // One row per agent: tokens, cost, sessions, and the split when it fits.
  const nameW = Math.max(6, ...names.map((x) => ui.strWidth(ui.clean(x))));
  const countW = Math.max(1, ...clients.map((c) => String(c.sessions).length));
  for (const c of clients) {
    const count = `${String(c.sessions).padStart(countW)} session${c.sessions === 1 ? ' ' : 's'}`;
    let row = `  ${paintOf(c.name)('■')} ${C.text(ui.padEnd(ui.clean(c.name), nameW))} ${C.text(ui.padStart(_model.fmtTokens(c.tokens), 7))} ${C.text(ui.padStart(_model.fmtCost(c.cost), 8))}  ${C.dim(count)}`;
    if (ts && width >= 100) row += C.dim(`   in ${_model.fmtTokens(c.input)} · out ${_model.fmtTokens(c.output)} · cache ${_model.fmtTokens(c.cacheRead + c.cacheWrite)}`);
    lines.push(row);
  }

  // The model table, in the same order as the share bar. Columns give way
  // before the text can reach the edge of the terminal.
  if (models.length) {
    const table = modelTableLines(models, width);
    if (table.length) {
      lines.push('');
      lines.push(...table);
    }
  }

  // The busiest sessions, named after their worker when one reports the id.
  if (ts) {
    const workerBySession = new Map(model.rows.filter((r) => r.session).map((r) => [r.session, r.name]));
    const top = Object.entries(ts.sessions || {})
      .map(([id, x]) => ({ id, ...x, tokens: tokensOf(x) }))
      .sort((a, b) => val(b) - val(a))
      .slice(0, 5);
    if (top.length) {
      lines.push('');
      lines.push(C.dim('  top sessions'));
      const label = (x) => (workerBySession.has(x.id) ? ui.clean(workerBySession.get(x.id)) : `session ${ui.clean(x.id).slice(0, 8)}`);
      const labelW = Math.max(...top.map((x) => ui.strWidth(label(x))));
      for (const x of top) {
        const known = workerBySession.has(x.id);
        lines.push(`  ${(known ? C.text : C.dim)(ui.padEnd(label(x), labelW))}  ${paintOf(x.client)(ui.padEnd(ui.clean(x.client), nameW))} ${C.text(ui.padStart(_model.fmtTokens(x.tokens), 7))} ${C.text(ui.padStart(_model.fmtCost(x.cost), 8))}`);
      }
    }
  } else {
    lines.push('');
    lines.push(C.dim('  the whole day, closed sessions and every agent need tokscale: github.com/junhoyeo/tokscale'));
  }
  lines.push('');
  const closeY = lines.length;
  hits.push({ action: 'today', y: closeY, x0: 2, x1: 8 });
  const metricLabelBottom = `$ ${metric === 'cost' ? 'tokens' : 'cost'}`;
  hits.push({ action: 'metric', y: closeY, x0: 12, x1: 12 + ui.strWidth(metricLabelBottom) - 1 });
  lines.push(C.dim(`  d close · ${metricLabelBottom}${ts ? ' · data from tokscale by Junho Yeo' : ''}`));
  return { lines, hits };
}


// The help screen: the keys in four groups and a legend for the symbols, in
// two columns when the terminal is wide enough. `sources` are the providers
// reporting usage.
function helpLines(menu, sources, width = 100) {
  const names = sources.map((s) => ui.clean(s));
  const usage = names.length > 1 ? `usage bars: ${[...names, 'off'].join(' ▸ ')}` : `usage bars (only ${names[0] || 'none'} reports)`;
  const groups = {
    move: ['MOVE', [
      ['↑↓ jk', 'select a worker'],
      ['click', 'select a row · double click opens detail · the worker cell copies the id'],
      ['right click', 'menu: viewer, log, resume, id, focus, stop, close'],
      ['f', 'focus: the selected pane (pane mode)'],
      ['y', 'copy the worker or pane id'],
      ['Del', 'stop: the selected worker, or an orchestrator group'],
      ['e', 'edit the task line'],
      ['click', 'a workspace header folds it'],
    ]],
    views: ['VIEWS', [
      ['d', 'today: spend per agent and hour'],
      ['$', 'tokens or cost (in today)'],
      ['v / w', `layout: ${_render.VIEWS.join(' ▸ ')} (${menu.view}) · w cards`],
      ['s', `scope: here ▸ all (${menu.scope})`],
      ['J', `jefas: auto ▸ t3 ▸ herdr ▸ all (${menu.source || 'auto'})`],
      ['p / [', usage],
      ['P', 'pane mode: the live Herdr pane table'],
    ]],
    more: ['MORE', [
      ['S', 'spawn: pick tool, model, effort, host and launch headless'],
      ['K', 'skills: review queue, verify, disable, diff, copy pointer'],
      ...(menu && menu.orchestration ? [
        ['O / T', 'orchestrate: plan, tasks, advisor, analytics, models, setup'],
        ['G', 'setup: tools and preferred models'],
        ['C', 'allow or continue the selected stuck worker'],
      ] : []),
      ['t', `colour tags (${menu.tags})`],
      ['h', 'show or hide archived rows'],
      ['a', 'allow a new crew file'],
      ['A', 'approvals: approve or deny routine requests'],
      ['l / ↵', 'logs: tail the selected worker log in a split'],
      ['i', 'attach: open the worker CLI in this terminal'],
      ['D', 'detail: rich context for the selected worker'],
      ['c', 'in detail: copy the resume command (no execution)'],
      ['M', 'sort rows by RAM, heaviest first'],
      ['u', 'install the offered update'],
      ['r', 'refresh now'],
      ['R / B', 'backups: viewer layouts (Herdr, optional), restore a session'],
      ['X', 'respawn this workspace, resuming every session (Herdr, optional)'],
      ['L', 'log: reopen a recent session after its tab closed (Herdr, optional)'],
      ['o', 'options: tokscale, compaction, settings'],
      ['?', 'this help'],
      ['esc', 'close details, today, log, backups, approvals, skills or options'],
      ['q', 'quit'],
    ]],
  };
  const st = (s) => (_state.STATUS_PAINT[s] || C.dim)(_state.STATUS_GLYPH[s]);
  // Symbol, its plain width, what it means.
  const sym = (painted, plain, what) => `${painted}${' '.repeat(Math.max(1, 9 - ui.strWidth(plain)))}${C.text(what)}`;
  const legend = ['LEGEND', [
    `${st('working')} working  ${st('idle')} idle  ${st('blocked')} blocked  ${st('done')} done`,
    sym(C.dim('?'), '?', 'no data (never guessed)'),
    sym(C.dim('≥'), '≥', 'at least (began before the board)'),
    sym(C.screen('tinted'), 'tinted', "read from the worker's Herdr pane"),
    sym(C.amber('⚡ 2.1×'), '⚡ 2.1×', 'burn vs the pace that lasts'),
    sym(C.amber('⚠ out'), '⚠ out', 'runs out before the reset'),
    sym(`${C.amber('$')} ${C.red('$')}`, '$ $', 'cost near, over budget'),
  ]];

  const colW = width >= 84 ? Math.floor((width - 4) / 2) : width - 2;
  const keyW = 9;
  const section = ([title, items], legendItems = false) => [
    bold(C.accent(title)),
    ...items.map((it) => (legendItems
      ? ui.clip(`  ${it}`, colW)
      : `  ${C.cyan(ui.padEnd(it[0], keyW))}${C.text(ui.truncate(it[1], Math.max(4, colW - keyW - 2)))}`)),
  ];
  const head = bold(C.title('keys')) + C.dim('   any key or click closes this');
  if (colW === width - 2) {
    return [head, '', ...section(groups.move), '', ...section(groups.views), '', ...section(groups.more), '', ...section(legend, true)];
  }
  const left = [...section(groups.move), '', ...section(groups.more)];
  const right = [...section(groups.views), '', ...section(legend, true)];
  const rows = [];
  for (let k = 0; k < Math.max(left.length, right.length); k++) {
    rows.push(`${ui.padEnd(left[k] || '', colW)}  ${right[k] || ''}`);
  }
  return [head, '', ...rows];
}


// The age of an ISO timestamp as a compact duration, or "?".
function agoOf(at, now) {
  if (!at) return null;
  const t = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(t)) return null;
  return _model.fmtDuration(Math.max(0, Number(now || Date.now()) - t));
}


// The last few non-empty lines of a log file, for the detail box tail. Only
// the final 8 KiB is read so a long log does not stall a frame.
function logTail(file, lines = 3) {
  if (!file) return [];
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - 8192);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(8192, size));
    try {
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8').split('\n').map((l) => ui.clean(l).trimEnd()).filter(Boolean).slice(-lines);
  } catch {
    return [];
  }
}


// The detail box for an orchestrator: a permanent identity, not a measurement.
// Only non-empty fields show, and there is no resume, RAM, usage or focus. Its
// actions are rename, spawn, fold and the stop-group confirmation.
function orchestratorDetailBox(r, width, now, opts = {}) {
  const hits = [];
  const node = opts.node || null;
  const name = r.name || r.displayName || r.paneId;
  const title = ` 🐓 ${name} 🐓 `;
  const buttons = [
    ['rename', '[n rename]'],
    ['spawn', '[S spawn]'],
    ['fold', '[space fold]'],
    ['stop-group', '[Del stop group]'],
    ['close', '[esc close]'],
  ];
  const btnW = buttons.reduce((n, [, t]) => n + ui.strWidth(t) + 1, 0);
  const rule = Math.max(2, width - 4 - ui.strWidth(title) - btnW);
  let head = C.dim('──') + bold(C.title(ui.clean(title))) + C.dim('─'.repeat(rule));
  let x = 2 + ui.strWidth(title) + rule;
  for (const [action, t] of buttons) {
    head += ' ' + C.cyan(t);
    if (x + ui.strWidth(t) < width) hits.push({ action, paneId: r.paneId, y: 0, x0: x + 1, x1: x + ui.strWidth(t) });
    x += ui.strWidth(t) + 1;
  }
  const room = Math.max(10, width - 12);
  const rows = [];
  const push = (key, value) => rows.push({ key, lines: [`  ${C.dim(ui.padEnd(key, 10))}${value}`] });
  if (r.cwd) push('cwd', C.text(ui.truncate(ui.clean(String(r.cwd).replace(os.homedir(), '~')), room)));
  const total = node && Array.isArray(node.children) ? node.children.length : 0;
  push('workers', C.text(`${total} worker${total === 1 ? '' : 's'}`));
  const bad = node ? _model.blockedChildren(node).length : 0;
  if (bad) push('blocked', C.red(`${bad} blocked/failed`));
  if (r.task) push('task', C.text(ui.truncate(ui.clean(r.task), room)));
  if (r.about) push('about', C.text(ui.truncate(ui.clean(r.about), room)));
  if (r.model && r.model.v) push('model', C.dim('model ') + C.text(ui.clean(_model.shortModel(r.model.v))));
  if (r.effort) push('effort', C.text(ui.clean(r.effort)));
  if (r.session) push('session', C.text(ui.clean(r.session)));
  push('state', C.text(_render.isLiveRow(r, now) ? 'live' : 'idle'));
  const lines = [head];
  for (const row of rows) lines.push(...row.lines);
  return { lines: lines.map((l) => ui.clip(l, width)), hits, dropOrder: [] };
}


// The detail box for row `r`: who the worker is, what it is after, what it
// does next, and its numbers. Returns its lines and the click regions of its
// buttons (y counted from the box's first line).
function detailBox(r, width, ts = null, notice = null, now = Date.now(), opts = {}) {
  const isOrch = opts.isOrchestrator === true || _model.isOrchestratorRow(r, new Set());
  if (isOrch) return orchestratorDetailBox(r, width, now, opts);
  const hits = [];
  const herdrOnline = opts.herdrOnline !== false;
  const title = ` ${r.name} `;
  const modelText = r.model.v ? _model.shortModel(r.model.v) : null;
  const whoBase = modelText ? `${modelText} (${r.kind})` : `(${r.kind})`;
  const who = r.isNamed || r.name !== r.paneId
    ? ` ${whoBase} · ${r.paneId} `
    : ` ${whoBase} `;
  const copied = Boolean(notice && notice.includes(r.paneId));
  const copyBtn = copied ? '[✓ copied]' : '[y copy id]';
  // The same resume handle the failsafe view uses. Copy only, never execute.
  const resume = r.session ? activeSessions.resumeCommand(r.kind, r.session) : null;
  const canFocus = r.mode !== 'headless' && !r._synthetic && herdrOnline;
  const buttons = [
    ['copy-id', copyBtn],
    ...(resume ? [['copy-command', '[c copy cmd]']] : []),
    ...(canFocus ? [['jump', '[f focus]']] : []),
    ['stop', '[Del stop]'],
    ['close', '[esc close]'],
  ];
  const btnW = buttons.reduce((n, [, t]) => n + ui.strWidth(t) + 1, 0);
  const rule = Math.max(2, width - 2 - ui.strWidth(title) - ui.strWidth(who) - btnW);
  let head = C.dim('──') + (r.isNamed ? bold(C.title(ui.clean(title))) : C.dim(ui.clean(title))) + C.dim(ui.clean(who)) + C.dim('─'.repeat(rule));
  if (!r.isNamed && r.name === r.paneId) {
    hits.push({ action: 'copy-id', paneId: r.paneId, y: 0, x0: 2, x1: 2 + ui.strWidth(title) - 1 });
  } else {
    const idX0 = 2 + ui.strWidth(title) + ui.strWidth(who.slice(0, who.indexOf(r.paneId)));
    const idX1 = idX0 + ui.strWidth(r.paneId) - 1;
    if (idX1 < width) hits.push({ action: 'copy-id', paneId: r.paneId, y: 0, x0: idX0, x1: idX1 });
  }
  let x = 2 + ui.strWidth(title) + ui.strWidth(who) + rule;
  for (const [action, t] of buttons) {
    head += ' ' + (action === 'copy-id' && copied ? bold(C.green(t)) : C.cyan(t));
    // A button is only clickable when its whole text fits on the line.
    if (x + ui.strWidth(t) < width) hits.push({ action, paneId: r.paneId, y: 0, x0: x + 1, x1: x + ui.strWidth(t) });
    x += ui.strWidth(t) + 1;
  }
  const room = Math.max(10, width - 12);
  const lines = [head];
  const rows = [];
  const push = (key, value) => rows.push({ key, lines: [`  ${C.dim(ui.padEnd(key, 10))}${value}`] });

  const sep = C.dim(' · ');
  const started = agoOf(r.startedAt, now);
  const heartbeat = agoOf(r.heartbeatAt, now);
  const c = _render.rowCells(r, false);
  const ownerLabel = r.owner || (r.mode !== 'headless' && r.name !== r.paneId ? r.name : null);
  if (ownerLabel || r.host) {
    const ownerParts = [
      ownerLabel ? C.text(ui.truncate(ui.clean(ownerLabel), room)) : null,
      r.host ? C.dim('host ') + C.text(ui.clean(r.host)) : null,
    ].filter(Boolean);
    push('owner', ownerParts.join(sep));
  }
  if (r.task) {
    push('task', C.text(ui.truncate(ui.clean(r.task), room)));
  }
  const toolParts = [
    r.kind ? C.text(ui.clean(r.kind)) : null,
    r.model.v ? C.dim('model ') + C.text(ui.clean(_model.shortModel(r.model.v))) : null,
    r.effort ? C.dim('effort ') + C.text(ui.clean(r.effort)) : null,
  ].filter(Boolean);
  if (toolParts.length) {
    push('tool', toolParts.join(sep));
  }
  const stateParts = [
    c.state.paint(c.state.text),
    started ? C.dim('started ') + `${C.text(ui.clean(started))} ago` : null,
    heartbeat ? C.dim('heartbeat ') + `${C.text(ui.clean(heartbeat))} ago` : null,
  ].filter(Boolean);
  push('state', stateParts.join(sep));
  if (r.ram.v != null || r.hibernated || r.session) {
    const ramParts = [
      (r.ram.v != null || r.hibernated) ? c.ram.paint(c.ram.text) : null,
      r.session ? C.dim('session ') + C.text(ui.clean(r.session)) : null,
    ].filter(Boolean);
    push('ram', ramParts.join(sep));
  }
  const logFile = r.logFile || (r.paneId
    ? path.join(stateDirResolver.resolvePath('logs', [], { dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'] }), `${r.paneId}.log`)
    : null);
  const tail = logTail(logFile);
  if (tail.length) {
    push('log tail', C.text(ui.truncate(tail[0], room)) + C.dim(` (${logFile})`));
    for (const l of tail.slice(1)) rows[rows.length - 1].lines.push(`  ${C.dim('          ')}${C.text(ui.truncate(l, room))}`);
  }
  if (resume) {
    push('resume', C.text(ui.truncate(resume, room)));
  } else if (r.mode !== 'headless') {
    push('resume', C.dim('fresh'));
  }
  if (r.threadLink) push('t3 thread', C.text(ui.truncate(ui.clean(r.threadLink), room)));
  if (r.role && r.role !== r.name) {
    push('role', C.text(ui.truncate(ui.clean(r.role), room)));
  }
  if (r.about) {
    push('about', C.text(ui.truncate(ui.clean(r.about), room)));
  }
  if (r.advisory) {
    push('advice', C.amber(ui.truncate(ui.clean(r.advisory), room)));
  }
  const stats = r.modelStats;
  const recorded = stats && stats.best && stats.best.count >= 3
    ? stats.best
    : stats && stats.configured && stats.configured.count >= 3 ? stats.configured : null;
  if (recorded) {
    const cost = recorded.avgCost === null || recorded.avgCost === undefined ? '' : `, $${recorded.avgCost} avg`;
    push('recorded', C.dim(ui.truncate(` ${recorded.model} ${recorded.count} runs, ${recorded.passRate ?? '?'}% first try${cost}`, room)));
  }
  if (r.ctx.v != null || r.tokens.v != null || r.cost.v != null) {
    const budget = r.budget ? C.dim(` of ${_model.fmtCost(r.budget)}`) : '';
    const usageParts = [
      r.ctx.v != null ? `ctx ${c.ctx.paint(c.ctx.text)}` : null,
      r.tokens.v != null ? `${c.tokens.paint(c.tokens.text)} tokens` : null,
      r.cost.v != null ? c.cost.paint(c.cost.text) + budget : null,
    ].filter(Boolean);
    push('usage', usageParts.join(C.dim(' · ')));
  }
  // tokscale knows the session's split for today when the worker reports its
  // session id (Claude Code's statusline does).
  const s = ts && r.session ? ts.sessions[r.session] : null;
  const splitAt = s
    ? push('today', C.text(`in ${_model.fmtTokens(s.input)} · out ${_model.fmtTokens(s.output)} · cache ${_model.fmtTokens(s.cacheRead + s.cacheWrite)} · ${_model.fmtCost(s.cost)}`) + C.dim('  via tokscale'))
    : null;
  if (r.ctx && typeof r.ctx.v === 'number' && r.ctx.v >= 50) {
    const note = r.ctx.v >= 85 ? 'critical context' : (r.ctx.v >= 75 ? 'high context' : 'attention dilution risk');
    push('advice', bold(C.amber(`${note} (${Math.round(r.ctx.v)}%) · /compact recommended`)));
  }
  if (r.price) {
    push('price', C.text(`~${_model.fmtCost(r.cost.v)} at API rates · ${_model.fmtCost(r.price.input)} in / ${_model.fmtCost(r.price.output)} out per 1M tokens`));
  }
  const dirAt = typeof r.cwd === 'string' && r.cwd ? push('dir', C.text(ui.truncate(ui.clean(r.cwd.replace(os.homedir(), '~')), room))) : null;

  const dropOrder = [];
  const flat = [];
  for (const row of rows) {
    if (row.key === 'dir') dropOrder.push(flat.length);
    if (row.key === 'today') dropOrder.push(flat.length);
    for (const line of row.lines) flat.push(line);
  }
  lines.push(...flat);
  const dropFrom = {};
  let at = 1;
  for (const row of rows) {
    dropFrom[row.key] = at;
    at += row.lines.length;
  }
  const dropIndex = [];
  if (dirAt !== null) dropIndex.push(...Array.from({ length: rows[rows.length - 1].lines.length }, (_, i) => dropFrom.dir + i));
  if (splitAt !== null) {
    const todayRow = rows.find((row) => row.key === 'today');
    dropIndex.push(...Array.from({ length: todayRow.lines.length }, (_, i) => dropFrom.today + i));
  }
  return { lines: lines.map((l) => ui.clip(l, width)), hits, dropOrder: dropIndex };
}


// The provider behind a usage source: "agy gemini" belongs to agy.
function providerOf(source) {
  return String(source).split(' ')[0];
}


function providers(limits) {
  return [...new Set((limits || []).map((l) => providerOf(l.source)))];
}


// All limit sources belonging to a provider (e.g. ['agy other', 'agy gemini']).
function sourcesOf(limits, provider) {
  return [...new Set((limits || []).filter((l) => providerOf(l.source) === provider).map((l) => l.source))];
}


// How fast a window burns against the pace that lasts exactly until its
// reset: green under 1×, amber from 1×, red from 2×.
function paceCell(p) {
  if (!(p >= 0.05)) return '';
  const paint = p >= 2 ? C.red : p >= 1 ? C.amber : C.green;
  return ` ${bold(paint(`⚡ ${p >= 10 ? Math.round(p) : p.toFixed(1)}×`))}`;
}


function fmtReset(t, now) {
  const d = new Date(t);
  if (t - now < 24 * 3600 * 1000) return _render.clock(t);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
}


// Reload the backups list without losing the user's place, keeping an open
// confirm and an in flight restore untouched.
function refreshBackups(st) {
  if (!st) return null;
  if (st.busy) return st;
  const list = backup.listBackups();
  const selId = st.list[st.sel] ? st.list[st.sel].workspaceId : null;
  const verAt = st.list[st.sel] && st.list[st.sel].versions[st.ver]
    ? st.list[st.sel].versions[st.ver].savedAt
    : null;
  let sel = selId ? list.findIndex((b) => b.workspaceId === selId) : -1;
  if (sel < 0) sel = Math.max(0, Math.min(st.sel || 0, list.length - 1));
  const versions = list[sel] ? list[sel].versions : [];
  let ver = verAt ? versions.findIndex((v) => v.savedAt === verAt) : -1;
  if (ver < 0) ver = Math.max(0, Math.min(st.ver || 0, versions.length - 1));
  return { list, sel, ver, confirm: st.confirm, status: st.status, busy: st.busy, layout: st.layout || 'even' };
}


// The backups view: every saved workspace, its versions, and the selected
// version drawn out (tabs, splits, Herdr panes, agents) so it can be checked by eye
// before anything is closed. r then y rebuilds it as "<label> *restored".
function backupLines(st, width, now = Date.now()) {
  const lines = [`${bold(C.title('backups'))}  ${C.dim('viewer layouts (Herdr, optional) · ↑↓ workspace · ←→ version · p layout · r restore · esc close')}`];
  lines.push(C.dim(`layout: ${st.layout || 'even'} · Herdr panes share the space evenly unless you keep the saved shape · Sessions resumes after a closed tab`));
  if (!st.list.length) {
    lines.push(C.dim('No backups yet. The board saves one for every workspace with an agent, on each refresh.'));
    return lines;
  }
  st.list.forEach((b, i) => {
    const on = i === st.sel;
    const c = backup.counts(b.versions[0].backup);
    const vers = b.versions.map((v, j) => {
      const t = `${j + 1}:${ui.clean(backupAgo(v.savedAt, now))}`;
      return on && j === st.ver ? bold(C.cyan(`[${t}]`)) : C.dim(` ${t} `);
    }).join('');
    const name = `${on ? '▸' : ' '} ${ui.clean(b.label)} (${b.workspaceId})`;
    lines.push(`${on ? bold(C.text(name)) : C.text(name)}  ${C.dim(`${c.tabs}t ${c.panes}p ${c.agents}a`)}  ${vers}`);
  });
  const b = st.list[st.sel];
  const v = b && b.versions[st.ver];
  if (!v) return lines;
  lines.push(C.dim('─'.repeat(width)));
  if (st.confirm) {
    const c = backup.counts(v.backup);
    lines.push(bold(C.amber(ui.clean(`restore ${v.backup.label} · ${c.tabs} tabs, ${c.panes} Herdr panes, ${c.agents} agents · layout ${st.layout || 'even'} · y to confirm, any other key cancels`))));
  }
  if (st.status) lines.push(C.cyan(ui.clean(st.status)));
  // previewLines cleans every saved value itself; ui.clean here would squeeze the drawing.
  for (const l of backup.previewLines(v.backup, width, now, st.layout || 'even')) lines.push(C.text(l));
  const agentPanes = [];
  for (const t of (v.backup.tabs || [])) {
    for (const p of (t.panes || [])) {
      if (p.agent) agentPanes.push(p.agent);
    }
  }
  if (agentPanes.length) {
    lines.push('');
    lines.push(bold(C.dim('recovery readiness')));
    for (const a of agentPanes) {
      const badge = a.session
        ? C.green('[resumable]')
        : (a.handoff ? C.amber('[handoff]') : C.dim('[fresh]'));
      const who = ui.clean(a.name || a.kind || 'agent');
      const me = [a.model && ui.clean(a.model), a.effort && `effort ${ui.clean(a.effort)}`].filter(Boolean).join(' · ');
      const detail = me ? ` ${C.dim(me)}` : '';
      lines.push(`  ${badge} ${C.text(who)}${detail}`);
    }
  }
  return lines;
}


const LOG_KINDS = ['all', 'opencode', 'claude', 'agy', 'kilo'];


function logAgo(updated, now) {
  const t = typeof updated === 'number' ? updated : Date.parse(updated);
  if (!Number.isFinite(t)) return '?';
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}


// The log view: recent conversations from the agent's own session store, so a
// closed tab can be reopened without a workspace backup. enter resumes one in
// the current workspace; a switches between that workspace and every directory.
function logViewLines(st, width, now = Date.now()) {
  const kind = st.kind || 'all';
  const lines = [`${bold(C.title('log'))}  ${C.dim(`↑↓ session · ↵ resume · k kind:${kind} · a here/all · r refresh · esc close`)}`];
  const n = st.items.length;
  const dirs = st.dirs.length;
  const scope = st.all ? 'every directory' : `${dirs} director${dirs === 1 ? 'y' : 'ies'} of this workspace`;
  const kindLabel = LOG_KINDS.map((k) => (k === kind ? bold(C.cyan(k)) : C.dim(k))).join(C.dim(' ▸ '));
  lines.push(`${C.dim(`scope: ${scope} · ${n} session${n === 1 ? '' : 's'} · kind: `)}${kindLabel}`);
  if (st.status) lines.push(C.cyan(ui.clean(st.status)));
  if (!n) {
    lines.push(C.dim(st.busy ? 'reading the session stores…' : 'No sessions yet. A closed tab leaves its conversation in the agent store.'));
    return lines;
  }
  st.items.forEach((s, i) => {
    const on = i === st.sel;
    const tool = ui.clean(s.kind || '?');
    const idPrefix = ui.clean(String(s.id || '').slice(0, 8));
    const age = logAgo(s.updated, now);
    const dirBase = s.directory ? ui.clean(path.basename(s.directory)) : '?';
    const title = ui.clean(s.title || s.id || '');
    const row = ui.truncate(`[${tool}] ${idPrefix} ${age} ${dirBase}  ${title}`, width - 3);
    lines.push(`${on ? bold(C.cyan('▸')) : C.dim(' ')} ${on ? bold(C.text(row)) : C.text(row)}`);
  });
  return lines;
}


function backupAgo(iso, now) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '?';
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}

// ---------------------------------------------------------------- options


function findTokscale() {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, `tokscale${ext}`);
      try {
        if (fs.existsSync(full)) return full;
      } catch {
        // Unreadable directory in PATH is skipped.
      }
    }
  }
  return null;
}


// The options view: tokscale status, compaction thresholds, active board
// settings, and storage locations. Toggle with 'o' or click [o options].
function optionsLines(model, menu, width = 100, metric = 'tokens') {
  const lines = [`${bold(C.title('options'))}  ${C.dim('o close · esc close · t tags · v view · s scope · $ metric · ? help')}`];
  lines.push('');

  const colW = Math.max(14, Math.min(18, Math.floor(width / 4)));
  const field = (k, v) => `  ${C.dim(ui.padEnd(k, colW))}${v}`;
  const section = (title) => bold(C.accent(title));

  // 1. Tokscale
  lines.push(section('TOKSCALE CONNECTION'));
  const tsBin = findTokscale();
  const ts = model.tokscale;
  if (ts) {
    lines.push(field('binary', C.green(`installed (${tsBin || 'on PATH'})`)));
    const ago = _model.fmtDuration(Math.max(0, model.now - ts.at));
    const clients = Object.keys(ts.clients || {}).join(', ') || 'none';
    lines.push(field('status', C.text(`active · polled ${ago} ago · spend today: ${_model.fmtCost(ts.total)}`)));
    lines.push(field('clients', C.dim(clients)));
  } else if (tsBin) {
    lines.push(field('binary', C.green(`installed (${tsBin})`)));
    lines.push(field('status', C.amber('background poll running (first run can take ~15s)')));
  } else {
    lines.push(field('binary', C.dim('not found on PATH')));
    lines.push(field('status', C.dim('optional · enables cross-agent spend tracking (github.com/junhoyeo/tokscale)')));
  }
  lines.push('');

  // 2. Compaction
  lines.push(section('CONTEXT COMPACTION'));
  lines.push(field('thresholds', C.text('≥30% notice (warm) · ≥50% warn (dilution) · ≥75% high · ≥85% critical')));
  lines.push(field('action', C.cyan('/compact recommended in high-context workers')));
  const over50 = model.rows.filter((r) => r.ctx && typeof r.ctx.v === 'number' && r.ctx.v >= 50);
  if (over50.length) {
    const list = over50.map((r) => `${r.name || r.paneId} (${Math.round(r.ctx.v)}%)`).join(', ');
    lines.push(field('high context', bold(C.amber(`${over50.length} worker(s): ${list}`))));
  } else {
    lines.push(field('status', C.green(`all ${model.rows.length} worker(s) within safe context (<50%)`)));
  }
  lines.push('');

  // 3. Board settings
  lines.push(section('BOARD SETTINGS'));
  const tagMode = menu ? menu.tags : 'off';
  const viewMode = menu ? menu.view : 'auto';
  const scopeMode = menu ? menu.scope : 'here';
  lines.push(field('tags (t)', C.text(`${tagMode}  ${C.dim('(cycle: label ▸ tokens ▸ metadata ▸ off)')}`)));
  lines.push(field('layout (v)', C.text(`${viewMode}  ${C.dim('(cycle: auto ▸ line ▸ wrap ▸ cards)')}`)));
  lines.push(field('scope (s)', C.text(`${scopeMode}  ${C.dim('(cycle: here ▸ all)')}`)));
  const sourceMode = menu ? (menu.source || 'auto') : 'auto';
  const resolvedSource = menu && menu.resolvedSource ? ` -> ${menu.resolvedSource}` : '';
  lines.push(field('jefas (J)', C.text(`${sourceMode}${resolvedSource}  ${C.dim('(cycle: auto ▸ t3 ▸ herdr ▸ all)')}`)));
  lines.push(field('metric ($)', C.text(`${metric}  ${C.dim('(cycle: tokens ▸ cost)')}`)));
  const paneView = menu && menu.paneMode ? 'panes' : 'workers';
  lines.push(field('pane mode (P)', C.text(`${paneView}  ${C.dim('(P flips worker tree ▸ flat pane table)')}`)));
  const budgetStr = model.dailyBudget ? _model.fmtCost(model.dailyBudget) : 'none';
  const spendStr = ts ? _model.fmtCost(ts.total) : (model.rows.some((r) => r.cost.v !== null) ? _model.fmtCost(model.rows.reduce((acc, r) => acc + (r.cost.v || 0), 0)) : 'none');
  lines.push(field('daily budget', C.text(`${budgetStr}  ${C.dim(`(spent: ${spendStr})`)}`)));
  lines.push('');

  // 4. Paths & Storage
  lines.push(section('PATHS & STORAGE'));
  lines.push(field('config', C.dim(config.configPath())));
  lines.push(field('ledger', C.dim(ledger.ledgerPath())));
  lines.push(field('backups', C.dim(backup.backupsDir())));
  lines.push('');

  // 5. Community arena read path (explicit; never automatic)
  lines.push(section('COMMUNITY LEADERBOARDS'));
  lines.push(field('page', C.cyan('https://roostr.mando.works/leaderboards')));
  lines.push(field('summary', C.dim('https://roostr.mando.works/arena/global-summary.json')));
  lines.push(field('import', C.text('roostr arena import --from <file>')));
  lines.push(field('note', C.dim('download/save the file yourself; no auto fetch or import')));

  return lines;
}

// ------------------------------------------------------------------ setup


const TASK_KIND_ROWS = config.TASK_KINDS.map((kind) => `kind:${kind}`);

const SETUP_ROWS = [
  'tools', 'default', 'head', 'language', 'fast', 'balanced', 'reasoning',
  'head-honcho', 'worker', 'reviewer',
  ...TASK_KIND_ROWS,
  'grill', 'disabled', 'save',
];

const ROLE_EFFORTS = ['low', 'medium', 'high'];

const KIND_EFFORTS = ['', ...config.EFFORTS];


function taskKindOf(row) {
  return typeof row === 'string' && row.startsWith('kind:') ? row.slice(5) : null;
}


function isKnownTaskKind(kind) {
  return Boolean(kind) && config.TASK_KINDS.includes(kind);
}


function cycleValue(list, value) {
  return list[(list.indexOf(value) + 1 + list.length) % list.length];
}

const GRILL_MODES = ['recommended', 'none', 'custom'];


function cloneConfig(cfg) {
  return JSON.parse(JSON.stringify(cfg));
}


function summaryModelStats() {
  const data = state.readJson(advisor.summaryPath());
  const out = {};
  if (!data || typeof data.by_kind_model !== 'object' || data.by_kind_model === null) return out;
  for (const models of Object.values(data.by_kind_model)) {
    if (!models || typeof models !== 'object') continue;
    for (const [model, s] of Object.entries(models)) {
      if (!s || !s.count) continue;
      const cur = out[model] || { count: 0, pass: 0, costSum: 0, costN: 0 };
      cur.count += s.count;
      if (Number.isFinite(s.first_try_pass_rate)) cur.pass += (s.first_try_pass_rate * s.count) / 100;
      if (Number.isFinite(s.avg_cost_usd)) {
        cur.costSum += s.avg_cost_usd * s.count;
        cur.costN += s.count;
      }
      out[model] = cur;
    }
  }
  return out;
}


function modelStatLine(s) {
  if (!s || s.count < 3) return '';
  const rate = Math.round((s.pass / s.count) * 100);
  const cost = s.costN ? ` · $${(s.costSum / s.costN).toFixed(2)} avg` : '';
  return `  ${s.count} runs · ${rate}% first try${cost}`;
}


function setupState(cfg, warnings = []) {
  const c = cloneConfig(cfg);
  const headIndex = c.headName === 'auto' ? 0 : Math.max(0, config.HEAD_NAMES.findIndex((h) => h.name === c.headName));
  return { config: c, row: 0, toolIndex: 0, headIndex, disabledIndex: 0, edit: null, warnings: [...warnings], error: null, modelStats: summaryModelStats() };
}


function disabledCandidates(cfg) {
  return [...new Set(['fast', 'balanced', 'reasoning'].map((t) => cfg.models[t]).filter(Boolean))];
}


function setupLines(st, width) {
  const c = st.config;
  const at = (key) => st.row === SETUP_ROWS.indexOf(key);
  const mark = (key) => (at(key) ? C.cyan('› ') : '  ');
  const lines = [
    `${bold(C.title('setup'))}  ${C.dim('coding tools and preferred models')}`,
    '',
  ];
  const enabled = [...c.tools, ...c.customTools];
  const toolCell = (name, i) => {
    const on = c.tools.includes(name);
    const cursor = at('tools') && st.toolIndex === i ? '›' : ' ';
    return `${cursor}[${on ? 'x' : ' '}]${name}`;
  };
  lines.push(`${mark('tools')}${C.dim(ui.padEnd('tools', 12))}${config.TOOLS.map(toolCell).join(' ')}`);
  const field = (key, label, value) => lines.push(`${mark(key)}${C.dim(ui.padEnd(label, 12) + ' ')}${value}`);
  field('default', 'default', C.text(c.defaultTool));
  const head = config.HEAD_NAMES.find((h) => h.name === c.headName);
  field('head', 'head name', c.headName === 'auto'
    ? `${C.text('auto')}${C.dim(' (random boss title)')} ${C.dim('← →')}`
    : `${C.text(c.headName)}${head ? C.dim(` (${head.meaning})`) : ''} ${C.dim('← →')}`);
  field('language', 'language', `${C.text(c.headLanguage)} ${C.dim('← →')}`);
  for (const tier of ['fast', 'balanced', 'reasoning']) {
    const name = c.models[tier];
    const stat = name ? modelStatLine(st.modelStats[name]) : '';
    field(tier, tier, (name ? C.text(name) : C.dim('<unset>')) + (stat ? C.dim(stat) : ''));
  }
  for (const role of config.ROLES) {
    const r = c.roles[role];
    const models = c.models[config.TIER_BY_EFFORT[r.effort]] || '';
    const model = r.model || models;
    field(role, role, `${C.text(r.tool)} ${C.dim('·')} ${model ? C.text(model) : C.dim('<unset>')} ${C.dim('·')} ${C.text(r.effort)}`);
  }
  for (const kind of config.TASK_KINDS) {
    const t = c.taskKinds[kind] || {};
    const fallbacks = Array.isArray(t.fallbacks) && t.fallbacks.length ? t.fallbacks.join(',') : 'none';
    field(`kind:${kind}`, `task ${kind}`, `${t.tool ? C.text(t.tool) : C.dim('auto')} ${C.dim('·')} ${t.model ? C.text(t.model) : C.dim('auto')} ${C.dim('·')} ${t.effort ? C.text(t.effort) : C.dim('auto')} ${C.dim('·')} fb ${C.text(fallbacks)}`);
  }
  const grill = c.grillSkill.mode === 'recommended' ? 'recommended (grill-with-ui)' : c.grillSkill.mode;
  field('grill', 'grill skill', C.text(grill));
  const candidates = disabledCandidates(c);
  if (!candidates.length) {
    field('disabled', 'disabled', C.dim('no models configured'));
  } else {
    lines.push(`${mark('disabled')}${C.dim(ui.padEnd('disabled', 12))}${candidates.map((m, i) => {
      const on = c.disabledModels.includes(m);
      const cursor = at('disabled') && st.disabledIndex === i ? '›' : ' ';
      return `${cursor}[${on ? 'x' : ' '}] ${m}`;
    }).join('   ')}`);
  }
  field('save', '', at('save') ? bold(C.green('save')) : C.text('save'));
  if (st.edit) {
    lines.push('');
    lines.push(`${C.gold('editing: ')}${C.text(st.edit.text)}${C.gold('█')}${C.dim('  ↵ save · esc cancel')}`);
  }
  for (const w of st.warnings) lines.push(C.amber(ui.clean(`config: ${w}`)));
  if (st.error) lines.push(C.red(ui.clean(st.error)));
  return lines.map((l) => ui.clip(l, width));
}


function setupCycle(st, dir) {
  const c = st.config;
  const row = SETUP_ROWS[st.row];
  const cycle = (list, v) => list[(list.indexOf(v) + dir + list.length) % list.length];
  if (row === 'tools') st.toolIndex = (st.toolIndex + dir + config.TOOLS.length) % config.TOOLS.length;
  else if (row === 'head') {
    st.headIndex = (st.headIndex + dir + config.HEAD_NAMES.length) % config.HEAD_NAMES.length;
    c.headName = config.HEAD_NAMES[st.headIndex].name;
  } else if (row === 'language') c.headLanguage = cycle(config.LANGUAGES, c.headLanguage);
  else if (row === 'grill') c.grillSkill.mode = cycle(GRILL_MODES, c.grillSkill.mode);
  else if (row === 'disabled') {
    const n = disabledCandidates(c).length;
    if (n) st.disabledIndex = (st.disabledIndex + dir + n) % n;
  } else if (config.ROLES.includes(row)) {
    const tools = [...c.tools, ...c.customTools];
    if (tools.length) c.roles[row].tool = cycle(tools, c.roles[row].tool);
  } else if (isKnownTaskKind(taskKindOf(row))) {
    const kind = taskKindOf(row);
    const tools = [...c.tools, ...c.customTools, ''];
    if (!c.taskKinds[kind]) c.taskKinds[kind] = { tool: '', model: '', fallbacks: [], effort: '' };
    c.taskKinds[kind].tool = cycle(tools, c.taskKinds[kind].tool);
  }
  st.error = null;
  return null;
}


function setupSpace(st) {
  const c = st.config;
  const row = SETUP_ROWS[st.row];
  if (row === 'tools') {
    const tool = config.TOOLS[st.toolIndex];
    c.tools = c.tools.includes(tool) ? c.tools.filter((t) => t !== tool) : [...c.tools, tool];
  } else if (row === 'disabled') {
    const model = disabledCandidates(c)[st.disabledIndex];
    if (model) {
      c.disabledModels = c.disabledModels.includes(model)
        ? c.disabledModels.filter((m) => m !== model)
        : [...c.disabledModels, model];
    }
  } else if (row === 'grill') {
    c.grillSkill.mode = GRILL_MODES[(GRILL_MODES.indexOf(c.grillSkill.mode) + 1) % GRILL_MODES.length];
  } else if (config.ROLES.includes(row)) {
    const effort = c.roles[row].effort;
    c.roles[row].effort = ROLE_EFFORTS[(ROLE_EFFORTS.indexOf(effort) + 1) % ROLE_EFFORTS.length];
    c.roles[row].model = c.models[config.TIER_BY_EFFORT[c.roles[row].effort]] || c.roles[row].model;
  } else if (isKnownTaskKind(taskKindOf(row))) {
    const kind = taskKindOf(row);
    if (!c.taskKinds[kind]) c.taskKinds[kind] = { tool: '', model: '', fallbacks: [], effort: '' };
    const effort = c.taskKinds[kind].effort || '';
    c.taskKinds[kind].effort = cycleValue(KIND_EFFORTS, effort);
  } else if (row === 'save') {
    return { save: true };
  }
  st.error = null;
  return null;
}


function setupEnter(st) {
  const c = st.config;
  const row = SETUP_ROWS[st.row];
  const open = (field, text, extra = {}) => {
    st.edit = { field, text, ...extra };
    st.error = null;
  };
  if (row === 'save') return { save: true };
  if (row === 'default') open('default', c.defaultTool);
  else if (row === 'head') open('head', c.headName);
  else if (['fast', 'balanced', 'reasoning'].includes(row)) open('model', c.models[row] || '', { tier: row });
  else if (row === 'grill') {
    if (c.grillSkill.mode === 'custom') open('command', c.grillSkill.command || '');
    else c.grillSkill.mode = GRILL_MODES[(GRILL_MODES.indexOf(c.grillSkill.mode) + 1) % GRILL_MODES.length];
  } else if (config.ROLES.includes(row)) {
    const effort = c.roles[row].effort;
    c.roles[row].effort = ROLE_EFFORTS[(ROLE_EFFORTS.indexOf(effort) + 1) % ROLE_EFFORTS.length];
    c.roles[row].model = c.models[config.TIER_BY_EFFORT[c.roles[row].effort]] || c.roles[row].model;
  } else if (isKnownTaskKind(taskKindOf(row))) {
    const kind = taskKindOf(row);
    if (!c.taskKinds[kind]) c.taskKinds[kind] = { tool: '', model: '', fallbacks: [], effort: '' };
    open('task-model', c.taskKinds[kind].model || '', { kind });
  }
  return null;
}


function setupApplyEdit(st) {
  const { field, text, tier } = st.edit;
  const c = st.config;
  const v = String(text).trim();
  if (field === 'model') {
    if (v) c.models[tier] = v;
    else delete c.models[tier];
  } else if (field === 'default') c.defaultTool = v;
  else if (field === 'head') {
    const wanted = v.toLowerCase();
    if (wanted === 'auto' || config.HEAD_NAMES.some((h) => h.name === wanted)) {
      c.headName = wanted;
      st.headIndex = wanted === 'auto' ? 0 : Math.max(1, ['auto', ...config.HEAD_NAMES.map((h) => h.name)].indexOf(wanted));
    } else {
      st.error = 'head name must be auto or a known boss title; kept the old value';
    }
  } else if (field === 'command') c.grillSkill.command = v;
  else if (field === 'task-model' && config.TASK_KINDS.includes(st.edit.kind)) {
    if (!c.taskKinds[st.edit.kind]) c.taskKinds[st.edit.kind] = { tool: '', model: '', fallbacks: [], effort: '' };
    c.taskKinds[st.edit.kind].model = v;
  } else if (field === 'task-fallbacks' && config.TASK_KINDS.includes(st.edit.kind)) {
    if (!c.taskKinds[st.edit.kind]) c.taskKinds[st.edit.kind] = { tool: '', model: '', fallbacks: [], effort: '' };
    const seen = new Set();
    c.taskKinds[st.edit.kind].fallbacks = v.split(',').map((x) => x.trim()).filter((x) => {
      if (!x || seen.has(x)) return false;
      seen.add(x);
      return true;
    }).slice(0, 5);
  }
  st.edit = null;
  st.error = null;
}


function setupKey(st, key) {
  if (st.edit) {
    const e = _render.editChunk(key);
    if (e.action === 'save') setupApplyEdit(st);
    else if (e.action === 'cancel') st.edit = null;
    else if (e.action === 'backspace') st.edit.text = Array.from(st.edit.text).slice(0, -1).join('');
    else if (e.action === 'ignore') return null;
    else st.edit.text += e.text;
    return null;
  }
  if (key === '\x1b' || key === '\x03') return { cancel: true };
  if (key === 'f' && isKnownTaskKind(taskKindOf(SETUP_ROWS[st.row]))) {
    const kind = taskKindOf(SETUP_ROWS[st.row]);
    if (!st.config.taskKinds[kind]) st.config.taskKinds[kind] = { tool: '', model: '', fallbacks: [], effort: '' };
    st.edit = { field: 'task-fallbacks', kind, text: st.config.taskKinds[kind].fallbacks.join(', ') };
    st.error = null;
    return null;
  }
  if (key === '\x1b[A' || key === 'k') st.row = (st.row - 1 + SETUP_ROWS.length) % SETUP_ROWS.length;
  else if (key === '\x1b[B' || key === 'j') st.row = (st.row + 1) % SETUP_ROWS.length;
  else if (key === '\x1b[D' || key === 'h') return setupCycle(st, -1);
  else if (key === '\x1b[C' || key === 'l') return setupCycle(st, 1);
  else if (key === ' ') return setupSpace(st);
  else if (key === '\r' || key === '\n') return setupEnter(st);
  return null;
}


function setupReady(st) {
  const c = st.config;
  if (!c.tools.length && !c.customTools.length) {
    st.error = 'select at least one tool';
    return false;
  }
  if (![...c.tools, ...c.customTools].includes(c.defaultTool)) c.defaultTool = [...c.tools, ...c.customTools][0];
  return true;
}

// ------------------------------------------------------------------ head picker


function headLines(st, width) {
  const title = st.title || 'head-honcho';
  const lines = [`${bold(C.title(title))}  ${C.dim('pick a Herdr shell pane in this workspace')}`];
  if (!st.panes.length) {
    lines.push(C.amber('no Herdr shell pane in this workspace; split one and try again'));
    return lines.map((l) => ui.clip(l, width));
  }
  st.panes.forEach((p, i) => {
    const on = i === st.index;
    const name = ui.clean(p.label || p.paneId);
    const dir = p.cwd ? ` ${C.dim(ui.truncate(ui.clean(p.cwd.replace(os.homedir(), '~')), Math.max(8, width - 30)))}` : '';
    lines.push(`${on ? bold(C.cyan('›')) : ' '} ${on ? bold(C.text(name)) : C.text(name)} ${C.dim(p.paneId)}${dir}`);
  });
  if (st.confirm) {
    const p = st.panes[st.index];
    lines.push(bold(C.amber(ui.clean(`start ${title} in ${p.label || p.paneId} (${p.paneId})? y to go, any other key cancels`))));
  }
  if (st.status) lines.push(C.cyan(ui.clean(st.status)));
  return lines.map((l) => ui.clip(l, width));
}

// ------------------------------------------------------------ orchestrate TUI


const ORCHESTRATE_TABS = ['tasks', 'analytics', 'daemon', 'setup', 'models'];

const ORCH_WINDOWS = [
  { label: '7d', days: 7, today: false },
  { label: 'today', days: 1, today: true },
  { label: '30d', days: 30, today: false },
];


function shortDir(dir) {
  if (!dir || typeof dir !== 'string') return '?';
  return ui.clean(dir.replace(os.homedir(), '~'));
}


function resolveRepoRoot(dir) {
  if (!dir || typeof dir !== 'string') return null;
  let cur = path.resolve(dir);
  for (let i = 0; i < 4; i++) {
    try {
      if (
        fs.existsSync(path.join(cur, 'docs', 'orchestration', 'tasks.json')) ||
        fs.existsSync(path.join(cur, 'docs', 'orchestration-plan.md')) ||
        fs.existsSync(path.join(cur, '.roostr.toml')) ||
        fs.existsSync(path.join(cur, '.crew-board.toml'))
      ) {
        return cur;
      }
    } catch {
      // ignore unreadable path
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(dir);
}


function discoverPlanDirs(model, preferredDir = null) {
  const seen = new Set();
  const candidates = [];
  const add = (d) => {
    const resolved = resolveRepoRoot(d);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push(resolved);
  };
  if (preferredDir) add(preferredDir);
  if (model && Array.isArray(model.rows)) {
    const home = model.home || null;
    for (const r of model.rows) {
      if ((!home || r.workspaceId === home) && r.cwd) add(r.cwd);
    }
    for (const r of model.rows) {
      if (r.cwd) add(r.cwd);
    }
  }
  if (model && Array.isArray(model.crews)) {
    for (const c of model.crews) if (c && c.dir) add(c.dir);
  }
  add(process.cwd());
  const score = (d) => {
    try {
      if (fs.existsSync(path.join(d, 'docs', 'orchestration', 'tasks.json'))) return 2;
      if (fs.existsSync(path.join(d, 'docs', 'orchestration-plan.md'))) return 1;
    } catch {}
    return 0;
  };
  return candidates.sort((a, b) => score(b) - score(a));
}


function loadPlanTasks(planDir, cfg, crew = null) {
  const dir = planDir || process.cwd();
  const tasksFile = path.join(dir, 'docs', 'orchestration', 'tasks.json');
  const planFile = path.join(dir, 'docs', 'orchestration-plan.md');
  const hasTasksFile = fs.existsSync(tasksFile);
  const hasPlanFile = fs.existsSync(planFile);
  if (!hasTasksFile) {
    return {
      planDir: dir,
      tasksFile,
      hasTasksFile: false,
      planFile,
      hasPlanFile,
      plan: hasPlanFile ? 'docs/orchestration-plan.md' : null,
      rows: [],
      errors: [],
    };
  }
  try {
    const raw = tasks.load(tasksFile);
    const checked = tasks.validate(raw);
    const rows = checked.tasks.length ? tasks.enrich(checked, { config: cfg, crew }) : [];
    return {
      planDir: dir,
      tasksFile,
      hasTasksFile: true,
      planFile,
      hasPlanFile,
      plan: checked.plan || (hasPlanFile ? 'docs/orchestration-plan.md' : 'docs/orchestration/tasks.json'),
      rows,
      errors: checked.errors,
    };
  } catch (e) {
    return {
      planDir: dir,
      tasksFile,
      hasTasksFile: true,
      planFile,
      hasPlanFile,
      plan: null,
      rows: [],
      errors: [(e && e.message) || String(e)],
    };
  }
}


function saveTaskOverride(tasksFile, taskId, patch) {
  state.updateTaskFile(tasksFile, (raw) => {
    if (!raw || !Array.isArray(raw.tasks)) throw new Error('invalid tasks.json');
    const item = raw.tasks.find((t) => t && t.id === taskId);
    if (!item) throw new Error(`task "${taskId}" not found`);
    for (const [k, v] of Object.entries(patch)) {
      if (v === '' || v === null || v === undefined || (Array.isArray(v) && v.length === 0)) {
        delete item[k];
      } else {
        item[k] = v;
      }
    }
  });
}


function workspaceRows(model) {
  if (!model || !Array.isArray(model.rows)) return [];
  const home = model.home || null;
  const inHome = home ? model.rows.filter((r) => r.workspaceId === home) : [];
  return inHome.length ? inHome : model.rows;
}


// The workers the orchestrator picker may choose: registry rows with an
// orchestrator role, or a name matching the configured head (and the built-in
// head names on auto). Falls back to the workspace rows when none is marked,
// so a fresh board still has a pick.
function orchestratorRows(model, cfg = null) {
  const rows = workspaceRows(model);
  const wanted = cfg && typeof cfg.headName === 'string' && cfg.headName !== 'auto' ? cfg.headName : null;
  const heads = wanted ? [wanted] : config.HEAD_NAMES.map((h) => h.name);
  const picked = rows.filter((r) => /^(head-honcho|orchestrator)$/i.test(String(r.role || ''))
    || heads.some((h) => String(r.name || '').toLowerCase().startsWith(String(h).toLowerCase())));
  return picked.length ? picked : rows;
}


function orchestrateState(model, cfg, warnings = [], initialTab = 'tasks', preferredDir = null) {
  const c = cfg || config.defaultConfig();
  const planDirs = discoverPlanDirs(model, preferredDir);
  const headRows = orchestratorRows(model, c);
  const wanted = c.headName && c.headName !== 'auto' ? c.headName : null;
  const headRow = headRows.find((r) => /^(head-honcho|orchestrator)$/i.test(String(r.role || '')))
    || (wanted ? headRows.find((r) => String(r.name || '').toLowerCase().startsWith(String(wanted).toLowerCase())) : null)
    || headRows[0]
    || null;
  return {
    tab: ORCHESTRATE_TABS.includes(initialTab) ? initialTab : 'tasks',
    planDirs,
    planIndex: 0,
    headPaneId: headRow ? headRow.paneId : null,
    taskRow: 0,
    kindRow: 0,
    edit: null,
    by: 'model',
    windowIndex: 0,
    setup: setupState(c, warnings),
    models: modelRouteState(),
    notice: null,
    error: null,
  };
}


// The daemon tab: what the deterministic supervisor knows, next to the plan
// it follows. Reads the same state file the daemon writes; with no file yet it
// says so instead of inventing activity.
function daemonLines(st, model, cfg, planDir, width) {
  const lines = [`${bold(C.title('daemon'))}  ${C.dim('event-driven · zero tokens · read only')}`, ''];
  const loaded = loadPlanTasks(planDir, cfg);
  const counts = { working: 0, pending: 0, review: 0, done: 0, blocked: 0 };
  for (const r of loaded.rows) if (counts[r.status] !== undefined) counts[r.status]++;
  const planName = loaded.hasTasksFile ? 'tasks.json' : (loaded.hasPlanFile ? 'orchestration-plan.md' : 'no plan file yet');
  lines.push(`  ${bold(C.accent('PLAN'))}  ${C.text(planName)} ${C.dim(`· ${loaded.rows.length} tasks: ${counts.working} working, ${counts.pending} pending, ${counts.review ? `${counts.review} review, ` : ''}${counts.done} done${counts.blocked ? `, ${counts.blocked} blocked` : ''}`)}`);
  if (loaded.errors.length) {
    for (const e of loaded.errors) lines.push(C.red(ui.clean(`  tasks.json: ${e}`)));
  } else if (!loaded.rows.length) {
    lines.push(C.dim('  no tasks to show; the Head Honcho writes docs/orchestration/tasks.json'));
  } else {
    for (const r of loaded.rows.slice(0, Math.max(3, Math.min(12, Math.floor((width - 20) / 6))))) {
      const mark = r.status === 'done' ? C.green('✓') : r.status === 'working' ? C.cyan('●') : r.status === 'blocked' ? C.red('◼') : r.status === 'review' ? C.amber('◆') : C.dim('○');
      lines.push(`  ${mark} ${C.dim(ui.padEnd(String(r.id || '?'), 12))} ${C.dim(ui.padEnd(String(r.kind || '?'), 9))} ${C.text(ui.truncate(ui.clean(r.title || ''), Math.max(12, width - 34)))}`);
    }
  }

  lines.push('');
  const stateFile = daemon.daemonStateFile();
  let dState = null;
  if (fs.existsSync(stateFile)) {
    try { dState = daemon.loadDaemonState(stateFile); } catch (e) { dState = null; }
  }
  if (!dState) {
    lines.push(`  ${bold(C.accent('DAEMON'))}  ${C.dim('no state yet · waiting for the first lifecycle event')}`);
    lines.push(C.dim('  start it with the crew file [daemon] ladder; it writes daemon-state.json'));
    return lines.map((l) => ui.clip(l, width));
  }
  const panes = Object.values(dState.panes || {});
  const wakes = (dState.wakes && (Number(dState.wakes.perEventCount) || 0) + (Number(dState.wakes.perDigestCount) || 0)) || 0;
  lines.push(`  ${bold(C.accent('DAEMON'))}  ${C.text(`${panes.length} workers tracked`)} ${C.dim(`· wakes ${wakes}/${daemon.MAX_WAKES_PER_DAY} today · breaker ${(dState.circuitBreaker && dState.circuitBreaker.status) || 'normal'}`)}`);
  const order = { blocked: 0, working: 1, idle: 2, done: 3, unknown: 4 };
  for (const p of panes.slice().sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9)).slice(0, 12)) {
    const colour = p.status === 'blocked' ? C.red : p.status === 'working' ? C.cyan : p.status === 'done' ? C.green : C.dim;
    const age = Number.isFinite(p.since) ? _model.fmtDuration(Math.max(0, Date.now() - p.since)) : '?';
    lines.push(`  ${colour(ui.padEnd(String(p.status || '?'), 8))} ${C.dim(ui.padEnd(String(p.pane || '?'), 10))} ${C.dim(`${age}${p.promptClass ? ` · ${ui.clean(p.promptClass)}` : ''}`)}`);
  }
  let escalations = [];
  try { escalations = JSON.parse(fs.readFileSync(daemon.escalationsFile(), 'utf8')); } catch (e) { escalations = []; }
  if (Array.isArray(escalations) && escalations.length) {
    lines.push('');
    lines.push(`  ${bold(C.accent('ESCALATIONS'))}  ${C.dim(`${escalations.length} queued`)}`);
    for (const e of escalations.slice(-5)) {
      lines.push(`  ${C.amber(ui.clean(String(e.severity || 'routine')))} ${C.dim(ui.padEnd(String(e.type || '?'), 18))} ${C.text(ui.truncate(ui.clean(e.reason || ''), Math.max(12, width - 38)))}`);
    }
  }
  const ladders = new Set();
  for (const r of (model && model.rows) || []) {
    const l = r.crew && r.crew.daemon && r.crew.daemon.ladder;
    if (!l) continue;
    if (l.nudgeSeconds) ladders.add(`nudge ${l.nudgeSeconds}s`);
    if (l.recycleSeconds) ladders.add(`recycle ${l.recycleSeconds}s`);
    if (l.escalateSeconds) ladders.add(`escalate ${l.escalateSeconds}s`);
  }
  if (ladders.size) lines.push('', C.dim(`  ladder: ${[...ladders].join(' · ')}`));
  return lines.map((l) => ui.clip(l, width));
}


// ------------------------------------------------------------------ models
// The `[5 models]` tab. It reads the same summary.json evidence the advisor
// uses, next to the config pins, so the operator can see pass rates and cost
// per pass and then pin or disable one tuple. Tool attribution comes from the
// pinned task kind, never invented: a tuple with no kind says "auto".

const MODEL_ROUTE_SORTS = ['runs', 'pass', 'cost', 'confidence'];

const EFFORT_BY_TIER = { fast: 'low', balanced: 'medium', reasoning: 'high' };

const MODEL_ROUTE_MIN_RUNS = [0, 3, 10];


function modelRouteConfidence(runs) {
  return runs >= 10 ? 'high' : runs >= 3 ? 'medium' : 'low';
}


function modelRouteTargets() {
  return [
    ...['fast', 'balanced', 'reasoning'].map((tier) => ({ scope: 'tier', key: tier, label: tier })),
    ...config.TASK_KINDS.map((kind) => ({ scope: 'kind', key: kind, label: `kind:${kind}` })),
  ];
}


function modelRouteState() {
  return {
    sel: 0,
    targetIndex: 0,
    open: false,
    sort: 'runs',
    sortDir: -1,
    minRuns: 0,
    tool: '',
    effort: '',
    notice: null,
    error: null,
    rows: [],
  };
}


function routeStatsFromModule(cfg) {
  let mod = null;
  try {
    mod = require('../model-stats');
  } catch {
    return null;
  }
  if (!mod || typeof mod.collectStats !== 'function') return null;
  try {
    const out = mod.collectStats({ config: cfg });
    if (out && Array.isArray(out.stats)) return out.stats;
  } catch {
    return null;
  }
  return null;
}


function routeNormalize(raw) {
  const runs = Number.isFinite(raw.runs) ? Math.max(0, raw.runs) : 0;
  const passRate = Number.isFinite(raw.passRate)
    ? raw.passRate
    : (Number.isFinite(raw.firstTryPass) && runs > 0 ? (raw.firstTryPass / runs) * 100 : null);
  return {
    tool: typeof raw.tool === 'string' && raw.tool ? raw.tool : 'auto',
    model: String(raw.model || ''),
    effort: typeof raw.effort === 'string' && raw.effort ? raw.effort : '?',
    runs,
    passRate,
    avgCostUsd: Number.isFinite(raw.avgCostUsd) ? raw.avgCostUsd : null,
    rework: Number.isFinite(raw.rework) ? raw.rework : 0,
    lastUsedAt: raw.lastUsedAt || null,
    confidence: raw.confidence || modelRouteConfidence(runs),
    evidence: true,
  };
}


// Models already pinned in the config, shown with 0 runs when nothing has run
// yet. They stay pinnable so the empty tab is still actionable.
function configRouteRows(cfg) {
  const byKey = new Map();
  const add = (tool, model, effort) => {
    if (!model) return;
    const key = `${tool || 'auto'}\u0000${model}`;
    if (byKey.has(key)) return;
    byKey.set(key, {
      tool: tool || 'auto', model, effort: effort || '?', runs: 0, passRate: null,
      avgCostUsd: null, rework: 0, lastUsedAt: null, confidence: 'low', evidence: false,
    });
  };
  for (const [tier, model] of Object.entries(cfg.models || {})) add('auto', model, EFFORT_BY_TIER[tier]);
  for (const kind of config.TASK_KINDS) {
    const tk = (cfg.taskKinds || {})[kind] || {};
    add(tk.tool, tk.model, tk.effort);
  }
  for (const role of config.ROLES) {
    const r = (cfg.roles || {})[role] || {};
    add(r.tool, r.model, r.effort);
  }
  return [...byKey.values()];
}


// Every tuple from summary.json, summed per tool/model/effort. The summary
// carries by_kind_model_effort, so the tool comes from that kind's pin.
function summaryRouteRows(cfg) {
  const data = state.readJson(advisor.summaryPath());
  if (!data || typeof data !== 'object') return [];
  const byKey = new Map();
  const add = (tool, model, effort, s) => {
    if (!model || !s || !Number.isFinite(s.count) || s.count <= 0) return;
    const key = `${tool || 'auto'}\u0000${model}\u0000${effort || '?'}`;
    const cur = byKey.get(key) || {
      tool: tool || 'auto', model, effort: effort || '?', runs: 0, passSum: 0, passN: 0,
      costSum: 0, costN: 0, reworkSum: 0, reworkN: 0,
    };
    cur.runs += s.count;
    if (Number.isFinite(s.first_try_pass_rate)) {
      cur.passSum += s.first_try_pass_rate * s.count;
      cur.passN += s.count;
    }
    if (Number.isFinite(s.avg_cost_usd)) {
      cur.costSum += s.avg_cost_usd * s.count;
      cur.costN += s.count;
    }
    if (Number.isFinite(s.avg_rework)) {
      cur.reworkSum += s.avg_rework * s.count;
      cur.reworkN += s.count;
    }
    byKey.set(key, cur);
  };
  for (const [kind, models] of Object.entries(data.by_kind_model_effort || {})) {
    const tk = (cfg.taskKinds || {})[kind] || {};
    for (const [model, efforts] of Object.entries(models || {})) {
      for (const [effort, s] of Object.entries(efforts || {})) add(tk.tool, model, effort, s);
    }
  }
  // Models that only appear in the flat tally still deserve a row.
  const seen = new Set([...byKey.values()].map((r) => r.model));
  for (const [model, s] of Object.entries(data.by_model || {})) {
    if (seen.has(model)) continue;
    add('auto', model, '?', s);
  }
  return [...byKey.values()].map((r) => ({
    tool: r.tool,
    model: r.model,
    effort: r.effort,
    runs: r.runs,
    passRate: r.passN ? r.passSum / r.passN : null,
    avgCostUsd: r.costN ? r.costSum / r.costN : null,
    rework: r.reworkN ? r.reworkSum / r.reworkN : 0,
    lastUsedAt: null,
    confidence: modelRouteConfidence(r.runs),
    evidence: true,
  }));
}


function modelRouteRows(cfg) {
  const fromModule = routeStatsFromModule(cfg);
  if (fromModule) {
    const rows = fromModule.map(routeNormalize).filter((r) => r.model);
    if (rows.length) return rows;
  }
  const rows = summaryRouteRows(cfg);
  if (rows.length) return rows;
  return configRouteRows(cfg);
}


function modelRoutePins(cfg, model) {
  if (!model) return [];
  const out = [];
  for (const tier of ['fast', 'balanced', 'reasoning']) if ((cfg.models || {})[tier] === model) out.push(`tier:${tier}`);
  for (const kind of config.TASK_KINDS) if (((cfg.taskKinds || {})[kind] || {}).model === model) out.push(`kind:${kind}`);
  for (const role of config.ROLES) if (((cfg.roles || {})[role] || {}).model === model) out.push(`role:${role}`);
  return out;
}


function modelRouteSortValue(row, key) {
  if (key === 'pass') return row.passRate === null ? -1 : row.passRate;
  if (key === 'cost') {
    const perPass = row.avgCostUsd === null || !row.passRate ? null : row.avgCostUsd / (row.passRate / 100);
    return perPass === null ? Number.POSITIVE_INFINITY : perPass;
  }
  if (key === 'confidence') return ['low', 'medium', 'high'].indexOf(row.confidence);
  return row.runs;
}


function modelRouteVisible(st, cfg) {
  const all = modelRouteRows(cfg).filter((r) => r.runs >= st.minRuns)
    .filter((r) => !st.tool || r.tool === st.tool)
    .filter((r) => !st.effort || r.effort === st.effort);
  all.sort((a, b) => {
    const av = modelRouteSortValue(a, st.sort);
    const bv = modelRouteSortValue(b, st.sort);
    const cmp = av === bv ? 0 : (av < bv ? -1 : 1);
    return (cmp * st.sortDir) || a.model.localeCompare(b.model);
  });
  return all;
}


function modelRouteLastUsed(model) {
  try {
    let latest = null;
    for (const e of ledger.readEntries()) {
      if (!e || e.model !== model) continue;
      const t = Date.parse(e.at || e.ts || e.date || '');
      if (Number.isFinite(t) && (latest === null || t > latest)) latest = t;
    }
    return latest;
  } catch {
    return null;
  }
}


function modelRouteRationale(row) {
  if (!row.runs) return 'no evidence yet · pinnable, the next spawn will use it';
  const bits = [`${row.runs} runs`, `${row.passRate === null ? '?' : Math.round(row.passRate)}% first try`];
  if (row.rework) bits.push(`${Math.round(row.rework * 100) / 100} rework`);
  let verdict;
  if (row.confidence === 'low') verdict = 'low confidence · needs more runs';
  else if (row.passRate !== null && row.passRate >= 80) verdict = 'keep · passes on the first try';
  else if (row.passRate !== null && row.passRate < 60) verdict = 'try another model or more effort';
  else verdict = 'borderline · watch the rework count';
  return `${bits.join(', ')} · ${verdict}`;
}


function modelRouteCost(row) {
  if (row.avgCostUsd === null) return '?';
  if (!row.passRate) return '?';
  const perPass = row.avgCostUsd / (row.passRate / 100);
  return `$${perPass.toFixed(2)}`;
}


function modelRouteLines(st, cfg, width) {
  const all = modelRouteRows(cfg);
  const rows = modelRouteVisible(st, cfg);
  st.rows = rows;
  if (st.sel >= rows.length) st.sel = Math.max(0, rows.length - 1);

  const lines = [];
  const hits = [];
  const addHit = (h) => hits.push({ ...h, y: lines.length - 1 });

  lines.push(`  ${bold(C.accent('MODELS'))}  ${C.dim('↑↓ row · ←→ pin target · p pin · d disable · ↵ detail · s sort · o order · m min runs')}`);
  const sortLine = `  ${C.dim('min runs (m):')} ${C.text(String(st.minRuns))}  ${C.dim('tool (t):')} ${C.text(st.tool || 'all')}  ${C.dim('effort (e):')} ${C.text(st.effort || 'all')}  ${C.dim('sort (s) order (o):')} ${C.text(`${MODEL_ROUTE_SORTS.includes(st.sort) ? st.sort : 'runs'}${st.sortDir < 0 ? ' ↓' : ' ↑'}`)}`;
  lines.push(sortLine);
  const pinLine = (label, targets, offset) => {
    let px = ui.strWidth(label);
    const pills = targets.map((t, j) => {
      const i = offset + j;
      const pill = `[${t.label}]`;
      const w = ui.strWidth(pill);
      addHit({ action: 'orch-model-target', index: i, x0: px, x1: px + w - 1 });
      px += w + 1;
      return i === st.targetIndex ? bold(C.cyan(pill)) : C.dim(pill);
    }).join(' ');
    return label + pills;
  };
  const targets = modelRouteTargets();
  const tierCount = 3;
  lines.push(pinLine(`  ${C.dim('pin tier (←→):')} `, targets.slice(0, tierCount), 0));
  lines.push(pinLine(`  ${C.dim('pin kind (←→):')} `, targets.slice(tierCount), tierCount));
  if (st.notice) lines.push(`  ${bold(C.green(`✓ ${ui.clean(st.notice)}`))}`);
  if (st.error) lines.push(`  ${C.red(ui.clean(st.error))}`);
  lines.push('');

  if (!rows.length) {
    lines.push(C.dim(all.length
      ? '  no model matches these filters'
      : '  no evidence yet · pinned config models appear here with 0 runs'));
    return { lines: lines.map((l) => ui.clip(l, width)), hits };
  }

  const badgeOf = (r) => {
    if ((cfg.disabledModels || []).includes(r.model)) return { text: '[disabled]', paint: C.red };
    const pins = modelRoutePins(cfg, r.model);
    if (pins.length) return { text: '[pinned]', paint: C.green };
    return null;
  };
  if (!all.some((r) => r.evidence)) {
    lines.push(C.dim('  no evidence yet · these are the configured models and they stay pinnable'));
  }
  const showTool = width >= 96;
  const showEffort = width >= 78;
  const modelW = Math.max(8, Math.min(26, Math.max(...rows.map((r) => ui.strWidth(ui.clean(r.model))))));
  const cell = (v, w, paint, right) => (right ? ui.cell(v, w, paint, true) : ui.cell(v, w, paint));
  const confPaint = (c) => (c === 'high' ? C.green : c === 'medium' ? C.yellow : C.dim);

  lines.push(C.dim(`    ${showTool ? 'tool      ' : ''}${ui.padEnd('model', modelW)} badge      ${showEffort ? 'effort  ' : ''}runs   first-try  $/pass   conf    `));
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const on = i === st.sel;
    const badge = badgeOf(r);
    let line = `${on ? bold(C.cyan('  › ')) : '    '}`;
    if (showTool) line += `${cell(ui.clean(r.tool), 9, C.text)} `;
    line += `${cell(ui.clean(r.model), modelW, on ? bold(C.text) : C.text)}`;
    if (badge) line += ` ${badge.paint(badge.text)}`;
    line += ` ${showEffort ? `${cell(ui.clean(r.effort), 7, C.text)} ` : ''}${cell(String(r.runs), 6, C.text, true)} ${cell(r.passRate === null ? '?' : `${Math.round(r.passRate)}%`, 9, C.text, true)} ${cell(modelRouteCost(r), 7, C.text, true)} ${cell(r.confidence, 8, confPaint(r.confidence))}`;
    if (!r.evidence) line += C.dim('  no evidence yet');
    lines.push(on ? bold(line) : line);
    addHit({ action: 'orch-model-pin', index: i, x0: 0, x1: Math.max(0, Math.min(width - 1, 6)) });
    addHit({ action: 'orch-model-disable', index: i, x0: Math.max(0, width - 12), x1: Math.max(0, width - 1) });
    addHit({ action: 'orch-model-row', index: i, x0: 7, x1: Math.max(7, width - 13) });
  }

  if (st.open) {
    const r = rows[st.sel];
    if (r) {
      const used = r.lastUsedAt || modelRouteLastUsed(r.model);
      const ago = used === null ? 'never' : `${_model.fmtDuration(Math.max(0, Date.now() - used))} ago`;
      lines.push('');
      lines.push(`  ${bold(C.accent('DETAIL'))}  ${C.text(ui.clean(r.model))} ${C.dim(`· ${ui.clean(r.tool)} · ${ui.clean(r.effort)}`)}`);
      lines.push(`  ${C.dim('last used')}  ${C.text(ago)}`);
      lines.push(`  ${C.dim('why')}        ${C.text(ui.truncate(modelRouteRationale(r), Math.max(16, width - 14)))}`);
      const pins = modelRoutePins(cfg, r.model);
      if (pins.length) lines.push(`  ${C.dim('pinned to')}  ${C.green(pins.join(', '))}`);
      if ((cfg.disabledModels || []).includes(r.model)) lines.push(`  ${C.red('disabled · enable before pinning')}`);
    }
  }
  if (all.length > rows.length) lines.push(C.dim(`  ${rows.length} of ${all.length} tuples shown`));
  return { lines: lines.map((l) => ui.clip(l, width)), hits };
}


function modelRouteCycle(list, value, dir = 1) {
  const i = list.indexOf(value);
  return list[(i + dir + list.length) % Math.max(1, list.length)];
}


function modelRoutePin(st, cfg) {
  const row = st.rows[st.sel];
  if (!row) return;
  const target = modelRouteTargets()[st.targetIndex] || modelRouteTargets()[0];
  if ((cfg.disabledModels || []).includes(row.model)) {
    st.error = `${row.model} is disabled; enable it before pinning`;
    st.notice = null;
    return;
  }
  try {
    if (target.scope === 'tier') {
      cfg.models[target.key] = row.model;
    } else {
      if (!cfg.taskKinds[target.key]) cfg.taskKinds[target.key] = { tool: '', model: '', fallbacks: [], effort: '' };
      cfg.taskKinds[target.key].model = row.model;
    }
    config.saveConfig(cfg);
    st.notice = `pinned ${row.model} to ${target.label}`;
    st.error = null;
  } catch (e) {
    st.error = (e && e.message) || String(e);
  }
}


function modelRouteDisable(st, cfg) {
  const row = st.rows[st.sel];
  if (!row) return;
  const on = (cfg.disabledModels || []).includes(row.model);
  cfg.disabledModels = on
    ? (cfg.disabledModels || []).filter((m) => m !== row.model)
    : [...(cfg.disabledModels || []), row.model];
  try {
    config.saveConfig(cfg);
    st.notice = `${on ? 'enabled' : 'disabled'} ${row.model}`;
    st.error = null;
  } catch (e) {
    st.error = (e && e.message) || String(e);
  }
}


// Keys for the models tab. `esc` closes the detail before the whole tab.
function modelRouteKey(st, key, cfg) {
  st.rows = modelRouteVisible(st, cfg);
  const rows = st.rows;
  const n = rows.length;
  if (n && st.sel >= n) st.sel = n - 1;
  if (st.sel < 0) st.sel = 0;
  if (st.open && (key === '\x1b' || key === 'q')) { st.open = false; return null; }
  if (key === '\x1b' || key === '\x03' || key === 'q') return { cancel: true };
  if (key === '\x1b[A' || key === 'k') {
    if (n) st.sel = (st.sel - 1 + n) % n;
    return null;
  }
  if (key === '\x1b[B' || key === 'j') {
    if (n) st.sel = (st.sel + 1) % n;
    return null;
  }
  if (key === '\x1b[D' || key === 'h') {
    st.targetIndex = (st.targetIndex - 1 + modelRouteTargets().length) % modelRouteTargets().length;
    return null;
  }
  if (key === '\x1b[C' || key === 'l') {
    st.targetIndex = (st.targetIndex + 1) % modelRouteTargets().length;
    return null;
  }
  if (key === 'p') { modelRoutePin(st, cfg); return null; }
  if (key === 'd') { modelRouteDisable(st, cfg); return null; }
  if (key === '\r' || key === '\n') { st.open = !st.open; return null; }
  if (key === 's') {
    st.sort = MODEL_ROUTE_SORTS[(MODEL_ROUTE_SORTS.indexOf(st.sort) + 1) % MODEL_ROUTE_SORTS.length];
    return null;
  }
  if (key === 'o') { st.sortDir = st.sortDir < 0 ? 1 : -1; return null; }
  if (key === 'm') {
    st.minRuns = MODEL_ROUTE_MIN_RUNS[(MODEL_ROUTE_MIN_RUNS.indexOf(st.minRuns) + 1) % MODEL_ROUTE_MIN_RUNS.length];
    st.sel = 0;
    return null;
  }
  if (key === 't') {
    const tools = ['', ...new Set(modelRouteRows(cfg).map((r) => r.tool))];
    st.tool = modelRouteCycle(tools, st.tool);
    st.sel = 0;
    return null;
  }
  if (key === 'e') {
    const efforts = ['', ...new Set(modelRouteRows(cfg).map((r) => r.effort).filter((e) => e && e !== '?'))];
    st.effort = modelRouteCycle(efforts, st.effort);
    st.sel = 0;
    return null;
  }
  return null;
}


function orchestrateLines(stOrModel, modelOrWidth, widthOrSt = 100, hits = null, y0 = 0) {
  let st;
  let model;
  let width;
  let hitsArg;
  let y0Arg;

  if (stOrModel && Array.isArray(stOrModel.rows)) {
    model = stOrModel;
    width = typeof modelOrWidth === 'number' ? modelOrWidth : 100;
    st = widthOrSt;
    hitsArg = hits;
    y0Arg = typeof y0 === 'number' ? y0 : 0;
  } else {
    st = stOrModel;
    model = modelOrWidth;
    width = typeof widthOrSt === 'number' ? widthOrSt : 100;
    hitsArg = hits;
    y0Arg = typeof y0 === 'number' ? y0 : 0;
  }

  const localHits = [];
  const addHit = (h) => {
    localHits.push(h);
    if (hitsArg && Array.isArray(hitsArg)) {
      hitsArg.push({ ...h, y: y0Arg + h.y });
    }
  };

  const tabLabels = [
    ['tasks', '1 tasks · advisor'],
    ['analytics', '2 analytics · summary'],
    ['daemon', '3 daemon · plan'],
    ['setup', '4 setup'],
    ['models', '5 models'],
  ];
  let head = `${bold(C.title('orchestrate'))}  `;
  let x = ui.strWidth(head);
  for (const [key, label] of tabLabels) {
    const active = st.tab === key;
    const text = `[${label}]`;
    const w = ui.strWidth(text);
    if (x + w < width) {
      addHit({ action: 'orch-tab', tab: key, y: 0, x0: x, x1: x + w - 1 });
    }
    head += (active ? bold(C.cyan(text)) : C.dim(text)) + ' ';
    x += w + 1;
  }
  const closePill = '[esc close]';
  const cw = ui.strWidth(closePill);
  if (x + cw < width) {
    addHit({ action: 'orch-close', y: 0, x0: x, x1: x + cw - 1 });
    head += C.dim(closePill) + ' ';
    x += cw + 1;
  }
  const hint = 'tab/1-5 switch';
  if (x + ui.strWidth(hint) <= width) head += C.dim(hint);
  const lines = [head, ''];

  const cfg = st.setup ? st.setup.config : config.defaultConfig();
  const planDir = (st.planDirs && st.planDirs[st.planIndex]) || process.cwd();

  if (st.tab === 'setup') {
    const sub = setupLines(st.setup, width);
    return { lines: [...lines, ...sub].map((l) => ui.clip(l, width)), hits: localHits };
  }

  if (st.tab === 'daemon') {
    const sub = daemonLines(st, model, cfg, planDir, width);
    return { lines: [...lines, ...sub].map((l) => ui.clip(l, width)), hits: localHits };
  }

  if (st.tab === 'models') {
    if (!st.models) st.models = modelRouteState();
    const sub = modelRouteLines(st.models, cfg, width);
    for (const h of sub.hits) addHit(h);
    return { lines: [...lines, ...sub.lines].map((l) => ui.clip(l, width)), hits: localHits };
  }

  if (st.tab === 'analytics') {
    const barY = lines.length;
    let byBar = '';
    let bx = ui.strWidth('  by (b/←→): ');
    for (const v of analytics.VIEWS) {
      const active = v === st.by;
      const pill = `[${v}]`;
      const w = ui.strWidth(pill);
      addHit({ action: 'orch-by', by: v, y: barY, x0: bx, x1: bx + w - 1 });
      byBar += (active ? bold(C.cyan(pill)) : C.dim(pill)) + ' ';
      bx += w + 1;
    }
    bx += ui.strWidth('  window (d): ');
    let winBar = '';
    for (let i = 0; i < ORCH_WINDOWS.length; i++) {
      const wnd = ORCH_WINDOWS[i];
      const active = i === st.windowIndex;
      const pill = `[${wnd.label}]`;
      const w = ui.strWidth(pill);
      addHit({ action: 'orch-window', index: i, y: barY, x0: bx, x1: bx + w - 1 });
      winBar += (active ? bold(C.cyan(pill)) : C.dim(pill)) + ' ';
      bx += w + 1;
    }
    const refPill = '[s refresh summary]';
    const rw = ui.strWidth(refPill);
    addHit({ action: 'orch-refresh-summary', y: barY, x0: bx, x1: bx + rw - 1 });
    lines.push(`  ${C.dim('by (b/←→):')} ${byBar}  ${C.dim('window (d):')} ${winBar}  ${C.dim(refPill)}`);

    const sumData = state.readJson(advisor.summaryPath());
    if (sumData && Number.isFinite(sumData.runs)) {
      const kindCount = Object.keys(sumData.by_kind || {}).length;
      lines.push(`  ${C.dim('summary.json:')} ${C.text(`${sumData.runs} finished runs across ${kindCount} task kind${kindCount === 1 ? '' : 's'}`)}`);
    } else {
      lines.push(`  ${C.dim('summary.json:')} ${C.amber('no summary yet · press s to build from ledger')}`);
    }

    let orchCost = 0;
    let workerCost = 0;
    let orchTokens = 0;
    let workerTokens = 0;
    if (model && Array.isArray(model.rows)) {
      for (const r of model.rows) {
        const isOrch = /^(head-honcho|orchestrator|lead)$/i.test(String(r.role || ''));
        const cost = r.cost && typeof r.cost.v === 'number' ? r.cost.v : (typeof r.cost === 'number' ? r.cost : 0);
        const tokens = r.tokens && typeof r.tokens.v === 'number' ? r.tokens.v : (typeof r.tokens === 'number' ? r.tokens : 0);
        if (isOrch) {
          if (cost > 0) orchCost += cost;
          if (tokens > 0) orchTokens += tokens;
        } else {
          if (cost > 0) workerCost += cost;
          if (tokens > 0) workerTokens += tokens;
        }
      }
    }
    const useCost = (orchCost + workerCost) > 0;
    const orchVal = useCost ? orchCost : orchTokens;
    const workerVal = useCost ? workerCost : workerTokens;
    const totalVal = orchVal + workerVal;
    if (totalVal > 0) {
      const workerPct = Math.round((workerVal / totalVal) * 100);
      const orchPct = 100 - workerPct;
      const workerBlocks = Math.max(0, Math.min(10, Math.round((workerPct / 100) * 10)));
      const bar = '█'.repeat(workerBlocks) + '░'.repeat(10 - workerBlocks);
      const pctPaint = workerPct >= 80 ? C.green : (workerPct >= 60 ? C.yellow : C.red);
      lines.push(`  ${C.dim('delegation share:')} ${C.cyan(bar)} ${pctPaint(`${workerPct}% workers`)} ${C.dim('·')} ${C.text(`${orchPct}% orchestrator`)}  ${C.dim('(target ≥80% workers)')}`);
    }
    lines.push('');
    const win = ORCH_WINDOWS[st.windowIndex] || ORCH_WINDOWS[0];
    const tasksFile = path.join(planDir, 'docs', 'orchestration', 'tasks.json');
    const res = analytics.query({ days: win.days, today: win.today, by: st.by, tasksFile });
    for (const l of analytics.formatText(res).split('\n')) {
      lines.push(`  ${C.text(ui.clean(l))}`);
    }
    if (st.notice) lines.push('', bold(C.green(`  ✓ ${ui.clean(st.notice)}`)));
    if (st.error) lines.push('', C.red(`  ${ui.clean(st.error)}`));
    return { lines: lines.map((l) => ui.clip(l, width)), hits: localHits };
  }

  // Tab 1: Launch & Plan Header + Tasks & Advisor Table
  const headRows = orchestratorRows(model, cfg);
  const headRow = headRows.find((r) => r.paneId === st.headPaneId)
    || headRows.find((r) => /^(head-honcho|orchestrator)$/i.test(String(r.role || '')))
    || headRows[0]
    || null;
  const loaded = loadPlanTasks(planDir, cfg);
  const field = (k, v) => `  ${C.dim(ui.padEnd(k, 14))}${v}`;

  const headDesc = headRow
    ? `${bold(C.text(ui.clean(headRow.name)))} ${C.dim(`(${headRow.kind} · ${headRow.paneId})`)}${headRow.role === 'head-honcho' ? ` ${C.green('[head-honcho]')}` : ''}`
    : C.amber('<none>');
  const pickList = headRows.length
    ? headRows.map((r) => {
      const on = Boolean(headRow && r.paneId === headRow.paneId);
      const role = /^(head-honcho|orchestrator)$/i.test(String(r.role || '')) ? ` ${C.dim(`[${r.role}]`)}` : '';
      return `${on ? bold(C.cyan(`▸ ${ui.clean(r.name)}`)) : C.text(ui.clean(r.name))}${role}`;
    }).join(C.dim(' · '))
    : C.amber('<none>');
  lines.push(field('orchestrator', `${pickList}   ${C.dim('o cycle head worker · g assign head-honcho · N spawn worker')}`));
  if (headRow) lines.push(field('selected', headDesc));

  const counts = {
    working: loaded.rows.filter((r) => r.status === 'working').length,
    pending: loaded.rows.filter((r) => r.status === 'pending').length,
    review: loaded.rows.filter((r) => r.status === 'review').length,
    done: loaded.rows.filter((r) => r.status === 'done').length,
  };
  const planStatus = loaded.hasTasksFile
    ? `${C.green('tasks.json')} ${C.text(`(${loaded.rows.length} tasks: ${counts.working} working, ${counts.pending} pending, ${counts.review ? `${counts.review} review, ` : ''}${counts.done} done)`)}`
    : (loaded.hasPlanFile ? `${C.amber('orchestration-plan.md')} ${C.dim('(no tasks.json yet)')}` : C.dim('no plan file yet'));
  const repoIdx = st.planDirs && st.planDirs.length > 1 ? ` (${st.planIndex + 1}/${st.planDirs.length})` : '';
  lines.push(field('active plan', `${C.text(shortDir(planDir))}${C.dim(repoIdx)} · ${planStatus}   ${C.dim('p cycle repo · s summary')}`));

  lines.push(C.dim('  ' + '─'.repeat(Math.max(10, width - 4))));

  if (loaded.errors.length) {
    for (const e of loaded.errors) lines.push(C.red(`  tasks.json: ${ui.clean(e)}`));
  }

  if (loaded.hasTasksFile && loaded.rows.length > 0) {
    const selIdx = Math.max(0, Math.min(st.taskRow, loaded.rows.length - 1));
    lines.push(`  ${bold(C.accent('TASKS & ADVISOR'))}  ${C.dim('↑↓ task · ←→ tool · space effort · ↵ model · c copy · f fallbacks')}`);
    if (width < 92) {
      lines.push(C.dim(`    ${ui.padEnd('id', 8)} ${ui.padEnd('st', 7)} ${ui.padEnd('kind', 12)} ${ui.padEnd('eff', 4)} ${ui.padEnd('model', 18)} title`));
      loaded.rows.forEach((r, i) => {
        const on = i === selIdx;
        const rec = r.recommendation || {};
        const mark = on ? bold(C.cyan('  › ')) : '    ';
        const modelStr = rec.recommendedModel || (rec.requiresModelChoice ? '<choose>' : 'auto');
        const conf = String(rec.confidence || '').toLowerCase();
        const effPaint = conf === 'high' ? C.green : (conf === 'medium' ? C.yellow : C.dim);
        const effText = ui.padEnd(ui.truncate(rec.recommendedEffort || r.effort || '?', 4), 4);
        const cId = ui.padEnd(ui.truncate(r.id, 8), 8);
        const cSt = ui.padEnd(ui.truncate(r.status || '?', 7), 7);
        const cKind = ui.padEnd(ui.truncate(r.kind || '?', 12), 12);
        const cModel = ui.padEnd(ui.truncate(modelStr, 18), 18);
        const cTitle = ui.clean(r.title || '');
        const rowLine = `${mark}${C.text(cId)} ${C.text(cSt)} ${C.text(cKind)} ${effPaint(effText)} ${C.text(cModel)} ${C.text(cTitle)}`;
        const rowY = lines.length;
        lines.push(on ? bold(rowLine) : rowLine);
        addHit({ action: 'orch-task-row', index: i, y: rowY, x0: 0, x1: 33 });
        addHit({ action: 'orch-effort', index: i, y: rowY, x0: 34, x1: 38 });
        addHit({ action: 'orch-model', index: i, y: rowY, x0: 39, x1: 57 });
        addHit({ action: 'orch-task-row', index: i, y: rowY, x0: 58, x1: Math.max(58, width - 1) });
      });
    } else {
      lines.push(C.dim(`    ${ui.padEnd('id', 8)} ${ui.padEnd('st', 7)} ${ui.padEnd('kind', 12)} ${ui.padEnd('eff', 6)} ${ui.padEnd('tier', 8)} ${ui.padEnd('model', 18)} ${ui.padEnd('conf', 7)} title`));
      loaded.rows.forEach((r, i) => {
        const on = i === selIdx;
        const rec = r.recommendation || {};
        const mark = on ? bold(C.cyan('  › ')) : '    ';
        const modelStr = rec.recommendedModel || (rec.requiresModelChoice ? '<choose>' : 'auto');
        const cId = ui.padEnd(ui.truncate(r.id, 8), 8);
        const cSt = ui.padEnd(ui.truncate(r.status || '?', 7), 7);
        const cKind = ui.padEnd(ui.truncate(r.kind || '?', 12), 12);
        const cEff = ui.padEnd(ui.truncate(rec.recommendedEffort || r.effort || '?', 6), 6);
        const cTier = ui.padEnd(ui.truncate(rec.recommendedTier || '?', 8), 8);
        const cModel = ui.padEnd(ui.truncate(modelStr, 18), 18);
        const cConf = ui.padEnd(ui.truncate(rec.confidence || '?', 7), 7);
        const cTitle = ui.clean(r.title || '');
        const rowLine = `${mark}${C.text(cId)} ${C.text(cSt)} ${C.text(cKind)} ${C.text(cEff)} ${C.text(cTier)} ${C.text(cModel)} ${C.text(cConf)} ${C.text(cTitle)}`;
        const rowY = lines.length;
        lines.push(on ? bold(rowLine) : rowLine);
        addHit({ action: 'orch-task-row', index: i, y: rowY, x0: 0, x1: 33 });
        addHit({ action: 'orch-effort', index: i, y: rowY, x0: 34, x1: 40 });
        addHit({ action: 'orch-task-row', index: i, y: rowY, x0: 41, x1: 49 });
        addHit({ action: 'orch-model', index: i, y: rowY, x0: 50, x1: 68 });
        addHit({ action: 'orch-task-row', index: i, y: rowY, x0: 69, x1: Math.max(69, width - 1) });
      });
    }
    const sel = loaded.rows[selIdx];
    if (sel) {
      const fb = sel.recommendation && sel.recommendation.fallbacks && sel.recommendation.fallbacks.length ? sel.recommendation.fallbacks.join(', ') : 'none';
      lines.push(C.dim(`  title: ${ui.clean(sel.title)} · brief: ${ui.clean(sel.brief)} · fallbacks: ${ui.clean(fb)}`));
    }
  } else {
    const selIdx = Math.max(0, Math.min(st.kindRow, config.TASK_KINDS.length - 1));
    lines.push(`  ${bold(C.accent('ADVISOR MATRIX BY TASK KIND'))}  ${C.dim('(no tasks.json yet · ↑↓ kind · ←→ tool · space effort · ↵ model · f fallbacks)')}`);
    lines.push(C.dim(`    ${ui.padEnd('kind', 15)} ${ui.padEnd('tool', 9)} ${ui.padEnd('effort', 7)} ${ui.padEnd('tier', 10)} ${ui.padEnd('recommended model', 24)} ${ui.padEnd('conf', 7)} recorded`));
    config.TASK_KINDS.forEach((kind, i) => {
      const on = i === selIdx;
      const tk = (cfg.taskKinds && cfg.taskKinds[kind]) || {};
      const rec = advisor.recommend('', tk.effort || null, tk.model || null, { kind, config: cfg });
      const toolStr = tk.tool || rec.recommendedTool || cfg.defaultTool || 'auto';
      const modelStr = tk.model || rec.recommendedModel || '<unset>';
      const stat = st.setup && st.setup.modelStats && modelStr ? modelStatLine(st.setup.modelStats[modelStr]).trim() : '';
      const mark = on ? bold(C.cyan('  › ')) : '    ';
      const rowText = [
        ui.padEnd(kind, 15),
        ui.padEnd(ui.truncate(toolStr, 9), 9),
        ui.padEnd(ui.truncate(rec.recommendedEffort || '?', 7), 7),
        ui.padEnd(ui.truncate(rec.recommendedTier || '?', 10), 10),
        ui.padEnd(ui.truncate(modelStr, 24), 24),
        ui.padEnd(ui.truncate(rec.confidence || '?', 7), 7),
        stat || '-',
      ].join(' ');
      lines.push(mark + (on ? bold(C.text(rowText)) : C.text(rowText)));
    });
  }

  if (st.edit) {
    lines.push('');
    lines.push(`  ${C.gold(`editing ${st.edit.field}: `)}${C.text(st.edit.text)}${C.gold('█')}${C.dim('  ↵ save · esc cancel')}`);
  }
  if (st.notice) lines.push('', bold(C.green(`  ✓ ${ui.clean(st.notice)}`)));
  if (st.error) lines.push('', C.red(`  ${ui.clean(st.error)}`));
  return { lines: lines.map((l) => ui.clip(l, width)), hits: localHits };
}


function rebuildSummaryInPlace(st) {
  try {
    let data = summary.summarize();
    if (!data.runs && process.env.ROOSTR_LEDGER && fs.existsSync(process.env.ROOSTR_LEDGER)) {
      const ext = summary.readEntriesFromFile(process.env.ROOSTR_LEDGER);
      data = summary.summarize({ entries: ext });
    }
    summary.writeSummary(data);
    if (st.setup) st.setup.modelStats = summaryModelStats();
    st.notice = `summary rebuilt (${data.runs} runs)`;
    st.error = null;
  } catch (e) {
    st.error = (e && e.message) || String(e);
  }
}


function orchestrateKey(st, key, model = null) {
  if (st.tab === 'setup' && !st.edit) {
    if (key === '\t') {
      st.tab = ORCHESTRATE_TABS[(ORCHESTRATE_TABS.indexOf(st.tab) + 1) % ORCHESTRATE_TABS.length];
      return null;
    }
    if (key === '1' && !st.setup.edit) { st.tab = 'tasks'; return null; }
    if (key === '2' && !st.setup.edit) { st.tab = 'analytics'; return null; }
    if (key === '5' && !st.setup.edit) { st.tab = 'models'; return null; }
    const r = setupKey(st.setup, key);
    if (r && r.cancel) return { cancel: true };
    if (r && r.save) return { saveSetup: true };
    return null;
  }

  if (st.edit) {
    const e = _render.editChunk(key);
    if (e.action === 'save') {
      const v = String(st.edit.text).trim();
      try {
        if (st.edit.target === 'task-file') {
          if (st.edit.field === 'model') saveTaskOverride(st.edit.tasksFile, st.edit.taskId, { model: v });
          else if (st.edit.field === 'fallbacks') {
            const list = v.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 5);
            saveTaskOverride(st.edit.tasksFile, st.edit.taskId, { fallbacks: list });
          }
          st.notice = `saved ${st.edit.taskId} to tasks.json`;
        } else if (st.edit.target === 'kind-config') {
          const kind = st.edit.kind;
          const c = st.setup.config;
          if (!c.taskKinds[kind]) c.taskKinds[kind] = { tool: '', model: '', fallbacks: [], effort: '' };
          if (st.edit.field === 'model') c.taskKinds[kind].model = v;
          else if (st.edit.field === 'fallbacks') {
            c.taskKinds[kind].fallbacks = v.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 5);
          }
          config.saveConfig(c);
          st.notice = `saved task kind ${kind}`;
        }
        st.error = null;
      } catch (err) {
        st.error = (err && err.message) || String(err);
      }
      st.edit = null;
    } else if (e.action === 'cancel') {
      st.edit = null;
    } else if (e.action === 'backspace') {
      st.edit.text = Array.from(st.edit.text).slice(0, -1).join('');
    } else if (e.action !== 'ignore') {
      st.edit.text += e.text;
    }
    return null;
  }

  if (st.tab === 'models') {
    const cfg = st.setup ? st.setup.config : config.defaultConfig();
    if (!st.models) st.models = modelRouteState();
    if (key === '\t') {
      st.tab = ORCHESTRATE_TABS[(ORCHESTRATE_TABS.indexOf(st.tab) + 1) % ORCHESTRATE_TABS.length];
      st.notice = null;
      st.error = null;
      return null;
    }
    const digit = { 1: 'tasks', 2: 'analytics', 3: 'daemon', 4: 'setup', 5: 'models', S: 'setup' }[key];
    if (digit) {
      st.tab = digit;
      st.notice = null;
      st.error = null;
      return null;
    }
    const r = modelRouteKey(st.models, key, cfg);
    if (r && r.cancel) return r;
    return null;
  }

  if (key === '\x1b' || key === '\x03' || key === 'q') return { cancel: true };
  if (key === '\t') {
    st.tab = ORCHESTRATE_TABS[(ORCHESTRATE_TABS.indexOf(st.tab) + 1) % ORCHESTRATE_TABS.length];
    st.notice = null;
    st.error = null;
    return null;
  }
  if (key === '1') { st.tab = 'tasks'; return null; }
  if (key === '2') { st.tab = 'analytics'; return null; }
  if (key === '3') { st.tab = 'daemon'; return null; }
  if (key === '4' || key === 'S') { st.tab = 'setup'; return null; }
  if (key === '5') { st.tab = 'models'; return null; }
  if (key === 's') {
    rebuildSummaryInPlace(st);
    return null;
  }

  if (st.tab === 'daemon') return null;

  if (st.tab === 'analytics') {
    if (key === 'b' || key === '\x1b[C' || key === 'l') {
      st.by = cycleValue(analytics.VIEWS, st.by);
    } else if (key === '\x1b[D' || key === 'h') {
      st.by = analytics.VIEWS[(analytics.VIEWS.indexOf(st.by) - 1 + analytics.VIEWS.length) % analytics.VIEWS.length];
    } else if (key === 'd') {
      st.windowIndex = (st.windowIndex + 1) % ORCH_WINDOWS.length;
    }
    return null;
  }

  // Tab 1: tasks & launcher
  const cfg = st.setup ? st.setup.config : config.defaultConfig();
  const planDir = (st.planDirs && st.planDirs[st.planIndex]) || process.cwd();
  const loaded = loadPlanTasks(planDir, cfg);

  if (key === 'o') {
    const headRows = orchestratorRows(model, cfg);
    if (headRows.length) {
      const idx = headRows.findIndex((r) => r.paneId === st.headPaneId);
      const next = headRows[(idx + 1) % headRows.length];
      st.headPaneId = next.paneId;
      st.notice = `selected orchestrator worker ${next.name} (${next.paneId})`;
    }
    return null;
  }
  if (key === 'p') {
    if (st.planDirs && st.planDirs.length > 0) {
      st.planIndex = (st.planIndex + 1) % st.planDirs.length;
      st.taskRow = 0;
      const nextDir = st.planDirs[st.planIndex];
      st.notice = `bound active plan repo: ${shortDir(nextDir)}`;
      return { bindPlanDir: nextDir };
    }
    return null;
  }
  if (key === 'g') {
    return { assignOrchestrator: st.headPaneId, planDir };
  }
  if (key === 'N') {
    return { openSpawn: true };
  }

  const tools = ['', ...cfg.tools, ...cfg.customTools];
  if (loaded.hasTasksFile && loaded.rows.length > 0) {
    const n = loaded.rows.length;
    st.taskRow = Math.max(0, Math.min(st.taskRow, n - 1));
    const cur = loaded.rows[st.taskRow];
    if (key === '\x1b[A' || key === 'k') st.taskRow = (st.taskRow - 1 + n) % n;
    else if (key === '\x1b[B' || key === 'j') st.taskRow = (st.taskRow + 1) % n;
    else if (key === '\x1b[C' || key === 'l' || key === '\x1b[D' || key === 'h') {
      const dir = (key === '\x1b[D' || key === 'h') ? -1 : 1;
      const curTool = cur.tool || '';
      const nextTool = tools[(tools.indexOf(curTool) + dir + tools.length) % tools.length];
      try {
        saveTaskOverride(loaded.tasksFile, cur.id, { tool: nextTool });
        st.notice = `${cur.id} tool -> ${nextTool || 'auto'}`;
      } catch (e) {
        st.error = e.message;
      }
    } else if (key === ' ') {
      const curEff = cur.effort || '';
      const nextEff = cycleValue(KIND_EFFORTS, curEff);
      try {
        saveTaskOverride(loaded.tasksFile, cur.id, { effort: nextEff });
        st.notice = `${cur.id} effort -> ${nextEff || 'auto'}`;
      } catch (e) {
        st.error = e.message;
      }
    } else if (key === '\r' || key === '\n') {
      st.edit = { target: 'task-file', tasksFile: loaded.tasksFile, taskId: cur.id, field: 'model', text: cur.model || '' };
    } else if (key === 'c') {
      const eff = cur.effort || (cur.recommendation && cur.recommendation.recommendedEffort) || 'medium';
      const mod = cur.model || (cur.recommendation && cur.recommendation.recommendedModel) || '';
      const modelArg = mod && mod !== '<choose>' ? ` --model ${mod}` : '';
      const cmd = `roostr spawn --task "${cur.title}" --kind ${cur.kind} --effort ${eff}${modelArg}`.trim();
      _index.copyToClipboard(cmd);
      st.notice = `copied spawn command for ${cur.id}`;
      st.error = null;
    } else if (key === 'f') {
      st.edit = { target: 'task-file', tasksFile: loaded.tasksFile, taskId: cur.id, field: 'fallbacks', text: (cur.fallbacks || []).join(', ') };
    }
  } else {
    const n = config.TASK_KINDS.length;
    st.kindRow = Math.max(0, Math.min(st.kindRow, n - 1));
    const kind = config.TASK_KINDS[st.kindRow];
    if (!cfg.taskKinds[kind]) cfg.taskKinds[kind] = { tool: '', model: '', fallbacks: [], effort: '' };
    const tk = cfg.taskKinds[kind];
    if (key === '\x1b[A') st.kindRow = (st.kindRow - 1 + n) % n;
    else if (key === '\x1b[B' || key === 'j') st.kindRow = (st.kindRow + 1) % n;
    else if (key === '\x1b[C' || key === 'l' || key === '\x1b[D' || key === 'h') {
      const dir = (key === '\x1b[D' || key === 'h') ? -1 : 1;
      tk.tool = tools[(tools.indexOf(tk.tool || '') + dir + tools.length) % tools.length];
      try { config.saveConfig(cfg); st.notice = `${kind} tool -> ${tk.tool || 'auto'}`; } catch (e) { st.error = e.message; }
    } else if (key === ' ') {
      tk.effort = cycleValue(KIND_EFFORTS, tk.effort || '');
      try { config.saveConfig(cfg); st.notice = `${kind} effort -> ${tk.effort || 'auto'}`; } catch (e) { st.error = e.message; }
    } else if (key === '\r' || key === '\n') {
      st.edit = { target: 'kind-config', kind, field: 'model', text: tk.model || '' };
    } else if (key === 'c') {
      const rec = advisor.recommend('', tk.effort || null, tk.model || null, { kind, config: cfg });
      const tkEff = tk.effort || (rec && rec.recommendedEffort) || 'medium';
      const tkMod = tk.model || (rec && rec.recommendedModel) || '';
      const modelArg = tkMod && tkMod !== '<choose>' ? ` --model ${tkMod}` : '';
      const cmd = `roostr spawn --task "${kind} task" --kind ${kind} --effort ${tkEff}${modelArg}`.trim();
      _index.copyToClipboard(cmd);
      st.notice = `copied spawn command for ${kind}`;
      st.error = null;
    } else if (key === 'f') {
      st.edit = { target: 'kind-config', kind, field: 'fallbacks', text: (tk.fallbacks || []).join(', ') };
    }
  }
  return null;
}


// ------------------------------------------------------------- context menu
// Button 2 opens this menu. Every action is worker scoped; a server side
// action (approvals) does not need a worker at all.
const CONTEXT_ITEMS = [
  { key: 'o', action: 'open-viewer', label: 'Open viewer', needsSession: true },
  { key: 't', action: 'tail-log', label: 'Tail log' },
  { key: 'r', action: 'copy-resume', label: 'Copy resume', needsSession: true },
  { key: 'y', action: 'copy-id', label: 'Copy id' },
  { key: 'f', action: 'jump', label: 'Focus', needsPane: true },
  { key: 'D', action: 'detail', label: 'Detail' },
  { key: 'a', action: 'approvals', label: 'Approvals' },
  { key: 'Del', action: 'stop-group', label: 'Stop group', orchestratorOnly: true },
  { key: 'Del', action: 'stop', label: 'Stop', workerOnly: true },
  { key: 'k', action: 'kill', label: 'Kill' },
  { key: 'c', action: 'close-pane', label: 'Close pane', needsPane: true },
];

// The read half of a kill check: a record owns a pid and the exact command it
// was started with. A stale or reused pid must not be signalled on trust alone.
function canKill(row) {
  if (!row) return { ok: false, reason: 'no worker' };
  if (String(row.kind) === 't3' && row.hibernated === true) return { ok: false, reason: 'dormant t3 thread' };
  if (!Number.isFinite(row.pid)) return { ok: false, reason: 'no pid on record' };
  if (!row.command) return { ok: false, reason: 'no command on record' };
  return { ok: true };
}

// The write half, injectable for tests. A pid that is gone, or whose command
// line no longer contains the recorded command, is refused.
function verifyProcess(row, deps = {}) {
  const base = canKill(row);
  if (!base.ok) return base;
  const alive = deps.alive || ((pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  });
  const commandOf = deps.commandOf || ((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    } catch {
      try {
        return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
      } catch {
        return null;
      }
    }
  });
  if (!alive(row.pid)) return { ok: false, reason: `pid ${row.pid} is not running` };
  const command = commandOf(row.pid);
  if (!command) return { ok: false, reason: `cannot read the command of pid ${row.pid}` };
  if (!command.includes(row.command)) return { ok: false, reason: 'pid command does not match the record' };
  return { ok: true };
}

// The plan a Delete press arms. An orchestrator stops as a group: its workers
// first, then the identity itself. A worker stops alone. The message is what the
// footer shows until a second key decides.
function planStopGroup(entry) {
  if (!entry || !entry.row) return null;
  const row = entry.row;
  const isOrch = entry.depth === 0 || _model.isOrchestratorRow(row, new Set());
  if (isOrch) {
    const workers = (entry.node && Array.isArray(entry.node.children)) ? entry.node.children.slice() : [];
    const name = row.name || (entry.node && entry.node.name) || row.paneId;
    return {
      kind: 'orchestrator',
      orchestrator: row,
      workers,
      message: `stop jefa 🐓 ${name} 🐓 and ${workers.length} worker${workers.length === 1 ? '' : 's'}? y confirm · n cancel`,
    };
  }
  return {
    kind: 'worker',
    orchestrator: null,
    workers: [row],
    message: `stop ${row.name || row.paneId}? y confirm · n cancel`,
  };
}

// The write half of a group stop. Every target with a pid is verified, and only
// a verified pid gets a SIGTERM. A row without a pid is counted, never guessed.
function stopGroup(targets, deps = {}) {
  const verify = deps.verifyProcess || verifyProcess;
  const kill = deps.kill || ((pid) => process.kill(pid, 'SIGTERM'));
  let stopped = 0;
  let refused = 0;
  let noPid = 0;
  const killed = [];
  for (const row of targets || []) {
    if (!row) continue;
    if (!Number.isFinite(row.pid)) { noPid++; continue; }
    const verdict = verify(row);
    if (!verdict.ok) { refused++; continue; }
    try {
      kill(row.pid);
      stopped++;
      killed.push(row);
    } catch {
      refused++;
    }
  }
  return { stopped, refused, noPid, killed, text: `stopped ${stopped} · refused ${refused} · no pid ${noPid}` };
}

// After a stop the ephemeral workers are done and the orchestrator stays a
// permanent identity: idle, never archived.
function stoppedStates(plan, deps = {}) {
  const update = deps.update || ((id, patch) => require('../registry').updateStatus(id, patch));
  for (const w of plan.workers || []) {
    if (w && w.paneId) update(w.paneId, { state: 'done' });
  }
  if (plan.orchestrator && plan.orchestrator.paneId && plan.orchestrator.mode !== 'pane') {
    update(plan.orchestrator.paneId, { state: 'idle' });
  }
}

// The menu itself, drawn inside the frame so it never floats over the cursor.
function contextMenuLines(menu, model, width, target = null) {
  // The caller passes the tree entry's row: a menu index is tree order, which
  // can differ from the flat rows order.
  const row = target || (model && model.rows ? model.rows[menu && menu.index] : null);
  const lines = [];
  const hits = [];
  const head = row ? `${ui.clean(row.name)} ${C.dim(`· ${row.paneId}`)}` : C.dim('no worker');
  lines.push(`${bold(C.cyan('menu'))}  ${head}`);
  const killState = canKill(row);
  const isOrch = Boolean(row) && _model.isOrchestratorRow(row, new Set());
  for (const item of CONTEXT_ITEMS) {
    if (item.orchestratorOnly && !isOrch) continue;
    if (item.workerOnly && isOrch) continue;
    let disabled = null;
    if (item.action === 'kill' && !killState.ok) disabled = killState.reason;
    else if (item.needsSession && !(row && row.session)) disabled = 'no session to resume';
    else if (item.needsPane && !(row && row.mode === 'pane')) disabled = 'not a Herdr pane';
    else if (item.action === 'close-pane' && model && model.herdrOnline === false) disabled = 'Herdr is offline';
    const text = `[${item.key}] ${item.label}${disabled ? ` · ${disabled}` : ''}`;
    const y = lines.length;
    lines.push(disabled ? C.dim(`  ${text}`) : `  ${C.text(text)}`);
    hits.push({ action: `ctx:${item.action}`, index: menu && menu.index, y, x0: 0, x1: Math.max(0, width - 1), disabled: Boolean(disabled), text: disabled || item.label });
  }
  lines.push(C.dim('  esc close'));
  return { lines, hits };
}


// ---------------------------------------------------------------- approvals
// The `[A approvals]` tab. It reads the shared approvals queue the orchestrator
// writes (src/approvals.js, owned by the approvals package) straight from the
// state dir, so the board stays self-contained and does not require that module
// to be present. `routine` approvals can be decided from the local TUI; a
// `big-decision` approval needs the web passkey and is refused here.

// The engine's own resolution: ROOSTR_APPROVALS / CREW_BOARD_APPROVALS, then
// the state dir. ROOSTR_APPROVALS_FILE is honoured when set (older tests and
// callers point at a fixture that way).
function approvalsFile(opts = {}) {
  if (opts && opts.file) return opts.file;
  if (process.env.ROOSTR_APPROVALS_FILE) return process.env.ROOSTR_APPROVALS_FILE;
  try {
    return require('../approvals').approvalsFile(opts.options || {});
  } catch {
    return path.join(state.stateDir(), 'approvals.json');
  }
}

function loadApprovals(file = approvalsFile()) {
  const data = state.readJson(file);
  return (data && Array.isArray(data.approvals)) ? data.approvals : [];
}

// Pending first (oldest first, so the queue is FIFO), then decided items. The
// cursor also walks the suggestion section appended below the queue.
function approvalState(list, opts = {}) {
  const explicit = (opts && opts.file) || process.env.ROOSTR_APPROVALS_FILE || null;
  const file = explicit || approvalsFile(opts);
  const options = explicit
    ? (path.basename(file) === 'approvals.json'
      ? { dir: path.dirname(file) }
      : { env: { ...process.env, ROOSTR_APPROVALS: file, ROOSTR_STATE_DIR: path.dirname(file) } })
    : {};
  let loaded = list;
  if (!Array.isArray(loaded)) {
    try {
      const mod = require('../approvals');
      mod.expireStaleApprovals(Date.now(), options);
      loaded = mod.loadApprovals(options);
    } catch {
      loaded = loadApprovals(file);
    }
  }
  const items = (Array.isArray(loaded) ? loaded.slice() : []);
  items.sort((a, b) => {
    const pa = a && a.status === 'pending' ? 0 : 1;
    const pb = b && b.status === 'pending' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return String(a && a.requestedAt || '').localeCompare(String(b && b.requestedAt || ''));
  });
  let suggestions = [];
  try {
    suggestions = require('../approval-suggestions').list(options);
  } catch {
    suggestions = [];
  }
  return { items, suggestions, sel: 0, status: null, file, options };
}

// Accept or ignore the suggestion at the cursor. Same options as the reader.
function approvalSuggestionAction(st, kind, match) {
  if (!match) return { ok: false, reason: 'suggestion not found' };
  const options = (st && st.options) || { dir: path.dirname((st && st.file) || approvalsFile()) };
  try {
    const mod = require('../approval-suggestions');
    if (kind === 'accept') return { ok: true, rule: mod.accept(match, options) };
    return { ok: true, match: mod.ignoreMatch(match, options) };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function approvalLines(st, width, now = Date.now()) {
  const lines = [];
  const hits = [];
  const items = (st && st.items) || [];
  const suggestions = (st && st.suggestions) || [];
  const total = items.length + suggestions.length;
  const sel = Math.max(0, Math.min(st && st.sel || 0, Math.max(0, total - 1)));
  lines.push(bold(C.cyan('Approvals')) + C.dim('  a approve · x deny · r reload · esc close'));
  if (st && st.status) lines.push(C.amber(`  ${ui.clean(st.status)}`));
  if (!items.length) {
    lines.push(C.dim('  no approvals waiting'));
  }
  for (let i = 0; i < items.length; i++) {
    const a = items[i] || {};
    const pending = a.status === 'pending';
    const tag = pending ? C.amber('pending') : (a.status === 'approved' ? C.green(String(a.status)) : C.red(String(a.status)));
    const risk = a.riskClass === 'big-decision' ? C.red(' big-decision') : C.dim(' routine');
    const agent = ui.clean(String(a.agentId || '?'));
    const action = ui.clean(String(a.action || ''));
    const text = `${tag}${risk} ${agent} ${C.dim('·')} ${action}`;
    const line = i === sel ? bold(C.cyan(`▶ ${text}`)) : `  ${text}`;
    lines.push(line);
    hits.push({ action: 'approval-row', index: i, y: lines.length - 1, x0: 0, x1: Math.max(0, width - 1) });
    const cmd = Array.isArray(a.command) ? a.command.join(' ') : (a.command ? String(a.command) : '');
    if (cmd) lines.push(`     ${C.dim(ui.clean(cmd))}`);
    const summary = a.context && a.context.summary ? String(a.context.summary) : '';
    if (summary) lines.push(`     ${C.dim(ui.clean(summary))}`);
    const age = a.requestedAt ? `${_model.fmtDuration(now - Date.parse(a.requestedAt))} ago` : '';
    const who = a.decidedBy ? `by ${a.decidedBy} ` : '';
    if (!pending && (age || who)) lines.push(`     ${C.dim(who + age)}`);
  }

  lines.push('');
  lines.push(bold(C.cyan('Suggested allows')) + C.dim('  a accept · x ignore'));
  if (!suggestions.length) {
    lines.push(C.dim('  nothing to suggest yet'));
    return { lines, hits };
  }
  for (let j = 0; j < suggestions.length; j++) {
    const s = suggestions[j] || {};
    const index = items.length + j;
    const pct = `${Math.round((Number(s.confidence) || 0) * 100)}%`;
    const count = `${s.approvals} approval${s.approvals === 1 ? '' : 's'}${s.denials ? `, ${s.denials} denial${s.denials === 1 ? '' : 's'}` : ''}`;
    const text = `${ui.clean(String(s.match || ''))} ${C.dim(`(${count} · confidence ${pct})`)}`;
    const line = index === sel ? bold(C.cyan(`▶ ${text}`)) : `  ${text}`;
    lines.push(line);
    hits.push({ action: 'suggestion-row', index, y: lines.length - 1, x0: 0, x1: Math.max(0, width - 1) });
    if (s.denylisted) lines.push(`     ${C.dim('denylisted: accept opts the rule in')}`);
  }
  return { lines, hits };
}

// Decide a pending approval in place. Only `routine` items may be decided from
// the local TUI (no passkey); `big-decision` must go through the web UI.
function approvalAction(st, id, decision, opts = {}) {
  if (decision !== 'approved' && decision !== 'denied') return { ok: false, reason: 'decision must be approved or denied' };
  if (!id) return { ok: false, reason: 'approval not found' };
  // Route through the engine so the decision log, hibernated-worker resume and
  // T3 thread reply all happen exactly as they do on the Web path.
  const approvals = require('../approvals');
  const options = (st && st.options) || (st && st.file
    ? (path.basename(st.file) === 'approvals.json'
      ? { dir: path.dirname(st.file) }
      : { env: { ...process.env, ROOSTR_APPROVALS: st.file, ROOSTR_STATE_DIR: path.dirname(st.file) } })
    : {});
  const item = approvals.getApproval(id, options);
  if (!item) return { ok: false, reason: 'approval not found' };
  if (item.status !== 'pending') return { ok: false, reason: `already ${item.status}` };
  if (item.riskClass !== 'routine') return { ok: false, reason: 'big-decision approvals need the web passkey' };
  try {
    const decided = approvals.decideApproval({
      id,
      decision,
      actor: opts.actor || 'local-tui',
      authType: 'passkey',
      actorAuth: 'cli-passkey',
      note: opts.note || 'Decided in the local board TUI',
      options,
    });
    return { ok: true, item: decided };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}


// ---------------------------------------------------------------- spawn drawer
// The `[S spawn]` drawer. It picks the (tool, model, effort, host) for a
// detached headless worker, seeded from the advisor's empirical recommendation
// for the selected pending task (docs/orchestration/tasks.json) or an inline
// prompt. Launching runs through src/runner.js exactly like `roostr run`.

const SPAWN_DIRECT_TOOLS = ['opencode', 'claude', 'kilo', 'agy'];
const SPAWN_TOOLS = [...SPAWN_DIRECT_TOOLS, 't3'];
const SPAWN_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const SPAWN_HOSTS = ['ovh', 'mac'];
const SPAWN_FIELDS = ['tool', 'model', 'effort', 'host'];
const SPAWN_T3_FIELDS = ['tool', 'provider', 'model', 'effort', 'host'];
const T3_PROBE_TIMEOUT_MS = 500;
const T3_CACHE_TTL_MS = 30 * 1000;
// The provider option that carries effort. antigravity puts effort in the slug.
const T3_EFFORT_OPTIONS = { claudeAgent: 'effort', codex: 'reasoningEffort' };

let t3Availability = null; // { at, value } or null
let t3Capabilities = null; // { at, providers } or null

function lazyRequire(specifier) {
  try {
    return require(specifier);
  } catch {
    return null;
  }
}

function t3Module(seed = {}) {
  if (seed && seed.t3 !== undefined) return seed.t3;
  return lazyRequire('../t3');
}

// The drawer opens synchronously, so availability is a short sync probe. The
// adapter's own async probe stays the authority for a run; this only decides
// whether the t3 entry is offered in the menu.
function t3IsAvailable(seed = {}) {
  if (typeof seed.t3Available === 'boolean') return seed.t3Available;
  const now = Date.now();
  if (t3Availability && now - t3Availability.at < T3_CACHE_TTL_MS) return t3Availability.value;
  const mod = t3Module(seed);
  const bin = (mod && typeof mod.resolveBin === 'function' ? mod.resolveBin(seed) : null)
    || process.env.T3_BIN_PATH || 't3';
  let value = false;
  try {
    execFileSync(bin, ['status'], { timeout: T3_PROBE_TIMEOUT_MS, stdio: 'ignore' });
    value = true;
  } catch (err) {
    value = Boolean(err && (err.killed || err.signal || err.code === 'ETIMEDOUT'));
  }
  t3Availability = { at: now, value };
  return value;
}

function resetT3AvailabilityCache() {
  t3Availability = null;
}

function resetT3CapabilitiesCache() {
  t3Capabilities = null;
}

function normalizeT3Providers(drivers) {
  return (Array.isArray(drivers) ? drivers : [])
    .filter((driver) => driver && (driver.provider || driver.driver) && Array.isArray(driver.models))
    .map((driver) => ({
      provider: String(driver.provider || driver.driver),
      models: (driver.models || []).map((model) => ({
        slug: String(model.slug),
        name: String(model.name || model.slug),
        options: Array.isArray(model.options) ? model.options : [],
      })).filter((model) => model.slug),
    }));
}

// Read the provider/model menu from the T3 manifest. This can spawn a `opencode
// models` child (up to 1.5 s), so it is only ever called behind the cache and
// never from a render frame.
function computeT3Providers(seed = {}) {
  const mod = t3Module(seed);
  if (!mod || typeof mod.capabilities !== 'function') return [];
  try {
    const caps = mod.capabilities(seed.t3Manifest ? { manifestPath: seed.t3Manifest } : {});
    return normalizeT3Providers(caps && caps.drivers);
  } catch {
    return [];
  }
}

// Provider/model menu for the drawer, cached for 30 s. A cold cache is filled
// once; a stale cache is served as-is and left for refreshT3Capabilities, so a
// redraw loop never runs a synchronous child.
function t3ProviderChoices(seed = {}) {
  if (Array.isArray(seed.t3Providers)) return normalizeT3Providers(seed.t3Providers);
  const now = Date.now();
  if (!seed.force && t3Capabilities && now - t3Capabilities.at < T3_CACHE_TTL_MS) {
    return t3Capabilities.providers;
  }
  if (!t3Capabilities || seed.force) {
    t3Capabilities = { at: now, providers: computeT3Providers(seed) };
  }
  return t3Capabilities.providers;
}

// Refresh a stale capabilities cache. The board calls this once after the spawn
// drawer closes, never on a frame.
function refreshT3Capabilities(seed = {}) {
  const now = Date.now();
  if (!seed.force && t3Capabilities && now - t3Capabilities.at < T3_CACHE_TTL_MS) {
    return t3Capabilities.providers;
  }
  t3Capabilities = { at: now, providers: computeT3Providers(seed) };
  return t3Capabilities.providers;
}

function t3EffortOptions(provider, effort) {
  const id = T3_EFFORT_OPTIONS[provider];
  if (!id || !effort) return [];
  return [`${id}=${effort}`];
}

function t3ProviderEntry(st, provider = st.t3Provider) {
  return (st.choices && Array.isArray(st.choices.t3Providers) ? st.choices.t3Providers : [])
    .find((entry) => entry && entry.provider === provider) || null;
}

function t3ProviderModels(st, provider = st.t3Provider) {
  const entry = t3ProviderEntry(st, provider);
  return entry && Array.isArray(entry.models) ? entry.models : [];
}


function spawnTaskFile(cwd = process.cwd()) {
  return tasks.taskFile(cwd);
}

// Pending work packages with their advisor recommendation, newest plan first.
function loadPendingSpawnTasks(file = spawnTaskFile()) {
  try {
    const checked = tasks.validate(tasks.load(file));
    if (checked.errors.length) return [];
    return tasks.enrich(checked).filter((t) => t && t.status === 'pending');
  } catch {
    return [];
  }
}

function spawnModelChoices(cfg) {
  const models = new Set();
  const add = (v) => { if (typeof v === 'string' && v.trim()) models.add(v.trim()); };
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  if (c.models && typeof c.models === 'object') {
    for (const tier of ['fast', 'balanced', 'reasoning']) add(c.models[tier]);
  }
  if (c.taskKinds && typeof c.taskKinds === 'object') {
    for (const kind of Object.keys(c.taskKinds)) {
      const tk = c.taskKinds[kind] || {};
      add(tk.model);
      if (Array.isArray(tk.fallbacks)) for (const f of tk.fallbacks) add(f);
    }
  }
  if (c.roles && typeof c.roles === 'object') {
    for (const role of Object.keys(c.roles)) add((c.roles[role] || {}).model);
  }
  return [...models];
}

function spawnModelsByTool(cfg) {
  const list = spawnModelChoices(cfg);
  const byTool = {};
  for (const tool of SPAWN_TOOLS) byTool[tool] = list.slice();
  return byTool;
}

function spawnModelStat(rec) {
  const stats = (rec && rec.modelStats) || {};
  const pick = (s) => (s && Number.isFinite(s.count) && s.count >= 3 ? s : null);
  return pick(stats.best) || pick(stats.configured)
    || (stats.configured && Number.isFinite(stats.configured.passRate) ? stats.configured : null)
    || (stats.best && Number.isFinite(stats.best.passRate) ? stats.best : null);
}

// Build the drawer state. `seed` may carry a task/kind/recommendation (tests),
// a config, a crew, or a taskIndex into the pending list.
function spawnState(seed = {}) {
  const cfg = seed.config || config.loadConfig().config;
  const pending = Array.isArray(seed.tasks) ? seed.tasks : loadPendingSpawnTasks(seed.tasksFile);
  let taskIndex = Number.isInteger(seed.taskIndex) ? seed.taskIndex : 0;
  if (taskIndex < 0 || taskIndex >= pending.length) taskIndex = 0;
  const picked = pending[taskIndex] || null;
  const task = seed.task != null ? String(seed.task) : (picked ? String(picked.title || '') : '');
  const kind = seed.kind || (picked && picked.kind) || (task ? advisor.detectKind(task) : 'feature');
  const explicit = seed.recommendation || (picked && picked.recommendation) || null;
  let rec = explicit;
  if (!rec && task) {
    try {
      rec = advisor.recommend(task, null, null, { kind, config: cfg, crew: seed.crew || null });
    } catch {
      rec = null;
    }
  }
  const t3Available = t3IsAvailable(seed);
  const t3Providers = t3Available ? t3ProviderChoices(seed) : [];
  const recTool = (rec && rec.recommendedTool) || null;
  let tool = seed.tool || recTool || cfg.defaultTool || SPAWN_DIRECT_TOOLS[0];
  if (tool === 't3' && !t3Available) tool = cfg.defaultTool || SPAWN_DIRECT_TOOLS[0];
  const fromT3Rec = Boolean(rec && rec.recommendedTool === 't3');
  const t3Provider = tool === 't3'
    ? (seed.t3Provider || (fromT3Rec && rec.t3Provider) || (t3Providers[0] && t3Providers[0].provider) || '')
    : (seed.t3Provider || '');
  const providerModels = tool === 't3' ? t3ProviderModels({ choices: { t3Providers } }, t3Provider) : [];
  let model;
  if (tool === 't3') {
    const wanted = seed.model || (fromT3Rec ? rec.recommendedModel : '') || '';
    model = providerModels.some((m) => m.slug === wanted) ? wanted : (providerModels[0] ? providerModels[0].slug : '');
  } else {
    model = seed.model || (rec && rec.recommendedModel) || '';
  }
  const effort = seed.effort || (rec && rec.recommendedEffort) || 'medium';
  const tools = SPAWN_DIRECT_TOOLS.slice();
  if (t3Available) tools.push('t3');
  const fieldCount = (tool === 't3' ? SPAWN_T3_FIELDS : SPAWN_FIELDS).length;
  return {
    task,
    kind,
    tool,
    t3Provider,
    model,
    effort,
    host: seed.host === 'mac' ? 'mac' : 'ovh',
    macReason: seed.macReason || '',
    t3Options: tool === 't3' ? t3EffortOptions(t3Provider, effort) : [],
    field: Number.isInteger(seed.field) ? Math.max(0, Math.min(fieldCount - 1, seed.field)) : 0,
    choices: {
      tools,
      efforts: SPAWN_EFFORTS.slice(),
      hosts: SPAWN_HOSTS.slice(),
      modelsByTool: spawnModelsByTool(cfg),
      t3Providers,
    },
    recommendation: rec,
    tasks: pending,
    taskIndex,
    status: null,
    launched: null,
  };
}

function spawnFields(st) {
  return st && st.tool === 't3' ? SPAWN_T3_FIELDS : SPAWN_FIELDS;
}

// The values a field may take, given the current tool for the model row.
function spawnValues(st, field = spawnFields(st)[st.field]) {
  const choices = st.choices || {};
  if (field === 'tool') return choices.tools || SPAWN_DIRECT_TOOLS.slice();
  if (field === 'effort') return choices.efforts || SPAWN_EFFORTS.slice();
  if (field === 'host') return choices.hosts || SPAWN_HOSTS.slice();
  if (field === 'provider') {
    return (choices.t3Providers || []).map((entry) => entry.provider);
  }
  if (field === 'model') {
    if (st.tool === 't3') return t3ProviderModels(st).map((m) => m.slug);
    const byTool = choices.modelsByTool || {};
    return byTool[st.tool] || [];
  }
  return [];
}

function spawnFieldLabel(st) {
  const fields = spawnFields(st);
  return fields[Math.max(0, Math.min(fields.length - 1, st.field))];
}

// Move across the active field list: Tool, Provider (t3 only), Model, Effort
// and Host.
function spawnCycleField(st, dir) {
  const n = spawnFields(st).length;
  st.field = ((st.field + dir) % n + n) % n;
  return st.field;
}

// Cycle the highlighted field's value (wrapping past its menu).
function spawnCycleValue(st, dir) {
  const field = spawnFieldLabel(st);
  const values = spawnValues(st, field);
  if (!values.length) {
    if (field === 'model') st.model = '';
    return null;
  }
  const current = field === 'provider' ? st.t3Provider : st[field];
  let i = values.indexOf(current);
  if (i === -1) i = dir > 0 ? -1 : 0;
  const next = values[((i + dir) % values.length + values.length) % values.length];
  if (field === 'provider') st.t3Provider = next;
  else st[field] = next;
  if (field === 'tool') {
    // Keep the field cursor inside the shorter direct list and give t3 a
    // provider/model pair the moment it is chosen.
    st.field = Math.min(st.field, spawnFields(st).length - 1);
    if (next === 't3') {
      st.t3Provider = st.t3Provider || ((st.choices.t3Providers || [])[0] || {}).provider || '';
      const models = t3ProviderModels(st);
      st.model = models[0] ? models[0].slug : '';
    } else {
      st.model = '';
    }
    st.t3Options = next === 't3' ? t3EffortOptions(st.t3Provider, st.effort) : [];
  }
  if (field === 'provider') {
    const models = t3ProviderModels(st);
    st.model = models[0] ? models[0].slug : '';
    st.t3Options = t3EffortOptions(next, st.effort);
  }
  if (field === 'effort' && st.tool === 't3') {
    st.t3Options = t3EffortOptions(st.t3Provider, next);
  }
  if (field === 'host' && next === 'mac' && !st.macReason) {
    st.macReason = 'operator chose mac in the board TUI';
  }
  return next;
}

// The empirical badge line, e.g. `agy / gemini-4-hydrogen-medium / medium
// [88% 1st-try pass, $0.14/pass]`.
function spawnBadge(st) {
  const rec = st.recommendation;
  if (!rec) return 'no advisor recommendation';
  const stat = spawnModelStat(rec);
  const empirical = rec.empirical || null;
  const pass = stat && Number.isFinite(stat.passRate) ? stat.passRate
    : (empirical && Number.isFinite(empirical.passRate) ? empirical.passRate : null);
  const cost = stat && Number.isFinite(stat.avgCost) ? stat.avgCost
    : (empirical && Number.isFinite(empirical.avgCost) ? empirical.avgCost : null);
  const tool = rec.recommendedTool || '?';
  const model = rec.recommendedModel || '?';
  const effort = rec.recommendedEffort || '?';
  const pinned = Boolean(rec.settings && rec.settings.model);
  return `${pinned ? '[pinned] ' : ''}${tool} / ${model} / ${effort} [${pass === null ? '?' : pass}% 1st-try pass, $${cost === null ? '?' : cost}/pass]`;
}

function spawnLines(st, width, now = Date.now()) {
  const lines = [];
  const hits = [];
  lines.push(bold(C.cyan('Spawn Worker')) + C.dim('  tab/←→ field · ↑↓/space value · enter launch · esc cancel'));
  if (st.status) lines.push(C.amber(`  ${ui.clean(String(st.status))}`));
  lines.push(`  ${C.dim('task')}    ${C.text(ui.truncate(st.task || '(inline prompt)', Math.max(8, width - 12)))}`);
  if (st.tasks && st.tasks.length) {
    const picked = st.tasks[st.taskIndex];
    lines.push(`  ${C.dim('source')}  ${C.text(picked ? `${picked.id} (${st.taskIndex + 1}/${st.tasks.length})` : '-')}`);
  }
  lines.push(`  ${C.dim('recommended')} ${C.green(spawnBadge(st))}`);
  const fields = spawnFields(st);
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const value = st[field] === '' ? '(none)' : String(st[field]);
    const marker = i === st.field ? C.cyan('▶ ') : '  ';
    const label = field.padEnd(7);
    const shown = i === st.field ? bold(C.cyan(value)) : C.text(value);
    lines.push(`${marker}${C.dim(label)} ${shown}`);
    hits.push({ action: 'spawn-field', index: i, y: lines.length - 1, x0: 0, x1: Math.max(0, width - 1) });
  }
  if (st.tool === 't3' && Array.isArray(st.t3Options) && st.t3Options.length) {
    lines.push(`  ${C.dim('options')} ${C.text(ui.clean(st.t3Options.join(' ')))}`);
  }
  if (st.host === 'mac') {
    lines.push(`  ${C.dim('macReason')} ${C.text(ui.clean(st.macReason || '(required)'))}`);
  }
  if (st.launched) {
    lines.push(C.green(`  launched ${st.launched.id} pid ${st.launched.pid}`));
  }
  return { lines, hits };
}

// Key handling for the drawer. Mirrors setupKey's small return contract:
// `{ cancel }`, `{ launch }`, or null.
function spawnKey(st, key) {
  if (st.launched) return null;
  if (key === '\x1b') return { cancel: true };
  if (key === '\t' || key === '\x1b[C' || key === 'l') { spawnCycleField(st, 1); return null; }
  if (key === '\x1b[Z' || key === '\x1b[D' || key === 'h') { spawnCycleField(st, -1); return null; }
  if (key === '\x1b[A' || key === 'k') { spawnCycleValue(st, -1); return null; }
  if (key === '\x1b[B' || key === 'j' || key === ' ') { spawnCycleValue(st, 1); return null; }
  if (key === '\r' || key === '\n') return { launch: true };
  return null;
}

// The environment checks `roostr run` makes before a t3 thread starts: the local
// binary and its version, or the remote link's host, reachability, version and
// preflight. Returns `{ ok, text }`; on failure the drawer shows the text and
// no registry row is created.
async function t3LaunchPreflight(opts, deps = {}) {
  const t3 = deps.t3 || lazyRequire('../t3');
  if (!t3) return { ok: false, text: 't3 adapter is unavailable' };
  const host = opts.placement || opts.host || 'ovh';
  if (host === 'mac') {
    const t3remote = deps.t3remote || lazyRequire('../t3remote');
    if (!t3remote) return { ok: false, text: 'remote t3 support is unavailable' };
    const remoteOptions = deps.t3RemoteOptions || {};
    const settings = t3remote.settings(remoteOptions);
    if (!settings.sshHost) {
      return { ok: false, text: 't3 remote needs sshHost (set ROOSTR_T3_REMOTE_HOST or config t3Remote.sshHost)' };
    }
    const detail = await t3remote.probeDetail({ ...remoteOptions, t3Remote: settings });
    if (!detail.online) {
      return { ok: false, text: `mac offline${detail.stderr ? `: ${detail.stderr}` : ''}` };
    }
    const remote = await t3remote.preflight({ ...remoteOptions, t3Remote: settings });
    if (!remote.ok) return { ok: false, text: `remote t3: ${remote.stderr || 'preflight failed'}` };
    const sup = await t3.supported({ t3Version: remote.stdout });
    if (!sup.ok) {
      return { ok: false, text: `remote t3 ${sup.version} is older than the supported ${sup.min}; run t3 update on the Mac` };
    }
    return { ok: true, text: '' };
  }
  const localOptions = deps.t3Options || {};
  if (!(await t3.isAvailable(localOptions))) {
    return { ok: false, text: 't3 is not available (install T3 Code or set T3_BIN_PATH)' };
  }
  const sup = await t3.supported(localOptions);
  if (!sup.ok) {
    return { ok: false, text: `t3 ${sup.version} is older than the supported ${sup.min}; run t3 update` };
  }
  return { ok: true, text: '' };
}

function preflightFor(st, opts, deps = {}) {
  if (typeof deps.preflight === 'function') return deps.preflight(st, opts);
  // A caller that injects its own runner is the seam for tests and embedders
  // that own the environment, so do not probe the local t3 for them.
  if (typeof deps.spawnHeadless === 'function') return { ok: true, text: '' };
  return t3LaunchPreflight(opts, deps);
}

// Launch a detached headless worker for the current pick. A t3 pick is
// preflighted first, exactly like `roostr run`, so a bad link or an old binary
// fails in the drawer instead of leaving a healthy-looking row.
async function spawnLaunch(st, deps = {}) {
  const kind = st.tool || 'opencode';
  const ledgerMod = deps.ledger || ledger;
  const runId = typeof ledgerMod.newRunId === 'function' ? ledgerMod.newRunId() : ledger.newRunId();
  const at = new Date().toISOString();
  const opts = {
    runId,
    kind,
    task: st.task,
    model: st.model || null,
    effort: st.effort || null,
    owner: st.owner || null,
    parentId: st.parentId || (!st.owner && process.env.T3CODE_THREAD_ID ? `t3:thread:${process.env.T3CODE_THREAD_ID}` : null),
    host: st.host,
    placement: st.host,
    placementReason: st.host === 'mac' ? (st.macReason || 'operator chose mac in the board TUI') : null,
    cwd: st.cwd || process.cwd(),
  };
  if (kind === 't3') {
    opts.t3Provider = st.t3Provider || null;
    opts.t3Options = st.t3Options || t3EffortOptions(st.t3Provider, st.effort);
    const pre = await preflightFor(st, opts, deps);
    if (pre && pre.ok === false) {
      st.status = pre.text;
      return { ok: false, error: pre.text };
    }
  }
  const run = deps.spawnHeadless || ((deps.runner || require('../runner')).spawnHeadless);
  let result;
  try {
    result = await run(opts, deps.runnerDeps || {});
  } catch (e) {
    st.status = `launch failed: ${(e && e.message ? e.message : String(e)).split('\n')[0]}`;
    return { ok: false, error: st.status };
  }
  if (!result || result.error) {
    st.status = `launch failed: ${(result && result.error) || 'unknown error'}`;
    return { ok: false, error: st.status };
  }
  // The worker is already running: report a lost row without failing the launch.
  let rowError = null;
  try {
    const record = ledgerMod && (ledgerMod.recordSpawn || ledgerMod.spawn);
    if (typeof record !== 'function') throw new Error('ledger unavailable');
    record({
      runId,
      at,
      paneId: result.id,
      // The ledger never stores a prompt: the id names the row, and the text
      // is only classified.
      task: result.id,
      describe: st.task,
      role: 'worker',
      kind: st.kind || null,
      tool: kind,
      model: opts.model,
      effort: opts.effort,
      t3Options: opts.t3Options,
    }, deps.ledgerFile);
  } catch (e) {
    rowError = e && e.message ? e.message : String(e);
    (deps.stderr || process.stderr).write(`roostr board: spawn row not written for ${result.id}: ${rowError}\n`);
  }
  st.launched = { id: result.id, pid: result.pid, runId };
  st.status = rowError
    ? `launched ${result.id} (spawn row not written: ${rowError})`
    : `launched ${result.id}`;
  return { ok: true, result, runId };
}


// --------------------------------------------------------------- skills drawer
// The `[K skills]` drawer: the review queue and the library, with the same
// actions as the Web view except import. Verify in the local TUI records
// actor `local-tui`; the Web path is the passkey one.

function skillState(seed = {}) {
  const lib = seed.library || require('../skill-library').defaultLibrary;
  return {
    library: lib,
    sel: 0,
    marked: new Set(),
    detail: null,
    status: null,
    tasks: seed.tasks || lib.pendingTasks(),
    taskIndex: 0,
    items: [],
  };
}

function refreshSkillState(st) {
  const lib = st.library;
  const used = lib.usedBy();
  st.items = lib.list().map((s) => ({
    name: s.name,
    state: s.state,
    source: s.source,
    trusted: Boolean(s.trustedSource),
    latestHash: s.latest ? s.latest.hash : null,
    latestState: s.latest ? s.latest.state : null,
    activePath: s.active ? s.active.path : null,
    latestPath: s.latest ? s.latest.path : null,
    usedBy: used[s.name] || [],
  }));
  if (st.sel >= st.items.length) st.sel = Math.max(0, st.items.length - 1);
  for (const name of [...st.marked]) if (!st.items.some((i) => i.name === name)) st.marked.delete(name);
  return st;
}

function skillLines(st, width) {
  const lines = [];
  const hits = [];
  lines.push(bold(C.cyan('Skills Library')) + C.dim('  space tick · v verify · a all pending · d disable · x diff · c copy · t task · b attach · p dry-run · u trust · r refresh · esc close'));
  if (st.status) lines.push(C.amber(`  ${ui.clean(String(st.status))}`));
  const task = st.tasks[st.taskIndex];
  lines.push(`  ${C.dim('attach task')} ${C.text(task ? `${task.id} (${st.taskIndex + 1}/${st.tasks.length})` : 'none pending')}`);
  if (!st.items.length) lines.push(C.dim('  the library is empty'));
  const shown = st.items;
  for (let i = 0; i < shown.length; i += 1) {
    const item = shown[i];
    const cursor = i === st.sel ? C.cyan('▶ ') : '  ';
    const tick = st.marked.has(item.name) ? '[x] ' : '[ ] ';
    const statePaint = item.state === 'verified' ? C.green : item.state === 'disabled' ? C.dim : C.amber;
    const hash = item.latestHash ? item.latestHash.slice(0, 8) : '-';
    const trusted = item.trusted ? C.cyan(' trusted') : '';
    const used = item.usedBy.length ? C.dim(` used:${item.usedBy.slice(0, 2).join(',')}`) : '';
    lines.push(`${cursor}${C.dim(tick)}${statePaint(item.state.padEnd(10))} ${C.text(item.name)} ${C.dim(hash)}${trusted}${used}`);
    hits.push({ action: 'skill-row', index: i, y: lines.length - 1, x0: 0, x1: Math.max(0, width - 1) });
  }
  if (st.detail) {
    lines.push(C.dim('─ diff against the previous revision'));
    for (const line of st.detail.lines.slice(0, 18)) {
      const painted = line.startsWith('+') ? C.green(line) : line.startsWith('-') ? C.red(line) : C.text(line);
      lines.push(ui.clip(`  ${painted}`, width));
    }
  }
  return { lines, hits };
}

// The next verify target: every ticked pending skill, else the selected one.
function skillTargets(st, allPending = false) {
  if (allPending) {
    return st.items
      .filter((i) => i.latestState === 'unverified' && i.state !== 'disabled')
      .map((i) => ({ name: i.name, hash: i.latestHash }));
  }
  if (st.marked.size) {
    return st.items
      .filter((i) => st.marked.has(i.name) && i.latestState === 'unverified')
      .map((i) => ({ name: i.name, hash: i.latestHash }));
  }
  const item = st.items[st.sel];
  return item && item.latestState === 'unverified' ? [{ name: item.name, hash: item.latestHash }] : [];
}

function skillKey(st, key, deps = {}) {
  if (key === '\x1b' || key === 'q' || key === 'K') return { close: true };
  if (key === '\x1b[A' || key === 'k') { st.sel = Math.max(0, st.sel - 1); st.detail = null; return null; }
  if (key === '\x1b[B' || key === 'j') { st.sel = Math.min(Math.max(0, st.items.length - 1), st.sel + 1); st.detail = null; return null; }
  if (key === 'r') { refreshSkillState(st); return null; }
  if (key === ' ' && st.items[st.sel]) {
    const name = st.items[st.sel].name;
    if (st.marked.has(name)) st.marked.delete(name); else st.marked.add(name);
    return null;
  }
  if (key === 't' && st.tasks.length) { st.taskIndex = (st.taskIndex + 1) % st.tasks.length; return null; }
  if (key === 'v' || key === 'a') {
    const targets = skillTargets(st, key === 'a');
    if (!targets.length) { st.status = 'nothing pending to verify'; return null; }
    const r = st.library.verifyBulk(targets.map((t) => t.name), { actor: deps.actor || 'local-tui', note: 'verified in local TUI' });
    st.status = `${r.verified.length} verified${r.errors.length ? `, ${r.errors.length} failed` : ''}`;
    st.marked.clear();
    refreshSkillState(st);
    return null;
  }
  const item = st.items[st.sel];
  if (!item) return null;
  if (key === 'd') {
    try {
      if (item.state === 'disabled') st.library.enable(item.name);
      else st.library.disable(item.name);
      st.status = `${item.name} ${item.state === 'disabled' ? 'enabled' : 'disabled'}`;
    } catch (e) { st.status = e.message; }
    refreshSkillState(st);
    return null;
  }
  if (key === 'x' || key === '\r' || key === '\n') {
    if (st.detail && st.detail.name === item.name) { st.detail = null; return null; }
    try {
      st.detail = { name: item.name, lines: st.library.diff(item.name, item.latestHash).split('\n') };
    } catch (e) { st.status = e.message; }
    return null;
  }
  if (key === 'c') {
    const target = item.activePath || item.latestPath;
    if (!target) { st.status = 'no revision to copy'; return null; }
    if (deps.copy) deps.copy(target);
    st.status = `copied ${target}`;
    return null;
  }
  if (key === 'b') {
    const task = st.tasks[st.taskIndex];
    if (!task) { st.status = 'no pending task'; return null; }
    try {
      st.library.attach(item.name, task.id, { allowUnverified: item.latestState !== 'verified' });
      st.status = `attached ${item.name} to ${task.id}`;
    } catch (e) { st.status = e.message; }
    refreshSkillState(st);
    return null;
  }
  if (key === 'p') {
    const task = st.tasks[st.taskIndex];
    if (!task) { st.status = 'no pending task'; return null; }
    try {
      const out = st.library.dryRun(task.id);
      st.status = `${out.lines.join(' | ') || 'no skills attached'}${out.unverified.length ? ` (unverified: ${out.unverified.join(', ')})` : ''}`;
    } catch (e) { st.status = e.message; }
    return null;
  }
  if (key === 'u') {
    try { st.library.trust(item.source); st.status = `trusted ${item.source}`; }
    catch (e) { st.status = e.message; }
    refreshSkillState(st);
    return null;
  }
  return null;
}


Object.assign(module.exports, { AGENT_COLOUR, CONTEXT_ITEMS, EIGHTHS, EFFORT_BY_TIER, GRILL_MODES, KIND_EFFORTS, LOG_KINDS, MODEL_COLUMNS, MODEL_GAP, MODEL_LIMIT, MODEL_NAME_MAX, MODEL_ROUTE_MIN_RUNS, MODEL_ROUTE_SORTS, ORCHESTRATE_TABS, ORCH_WINDOWS, ROLE_EFFORTS, SETUP_ROWS, SPAWN_DIRECT_TOOLS, SPAWN_EFFORTS, SPAWN_FIELDS, SPAWN_HOSTS, SPAWN_T3_FIELDS, SPAWN_TOOLS, TASK_KIND_ROWS, agentPaint, apportion, approvalAction, approvalLines, approvalState, approvalSuggestionAction, approvalsFile, backupAgo, backupLines, canKill, cloneConfig, collectModels, configRouteRows, contextMenuLines, cycleValue, daemonLines, detailBox, disabledCandidates, discoverPlanDirs, findTokscale, fmtReset, headLines, helpLines, hourChart, isKnownTaskKind, loadApprovals, loadPendingSpawnTasks, loadPlanTasks, logAgo, logViewLines, modelCells, modelLayout, modelPaint, modelRouteCost, modelRouteKey, modelRouteLastUsed, modelRouteLines, modelRoutePins, modelRouteRationale, modelRouteRows, modelRouteState, modelRouteTargets, modelRouteVisible, modelShareLines, modelStatLine, modelTableLines, optionsLines, orchestrateKey, orchestrateLines, orchestrateState, paceCell, paceLine, providerOf, providers, rebuildSummaryInPlace, refreshBackups, refreshSkillState, refreshT3Capabilities, resetT3AvailabilityCache, resetT3CapabilitiesCache, resolveRepoRoot, routeNormalize, saveTaskOverride, setupApplyEdit, setupCycle, setupEnter, setupKey, setupLines, setupReady, setupSpace, setupState, shortDir, skillKey, skillLines, skillState, skillTargets, sourcesOf, spawnBadge, spawnCycleField, spawnCycleValue, spawnFieldLabel, spawnFields, spawnKey, spawnLaunch, spawnLines, spawnModelChoices, spawnModelsByTool, spawnState, spawnTaskFile, spawnValues, summaryModelStats, summaryRouteRows, t3EffortOptions, t3IsAvailable, t3LaunchPreflight, t3ProviderChoices, taskKindOf, todayLines, tokensOf, verifyProcess, workspaceRows, orchestratorDetailBox, planStopGroup, stopGroup, stoppedStates });

'use strict';
// src/board/state.js
// Part of the modular board (zero external dependencies). See src/board.js for
// the backward-compatible barrel that re-exports every symbol.


const path = require('path');
const state = require('../state');
const ui = require('../ui');
const { C, bold } = ui;

// Squares first, then circles, so up to 18 panes get a mark of their own.
// The palette avoids black, white and brown, which vanish on some themes.
const TAGS = [
  '🟦', '🟩', '🟨', '🟪', '🟧', '🟥',
  '🔵', '🟢', '🟡', '🟣', '🟠', '🔴',
  '🔷', '🔶', '🔸', '🔹',
  '🔺', '🔻',
];

// Old marks are stripped so a label written before the palette change still
// parses; they are never assigned.
const LEGACY_TAGS = ['⬜', '⬛', '⚪', '⚫', '🟫', '🟤'];

const TAG_RE = new RegExp(`^(?:${[...TAGS, ...LEGACY_TAGS].join('|')})\\s*`, 'u');

const SEP = ' · ';

const STATUS_GLYPH = { working: '●', idle: '○', blocked: '◼', done: '✓', unknown: '?' };

const STATUS_PAINT = { working: C.green, idle: C.amber, blocked: C.red, done: C.cyan, unknown: C.dim };

// A status change seen within this gap of the previous look has an exact start.
const WATCH_GAP_MS = 30 * 1000;

// "🟦 look · ship A2 + outline" -> { name: "look", task: "ship A2 + outline" }
function parseLabel(label) {
  if (typeof label !== 'string' || label.trim() === '') return { name: null, task: null };
  const clean = stripTag(ui.clean(label));
  const i = clean.indexOf(SEP);
  if (i < 0) return { name: clean || null, task: null };
  return { name: clean.slice(0, i).trim() || null, task: clean.slice(i + SEP.length).trim() || null };
}


function stripTag(label) {
  return String(label).replace(TAG_RE, '').trim();
}


function memFile() {
  return path.join(state.stateDir(), 'board.json');
}


function plainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

// ------------------------------------------------------------------ registry


function loadMemory() {
  const m = state.readJson(memFile());
  const src = plainObject(m) ? m : {};
  return {
    tags: plainObject(src.tags) ? src.tags : {},
    status: plainObject(src.status) ? src.status : {},
    prefs: plainObject(src.prefs) ? src.prefs : {},
  };
}


// `seen` only feeds exactness while this process runs, so it is not part of a
// saved status record.
function persistedStatus(status) {
  const out = {};
  for (const [id, rec] of Object.entries(status)) {
    if (!plainObject(rec)) {
      out[id] = rec;
      continue;
    }
    const { seen, ...rest } = rec;
    out[id] = rest;
  }
  return out;
}


// Several boards can share this file (one per workspace). Merge by pane
// before writing: this board's own panes (`own`) take its values, every other
// live pane keeps what is on disk, and dead panes go. Prefs take only the keys
// this board changed. The merge comes back into `mem`, so a new pane's colour
// also avoids marks other boards hold. Nothing changed means no write.
function saveMemory(mem, own = new Set(), live = null, touched = new Set()) {
  try {
    const disk = loadMemory();
    const pick = (ours, theirs) => {
      const out = {};
      for (const [k, v] of Object.entries(theirs)) if (!own.has(k) && (!live || live.has(k))) out[k] = v;
      for (const [k, v] of Object.entries(ours)) if (own.has(k) || !(k in out)) out[k] = v;
      if (live) for (const k of Object.keys(out)) if (!live.has(k)) delete out[k];
      return out;
    };
    const prefs = { ...disk.prefs };
    for (const k of touched) prefs[k] = mem.prefs[k];
    const next = { tags: pick(mem.tags, disk.tags), status: pick(mem.status, disk.status), prefs };
    // `seen` only feeds exactness while this process runs; a write per tick
    // would rewrite board.json even when nothing changed.
    const persisted = { tags: next.tags, status: persistedStatus(next.status), prefs };
    const onDisk = { tags: disk.tags, status: persistedStatus(disk.status), prefs: disk.prefs };
    Object.assign(mem, next);
    if (JSON.stringify(persisted) !== JSON.stringify(onDisk)) state.writeJson(memFile(), persisted);
  } catch (e) {
    if (process.env.CREW_BOARD_DEBUG) debugLog('saveMemory error', e.message);
    // A read only home dir costs the board its memory, not its rows.
  }
}


function hash(s) {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h;
}


function debugLog(...args) {
  if (process.env.CREW_BOARD_DEBUG) console.error('[crew-board]', ...args);
}


// A colour tag per pane id: kept for as long as the pane lives, and picked
// from the marks no live pane uses yet. If two shown panes share a mark (more
// panes than marks earlier), the later one moves to a free mark.
function assignTags(mem, ids, livePaneIds) {
  for (const id of Object.keys(mem.tags)) if (!livePaneIds.has(id)) delete mem.tags[id];
  const used = new Set(Object.values(mem.tags));
  const shown = new Set();
  for (const id of ids) {
    const t = mem.tags[id];
    if (t && TAGS.includes(t) && !(shown.has(t) && TAGS.some((x) => !used.has(x)))) {
      shown.add(t);
      continue;
    }
    const pick = TAGS.find((x) => !used.has(x)) || TAGS[hash(id) % TAGS.length];
    mem.tags[id] = pick;
    used.add(pick);
    shown.add(pick);
  }
}


// Herdr gives a status and a change counter but no timestamp, so the board
// timestamps changes itself. A start it did not watch is a lower bound.
// `event`, when Herdr's status event hook recorded one for this pane, says
// exactly when the current status began, even if no board was watching.
function trackStatus(mem, agent, now, event = null) {
  const id = agent.pane_id;
  const status = agent.agent_status || 'unknown';
  const seq = agent.state_change_seq;
  const rec = mem.status[id];
  if (!rec) {
    mem.status[id] = { status, seq, since: now, exact: false, seen: now };
  } else if (rec.status !== status || rec.seq !== seq) {
    mem.status[id] = { status, seq, since: now, exact: now - rec.seen <= WATCH_GAP_MS, seen: now };
  } else {
    rec.seen = now;
  }
  const r = mem.status[id];
  if (event && event.status === status && typeof event.at === 'number' && event.at <= now) {
    r.since = event.at;
    r.exact = true;
  }
  return r;
}

// ------------------------------------------------------------------ model


function pick(...candidates) {
  for (const [v, src] of candidates) if (v !== null && v !== undefined && v !== '') return { v, src };
  return { v: null, src: 'unknown' };
}



Object.assign(module.exports, { LEGACY_TAGS, SEP, STATUS_GLYPH, STATUS_PAINT, TAGS, TAG_RE, WATCH_GAP_MS, assignTags, debugLog, hash, loadMemory, memFile, parseLabel, persistedStatus, pick, plainObject, saveMemory, stripTag, trackStatus });

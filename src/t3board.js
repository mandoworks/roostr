'use strict';
// T3 Code board source: the operator's interactive T3 threads on the board.
//
// src/t3.js is the backend adapter that DRIVES T3 (spawns threads through
// the `t3` CLI). This module is the opposite direction and read-only: it
// reads T3's own state database (~/.t3/userdata/statev2.sqlite) plus the
// live ACP worker scopes, and returns registry-shaped entries — the exact
// shape src/board/collect.js already merges from ~/.roostr/registry.json
// and src/board/model.js turns into rows through headlessRow(). T3
// orchestrators therefore render as permanent orchestrator rows in a "t3"
// workspace group, and their ACP workers parent under them.
//
// Fail-soft by contract: a missing, locked or malformed database, a missing
// cgroup tree, or a runtime without node:sqlite yields fewer (or zero)
// entries and never throws — the Herdr board must not break because T3 is
// stopped. Set ROOSTR_T3_BOARD=0 to disable the source entirely.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOST = 't3';
// Linux sysconf(_SC_CLK_TCK) is 100 on every platform this fleet runs.
const USER_HZ = 100;

function t3Home() {
  return process.env.T3CODE_HOME || path.join(os.homedir(), '.t3');
}

function defaultDbPath() {
  return path.join(t3Home(), 'userdata', 'statev2.sqlite');
}

// The cgroup directory holding every t3code-acp-*.scope, relative to the
// cgroup root. Scopes sit one level below the agents slice (inside a
// per-agent sub-slice), so the scan walks a few levels down.
function agentsSliceRel() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  return path.join('user.slice', `user-${uid}.slice`, `user@${uid}.service`,
    'app.slice', 'app-t3code.slice', 'app-t3code-agents.slice');
}

function parsePayload(json) {
  if (typeof json !== 'string' || !json) return {};
  try {
    const p = JSON.parse(json);
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

function tsValue(v) {
  const n = typeof v === 'number' ? v : Date.parse(v || '');
  return Number.isFinite(n) ? n : 0;
}

// The board status of one T3 thread, from its newest provider session and
// its latest turn. A running turn wins; a live ("ready") session is idle
// between turns; a failed last turn with no live session stays failed so
// the tree flags it as needing attention.
function threadState(thread, session, turn) {
  if (turn && turn.status === 'running') return { state: 'working', since: turn.started_at || thread.updated_at || null };
  if (session && session.status === 'ready') return { state: 'idle', since: session.updated_at || thread.updated_at || null };
  if (turn && turn.status === 'failed') return { state: 'failed', since: turn.completed_at || thread.updated_at || null };
  return { state: 'idle', since: thread.updated_at || null };
}

// Subagent statuses are t3-internal words; map them onto board states.
function subagentState(status) {
  const s = String(status || '').toLowerCase();
  if (/run|active|working|in[_-]?progress/.test(s)) return 'working';
  if (/block|wait|approval/.test(s)) return 'blocked';
  if (/fail|error|cancel/.test(s)) return 'failed';
  if (/complete|done|success|stopped|finished/.test(s)) return 'done';
  return 'idle';
}

function readDb(dbPath) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return null;
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
  try {
    const threads = db.prepare(
      'SELECT thread_id, project_id, title, default_provider, created_at, updated_at, archived_at, deleted_at'
      + ' FROM orchestration_v2_projection_threads',
    ).all();
    const sessions = db.prepare(
      'SELECT provider_session_id, thread_id, provider, status, model, updated_at, payload_json'
      + ' FROM orchestration_v2_projection_provider_sessions',
    ).all();
    const turns = db.prepare(
      'SELECT thread_id, status, started_at, completed_at'
      + ' FROM orchestration_v2_projection_provider_turns',
    ).all();
    let subagents = [];
    try {
      subagents = db.prepare(
        'SELECT subagent_id, thread_id, parent_node_id, child_thread_id, provider, status, started_at, completed_at, updated_at'
        + ' FROM orchestration_v2_projection_subagents',
      ).all();
    } catch {
      subagents = [];
    }
    return { threads, sessions, turns, subagents };
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

// Orchestrator entries from the database, plus the per-thread context the
// ACP scope scan needs for parenting (title, state, kind, cwd).
function dbEntries(data) {
  const sessionsByThread = new Map();
  for (const s of data.sessions || []) {
    if (!s || !s.thread_id) continue;
    const cur = sessionsByThread.get(s.thread_id);
    if (!cur || tsValue(s.updated_at) > tsValue(cur.updated_at)) sessionsByThread.set(s.thread_id, s);
  }
  const turnByThread = new Map();
  for (const t of data.turns || []) {
    if (!t || !t.thread_id) continue;
    const cur = turnByThread.get(t.thread_id);
    if (!cur || tsValue(t.started_at) > tsValue(cur.started_at)) turnByThread.set(t.thread_id, t);
  }
  const threadsById = new Map();
  for (const t of data.threads || []) if (t && t.thread_id) threadsById.set(t.thread_id, t);

  const entries = [];
  const ctx = new Map(); // thread_id -> { title, state, kind, cwd }
  for (const t of data.threads || []) {
    if (!t || !t.thread_id || t.archived_at || t.deleted_at) continue;
    const session = sessionsByThread.get(t.thread_id) || null;
    const payload = session ? parsePayload(session.payload_json) : {};
    const turn = turnByThread.get(t.thread_id) || null;
    const { state, since } = threadState(t, session, turn);
    const title = typeof t.title === 'string' && t.title.trim() ? t.title.trim() : t.thread_id;
    const kind = (session && session.provider) || t.default_provider || 't3';
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : null;
    ctx.set(t.thread_id, { title, state, kind, cwd });
    entries.push({
      id: `t3:thread:${t.thread_id}`,
      name: title,
      role: 'orchestrator',
      mode: 'orchestrator',
      state,
      task: title,
      model: (typeof payload.model === 'string' && payload.model) || session?.model || null,
      kind,
      cwd,
      host: HOST,
      session: session ? session.provider_session_id : null,
      startedAt: t.created_at || null,
      lastHeartbeat: since,
      updatedAt: t.updated_at || null,
    });
  }
  for (const s of data.subagents || []) {
    if (!s || !s.subagent_id || !s.thread_id || !ctx.has(s.thread_id)) continue;
    const child = s.child_thread_id ? threadsById.get(s.child_thread_id) : null;
    const childTitle = child && typeof child.title === 'string' && child.title.trim() ? child.title.trim() : null;
    entries.push({
      id: `t3:sub:${s.subagent_id}`,
      name: childTitle || s.provider || 'subagent',
      role: 'worker',
      mode: 'headless',
      state: subagentState(s.status),
      task: childTitle,
      kind: s.provider || 't3',
      parentId: `t3:thread:${s.thread_id}`,
      host: HOST,
      startedAt: s.started_at || null,
      lastHeartbeat: s.updated_at || s.completed_at || s.started_at || null,
      updatedAt: s.updated_at || null,
    });
  }
  return { entries, ctx };
}

// ---- live ACP worker scopes -------------------------------------------------

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readEnviron(procBase, pid) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(procBase, String(pid), 'environ'));
  } catch {
    return {};
  }
  const out = {};
  for (const part of raw.toString('utf8').split('\0')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

function readCmdline(procBase, pid) {
  const raw = readText(path.join(procBase, String(pid), 'cmdline'));
  if (!raw) return [];
  return raw.split('\0').map((s) => s.trim()).filter(Boolean);
}

function bootTime(procBase) {
  const stat = readText(path.join(procBase, 'stat'));
  const m = stat ? /^btime\s+(\d+)/m.exec(stat) : null;
  return m ? Number(m[1]) : null;
}

// Process start as an ISO string, from /proc/<pid>/stat field 22 + btime.
function procStartIso(procBase, pid, btime) {
  if (!btime) return null;
  const raw = readText(path.join(procBase, String(pid), 'stat'));
  if (!raw) return null;
  const close = raw.lastIndexOf(')');
  if (close < 0) return null;
  const fields = raw.slice(close + 2).split(' ');
  const ticks = Number(fields[19]); // field 22 overall, field 3 is fields[0]
  if (!Number.isFinite(ticks)) return null;
  return new Date((btime + ticks / USER_HZ) * 1000).toISOString();
}

function findScopes(root) {
  const out = [];
  const walk = (dir, depth) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (/^t3code-acp-.+\.scope$/.test(name)) out.push(path.join(dir, name));
      else if (depth < 3 && name.endsWith('.slice')) walk(path.join(dir, name), depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

// One entry per live t3code-acp scope. The scope's agent process carries
// T3CODE_THREAD_ID in its environment — that is the thread<->worker link,
// read from /proc, never guessed. A scope whose thread is unknown (or no
// longer on the board) still lists, unparented.
function acpEntries(options, ctx) {
  const cgroupBase = options.cgroupBase || '/sys/fs/cgroup';
  const procBase = options.procBase || '/proc';
  const root = path.join(cgroupBase, agentsSliceRel());
  const scopes = findScopes(root);
  if (!scopes.length) return [];
  const btime = bootTime(procBase);
  const entries = [];
  for (const dir of scopes) {
    const base = path.basename(dir);
    const hash = base.replace(/^t3code-acp-/, '').replace(/\.scope$/, '');
    const procsText = readText(path.join(dir, 'cgroup.procs'));
    const pids = (procsText || '').split('\n').map((s) => parseInt(s, 10)).filter(Number.isInteger);
    if (!pids.length) continue;
    let memKb = null;
    const memText = readText(path.join(dir, 'memory.current'));
    if (memText !== null) {
      const bytes = parseInt(memText.trim(), 10);
      if (Number.isFinite(bytes)) memKb = Math.round(bytes / 1024);
    }
    let mainPid = null;
    let threadId = null;
    for (const pid of pids) {
      const env = readEnviron(procBase, pid);
      if (env.T3CODE_THREAD_ID) {
        mainPid = pid;
        threadId = env.T3CODE_THREAD_ID;
        break;
      }
    }
    if (mainPid === null) mainPid = pids[0];
    const cmdline = readCmdline(procBase, mainPid);
    // A tool launched through node reports cmdline "node <script> ...": the
    // script is the tool's name, not the runtime.
    let tool = cmdline.length ? path.basename(cmdline[0]) : 'acp';
    if ((tool === 'node' || tool === 'nodejs') && cmdline[1]) tool = path.basename(cmdline[1]);
    const parent = threadId ? ctx.get(threadId) : null;
    let cwd = null;
    try {
      cwd = fs.readlinkSync(path.join(procBase, String(mainPid), 'cwd'));
    } catch {
      cwd = parent ? parent.cwd : null;
    }
    const startedAt = procStartIso(procBase, mainPid, btime);
    entries.push({
      id: `t3:acp:${hash}`,
      name: tool,
      role: 'worker',
      mode: 'headless',
      state: parent && parent.state === 'working' ? 'working' : 'idle',
      task: parent ? parent.title : (cmdline.join(' ') || null),
      kind: parent ? parent.kind : tool,
      parentId: parent ? `t3:thread:${threadId}` : null,
      cwd,
      host: HOST,
      pid: mainPid,
      command: cmdline.join(' ') || null,
      rssKb: memKb,
      startedAt,
      lastHeartbeat: startedAt,
      updatedAt: startedAt,
    });
  }
  return entries;
}

// All T3 board entries: orchestrators + subagents from the state database,
// then the live ACP scopes. Any failure narrows the result, never throws.
function snapshot(options = {}) {
  if (process.env.ROOSTR_T3_BOARD === '0' && options.force !== true) return [];
  const entries = [];
  let ctx = new Map();
  const dbPath = options.dbPath || process.env.ROOSTR_T3_DB || defaultDbPath();
  try {
    if (fs.existsSync(dbPath)) {
      const data = readDb(dbPath);
      if (data) {
        const built = dbEntries(data);
        entries.push(...built.entries);
        ctx = built.ctx;
      }
    }
  } catch {
    // A broken T3 database must not cost the board its other sources.
  }
  try {
    entries.push(...acpEntries(options, ctx));
  } catch {
    // No cgroup tree (not Linux, T3 stopped): the database rows stand.
  }
  return entries;
}

module.exports = { snapshot, threadState, subagentState, defaultDbPath, HOST };

'use strict';
// The MCP transport for mac-marked T3 work. T3 publishes an orchestrator MCP at
// `<environment>/mcp`; this module speaks JSON-RPC 2.0 to it and maps each tool
// onto the same adapter contract the SSH shim already uses. Nothing above the
// transport changes: a launch is still a thread start, a resume is still a send,
// and a status is still the same vocabulary.
//
// The bearer token is read from `~/.roostr/t3-mcp-token` (0600) for every call
// and never appears in argv, so it cannot leak into a log or the process table.
// `globalThis.fetch` is used with no dependency; tests inject a fake.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('node:crypto');
const stateDir = require('./state-dir');

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_NAME = 'roostr';
const CLIENT_VERSION = '1';
const DEFAULT_TIMEOUT_MS = 10000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_POLL_MS = 1000;
const MIN_POLL_MS = 25;
const MAX_BODY_CHARS = 400;

// The names are the server's own, captured from `tools/list` on 0.1.12. There is
// no `t3_thread_stop`: a stop is an interrupt with `stop: true`.
const TOOLS = {
  launch: 't3_thread_launch',
  wait: 't3_thread_wait',
  read: 't3_thread_read',
  send: 't3_thread_send',
  stop: 't3_thread_interrupt',
  list: 't3_thread_list',
  projects: 't3_project_list',
  projectCreate: 't3_project_create',
  pending: 't3_pending_request',
};

const DONE_STATES = new Set(['done', 'complete', 'completed', 'settled', 'finished']);
const FAILED_STATES = new Set(['failed', 'error', 'errored']);
const STOPPED_STATES = new Set(['stopped', 'cancelled', 'canceled', 'aborted']);

let sequence = 0;

class McpError extends Error {
  constructor(message, extra = {}) {
    super(String(message || 'mcp error'));
    this.name = 'McpError';
    this.code = extra.code != null ? extra.code : null;
    this.detail = extra.data != null ? extra.data : null;
  }
}

function clamp(value, fallback, min = MIN_TIMEOUT_MS, max = MAX_TIMEOUT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function nextId() {
  sequence += 1;
  return `${process.pid}-${sequence}`;
}

function tokenFile(options = {}) {
  if (options.tokenFile) return String(options.tokenFile);
  if (process.env.ROOSTR_T3_MCP_TOKEN) return process.env.ROOSTR_T3_MCP_TOKEN;
  return stateDir.resolvePath('t3-mcp-token', ['ROOSTR_T3_MCP_TOKEN'], { dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'] });
}

// Presence and permissions, without ever handing back the secret in a summary
// string. `modeOk` is false for anything a group or other user could read.
function tokenState(options = {}) {
  const file = tokenFile(options);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    return { ok: false, file, error: e && e.code === 'ENOENT' ? 'token file missing' : 'token file unreadable' };
  }
  let token;
  try {
    token = fs.readFileSync(file, 'utf8').trim();
  } catch {
    return { ok: false, file, error: 'token file unreadable' };
  }
  if (!token) return { ok: false, file, error: 'token file empty' };
  const mode = stat.mode & 0o777;
  return { ok: true, file, token, mode, modeOk: (mode & 0o077) === 0 };
}

function hasToken(options = {}) {
  return tokenState(options).ok;
}

function baseUrl(value) {
  const raw = String(value == null ? '' : value).trim().replace(/\/+$/, '');
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  return raw;
}

// The endpoint is the configured environment plus `/mcp`. A base that already
// ends in `/mcp` is not doubled.
function endpoint(options = {}) {
  const base = baseUrl(options.mcpUrl);
  if (!base) throw new McpError('mcpUrl is not configured', { code: 'no-endpoint' });
  return /\/mcp$/i.test(base) ? base.replace(/\/mcp$/i, '/mcp') : `${base}/mcp`;
}

// Or `{ mcpUrl, environmentId, tokenFile }` from the resolved t3Remote settings.
function connection(settings = {}, options = {}) {
  return {
    mcpUrl: options.mcpUrl || settings.mcpUrl || '',
    environmentId: options.environmentId || settings.environmentId || '',
    tokenFile: options.tokenFile || settings.tokenFile || '',
    fetch: options.fetch || settings.fetch,
    timeoutMs: options.timeoutMs || settings.timeoutMs,
    pollMs: options.pollMs,
  };
}

function boundedSnippet(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, MAX_BODY_CHARS);
}

// One JSON-RPC call. The body is always a 2.0 envelope; an error object and a
// non-2xx status both throw, and the token is only ever in the header.
async function rpc(method, params = {}, options = {}) {
  const state = tokenState(options);
  if (!state.ok) throw new McpError(state.error, { code: 'no-token' });
  const url = endpoint(options);
  const fetchFn = options.fetch || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new McpError('fetch is unavailable', { code: 'no-fetch' });
  const id = options.id != null ? options.id : nextId();
  const body = { jsonrpc: '2.0', id, method, params: params && typeof params === 'object' ? params : {} };
  const timeout = clamp(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${state.token}`,
  };
  if (options.sessionId) headers['mcp-session-id'] = options.sessionId;
  let response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    throw new McpError(e && e.name === 'AbortError' ? `mcp ${method} timed out` : `mcp ${method}: ${e && e.message}`, { code: 'network' });
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text().catch(() => '');
  const sessionId = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('mcp-session-id') : null;
  if (sessionId) options.sessionId = sessionId;
  if (!response.ok) {
    throw new McpError(`mcp ${method}: HTTP ${response.status} ${boundedSnippet(text)}`.trim(), { code: 'http' });
  }
  let doc = null;
  try {
    doc = JSON.parse(text);
  } catch {
    // A streamable-HTTP server may answer with an SSE frame instead.
    const data = String(text).split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .pop();
    if (data) {
      try {
        doc = JSON.parse(data);
      } catch {
        doc = null;
      }
    }
  }
  if (!doc || typeof doc !== 'object') throw new McpError(`mcp ${method}: unparseable response`, { code: 'bad-response' });
  if (doc.error) {
    throw new McpError(doc.error.message || `mcp ${method} failed`, { code: doc.error.code, data: doc.error.data });
  }
  return doc.result;
}

function initializeParams() {
  return {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
  };
}

// Initialize once per options object, then announce readiness. A session id the
// server hands back is reused for the calls that follow.
async function session(options = {}) {
  if (options.initialized) return options;
  const init = await rpc('initialize', initializeParams(), options);
  options.initialized = true;
  if (init && typeof init === 'object' && typeof init.protocolVersion === 'string') {
    options.protocolVersion = init.protocolVersion;
  }
  const announce = { ...options, id: `${nextId()}-ready` };
  try {
    await rpc('notifications/initialized', {}, announce);
  } catch {
    // The notification is advisory; a server that rejects it still works.
  }
  if (announce.sessionId) options.sessionId = announce.sessionId;
  return options;
}

async function listTools(options = {}) {
  await session(options);
  const result = await rpc('tools/list', {}, options);
  const tools = result && Array.isArray(result.tools) ? result.tools : [];
  return tools;
}

function toolArguments(args = {}, options = {}) {
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    out[key] = value;
  }
  if (options.environmentId) out.environmentId = options.environmentId;
  return out;
}

// A tool result carries its payload either as structured content or as JSON in a
// text block. The text path is also where a tool-level failure arrives.
function unwrap(result) {
  if (result == null) return null;
  if (typeof result !== 'object') return result;
  if (result.isError) {
    const message = Array.isArray(result.content)
      ? result.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n')
      : '';
    throw new McpError(message || 'mcp tool failed', { code: 'tool' });
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = Array.isArray(result.content)
    ? result.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n')
    : '';
  if (text) {
    try {
      const parsed = JSON.parse(text);
      return parsed;
    } catch {
      return { text };
    }
  }
  return result;
}

async function callTool(name, args = {}, options = {}) {
  if (!name) throw new McpError('tool name is required', { code: 'no-tool' });
  await session(options);
  const result = await rpc('tools/call', { name, arguments: toolArguments(args, options) }, options);
  return unwrap(result);
}

function threadIdOf(row) {
  if (!row || typeof row !== 'object') return '';
  const id = row.threadId != null ? row.threadId
    : row.id != null ? row.id
      : row.thread && typeof row.thread === 'object'
        ? row.thread.threadId != null ? row.thread.threadId : row.thread.id
        : row.thread;
  return id == null ? '' : String(id);
}

function normalizeStatus(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!raw) return 'working';
  if (DONE_STATES.has(raw)) return 'done';
  if (FAILED_STATES.has(raw)) return 'failed';
  if (STOPPED_STATES.has(raw)) return 'stopped';
  return 'working';
}

function isTerminal(status) {
  return status === 'done' || status === 'failed' || status === 'stopped';
}

// A linked environment renders its link as a markdown `[title](t3-thread://...)`,
// the local server as a plain https URL. Store the bare target either way.
function bareLink(value) {
  if (value == null) return null;
  const text = String(value);
  const markdown = /\[[^\]]*\]\(([^)]+)\)/.exec(text);
  if (markdown) return markdown[1];
  return text;
}

function threadRow(row) {
  const source = row && row.thread && typeof row.thread === 'object' ? row.thread : row;
  const blocked = Boolean(source && source.blocked)
    || Boolean(source && source.blockedOnThreadWait)
    || Number(source && source.pendingRequestCount) > 0
    || (source && (source.status === 'waiting-approval' || source.status === 'waiting'));
  return {
    id: threadIdOf(row),
    title: source && source.title != null ? String(source.title) : null,
    status: normalizeStatus(source && source.status),
    link: bareLink(source && source.link),
    blocked,
  };
}

function listFrom(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.threads)) return result.threads;
  if (result && Array.isArray(result.items)) return result.items;
  return [];
}

function pageFrom(result, key) {
  if (!result || typeof result !== 'object') return [];
  return Array.isArray(result[key]) ? result[key] : [];
}

async function list(options = {}) {
  // An empty argument list is a server error: the client must name a project or
  // ask for every project explicitly.
  const args = {};
  if (options.projectId) args.projectId = String(options.projectId);
  else args.allProjects = true;
  if (options.titleContains) args.titleContains = String(options.titleContains);
  const limit = Number(options.limit);
  if (Number.isFinite(limit) && limit > 0) args.limit = Math.floor(limit);
  const result = await callTool(TOOLS.list, args, options);
  return listFrom(result).map(threadRow);
}

// Every project, following the cursor a few pages. Used only to turn a path into
// the project id a launch needs.
async function projects(options = {}) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const args = { limit: 200 };
    if (cursor != null) args.cursor = cursor;
    const result = await callTool(TOOLS.projects, args, options);
    const rows = pageFrom(result, 'projects');
    out.push(...rows);
    if (!rows.length || !result || result.nextCursor == null) break;
    cursor = result.nextCursor;
  }
  return out;
}

function normalizedPath(value) {
  return String(value == null ? '' : value).replace(/\\/g, '/').replace(/\/+$/, '');
}

// The project id for a checkout path. An unregistered path is created once; a
// client without full access gets the server's own refusal text back.
async function projectIdFor(path, options = {}) {
  const target = normalizedPath(path);
  if (!target) return null;
  for (const row of await projects(options)) {
    if (row && normalizedPath(row.workspaceRoot) === target) return String(row.id);
  }
  const title = target.split('/').filter(Boolean).pop() || 'project';
  const created = await callTool(TOOLS.projectCreate, { title, workspaceRoot: target }, options);
  const id = created && (created.id || (created.project && created.project.id));
  if (!id) throw new McpError(`no project for ${target} and it could not be created`, { code: 'no-project' });
  return String(id);
}

async function findByTitle(title, options = {}) {
  if (!title) return null;
  const rows = await list({ ...options, titleContains: String(title), limit: 50 });
  const row = rows.find((r) => r && r.title === String(title));
  return row ? { id: row.id, link: row.link } : null;
}

// One thread's raw read payload. Status comes from here rather than a full list:
// it is the same call and it names the thread directly.
async function readThread(threadId, options = {}) {
  if (!threadId) return null;
  const result = await callTool(TOOLS.read, {
    threadId: String(threadId),
    limit: 1,
    runLimit: 1,
  }, options);
  if (!result || typeof result !== 'object') return null;
  return result;
}

async function status(threadId, options = {}) {
  if (!threadId) return null;
  try {
    const result = await readThread(threadId, options);
    if (result && result.thread) return threadRow(result);
  } catch (e) {
    // A refused read still deserves the list fallback; a transport failure does
    // not, and keeping it as the only call keeps a fallback to one attempt.
    if (e && (e.code === 'network' || e.code === 'http')) throw e;
  }
  const rows = await list({ ...options, limit: 200 });
  return rows.find((r) => r.id === String(threadId)) || null;
}

// `option` entries are `id=value` argv strings; the tool takes objects.
function modelSelection(opts = {}) {
  const out = {};
  if (opts.provider) out.instanceId = String(opts.provider);
  if (opts.model) out.model = String(opts.model);
  if (Array.isArray(opts.option) && opts.option.length) {
    out.options = opts.option.map((entry) => {
      const text = String(entry);
      const at = text.indexOf('=');
      return at > 0 ? { id: text.slice(0, at), value: text.slice(at + 1) } : { id: text };
    });
  }
  return out;
}

function workspaceStrategy(opts = {}) {
  if (opts.worktree) return { type: 'existing_worktree', worktreePath: String(opts.worktree) };
  if (opts.branch) return { type: 'worktree', branch: String(opts.branch), startFromOrigin: true };
  return null;
}

async function launch(opts = {}, options = {}) {
  const projectId = opts.projectId ? String(opts.projectId) : await projectIdFor(opts.project, options);
  const args = {
    projectId,
    title: opts.title == null ? 'roostr' : String(opts.title),
    message: opts.task == null ? undefined : String(opts.task),
    modelSelection: modelSelection(opts),
    runtimeMode: opts.runtimeMode,
    workspaceStrategy: workspaceStrategy(opts),
  };
  const result = await callTool(TOOLS.launch, args, options);
  const threadId = threadIdOf(result);
  if (!threadId) throw new McpError('launch returned no thread id', { code: 'no-thread' });
  const row = result && result.thread && typeof result.thread === 'object' ? result.thread : result;
  return {
    threadId,
    link: bareLink(row && row.link),
    linkRuntime: true,
    raw: result,
  };
}

function itemLine(item) {
  if (!item || typeof item !== 'object') return '';
  const text = item.text != null ? String(item.text) : item.title != null ? String(item.title) : '';
  if (!text) return item.type ? `[${item.type}]` : '';
  const who = item.type === 'user_message' ? 'user'
    : item.type === 'assistant_message' ? 'assistant'
      : String(item.type || 'item');
  return `${who}: ${text}`;
}

async function read(threadId, options = {}) {
  if (!threadId) return '';
  const requested = Number(options.lines);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(100, Math.floor(requested)) : 100;
  const result = await callTool(TOOLS.read, {
    threadId: String(threadId),
    limit,
    view: options.view || 'messages',
  }, options);
  if (typeof result === 'string') return result;
  if (result && Array.isArray(result.items)) {
    return result.items
      .slice()
      .sort((a, b) => (Number(a && a.position) || 0) - (Number(b && b.position) || 0))
      .map(itemLine)
      .filter(Boolean)
      .join('\n');
  }
  if (result && typeof result.text === 'string') return result.text;
  if (result && typeof result.output === 'string') return result.output;
  return '';
}

async function send(threadId, task, options = {}) {
  if (!threadId) throw new McpError('a thread id is required', { code: 'no-thread' });
  const args = {
    threadId: String(threadId),
    message: task == null ? '' : String(task),
    // Queue, never steer: a thread blocked on a permission prompt refuses a
    // steer ("answer it or send session/cancel"), while a queued turn is kept.
    mode: options.mode ? String(options.mode) : 'queue',
  };
  const result = await callTool(TOOLS.send, args, options);
  return result;
}

async function stop(threadId, options = {}) {
  if (!threadId) throw new McpError('a thread id is required', { code: 'no-thread' });
  return callTool(TOOLS.stop, { threadId: String(threadId), stop: true, reason: options.reason }, options);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Poll until a terminal status, a blocked thread, or the deadline. The same
// vocabulary as threadStatus, so the caller maps it exactly as before. Between
// status reads the server's own `t3_thread_wait` carries the quiet time, so a
// slow turn costs one long call instead of a list per second.
const WAIT_SLICE_MS = 15000;

async function wait(threadId, options = {}) {
  if (!threadId) throw new McpError('a thread id is required', { code: 'no-thread' });
  const deadline = Date.now() + clamp(options.timeoutMs, DEFAULT_WAIT_MS);
  const pollMs = clamp(options.pollMs, DEFAULT_POLL_MS, MIN_POLL_MS, 60000);
  let last = null;
  for (;;) {
    if (typeof options.onTick === 'function') {
      try {
        await options.onTick();
      } catch {
        // A log read must not end the wait.
      }
    }
    const row = await status(threadId, options);
    if (row) {
      last = row;
      // A terminal answer beats a stale blocked flag: a failed thread must not be
      // reported as still waiting for an approval.
      if (row.status === 'failed' || row.status === 'stopped') return row;
      if (row.blocked) return { ...row, blocked: true };
      if (isTerminal(row.status)) return row;
    }
    if (Date.now() >= deadline) {
      return {
        id: String(threadId),
        status: last ? last.status : 'working',
        link: last ? last.link : null,
        blocked: Boolean(last && last.blocked),
        timedOut: true,
      };
    }
    const slice = Math.max(0, Math.min(Math.max(pollMs, WAIT_SLICE_MS), deadline - Date.now()));
    if (slice > MIN_POLL_MS) {
      try {
        await callTool(TOOLS.wait, { threadId: String(threadId), timeoutMs: slice }, options);
      } catch {
        // The wait tool is an optimisation; the status read above is the truth.
        await sleep(Math.min(slice, pollMs));
      }
    } else {
      await sleep(slice);
    }
  }
}

async function health(options = {}) {
  const state = tokenState(options);
  if (!state.ok) return { ok: false, error: state.error, modeOk: false };
  try {
    const tools = await listTools({ ...options });
    return { ok: true, tools: tools.length, modeOk: state.modeOk };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : 'mcp health failed', modeOk: state.modeOk };
  }
}

// The headless worker is a small Node poller: it prints the changed log tail and
// exits 0 on done, 2 on an approval wait, 1 on failure or timeout. It is spawned
// detached by the runner exactly like the ssh process was.
const BOOTSTRAP = [
  "'use strict';",
  'const m = require(process.argv[1]);',
  'm.runWorker(JSON.parse(process.argv[2]));',
].join('');

function threadInvocation(payload = {}) {
  return {
    bin: process.execPath,
    args: ['-e', BOOTSTRAP, __filename, JSON.stringify(payload)],
  };
}

async function runWorker(payload = {}) {
  const options = payload.options || {};
  const threadId = payload.threadId;
  let printed = '';
  let final = null;
  const tick = async () => {
    if (!threadId) return;
    try {
      const text = await read(threadId, { ...options, lines: 200 });
      if (text) {
        // Print only what is new. The head rotates once the thread is longer
        // than one read, in which case the whole tail is printed again.
        const delta = printed && text.startsWith(printed) ? text.slice(printed.length) : text;
        if (delta) process.stdout.write(`${delta}${delta.endsWith('\n') ? '' : '\n'}`);
        printed = text;
      }
    } catch {
      // A read blip must not end the wait.
    }
  };
  try {
    final = await wait(threadId, { ...options, onTick: tick, tick });
    await tick();
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ threadId, status: 'failed', error: e && e.message })}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify({ threadId, status: final.status, blocked: Boolean(final.blocked), timedOut: Boolean(final.timedOut) })}\n`);
  if (final.blocked) process.exitCode = 2;
  else if (final.status === 'failed' || final.status === 'stopped' || final.timedOut) process.exitCode = 1;
  else process.exitCode = 0;
}

module.exports = {
  PROTOCOL_VERSION,
  CLIENT_NAME,
  TOOLS,
  McpError,
  tokenFile,
  tokenState,
  hasToken,
  endpoint,
  connection,
  rpc,
  initializeParams,
  listTools,
  callTool,
  normalizeStatus,
  threadRow,
  list,
  projects,
  projectIdFor,
  findByTitle,
  readThread,
  modelSelection,
  workspaceStrategy,
  status,
  launch,
  read,
  send,
  stop,
  wait,
  health,
  threadInvocation,
  runWorker,
};

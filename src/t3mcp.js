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

const TOOLS = {
  launch: 't3_thread_launch',
  wait: 't3_thread_wait',
  read: 't3_thread_read',
  send: 't3_thread_send',
  stop: 't3_thread_stop',
  list: 't3_thread_list',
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

function threadRow(row) {
  const source = row && row.thread && typeof row.thread === 'object' ? row.thread : row;
  const blocked = Boolean(source && source.blocked)
    || Boolean(source && source.blockedOnThreadWait)
    || Number(source && source.pendingRequestCount) > 0
    || source && source.status === 'waiting-approval';
  return {
    id: threadIdOf(row),
    title: source && source.title != null ? String(source.title) : null,
    status: normalizeStatus(source && source.status),
    link: source && source.link ? String(source.link) : null,
    blocked,
  };
}

function listFrom(result) {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.threads)) return result.threads;
  if (result && Array.isArray(result.items)) return result.items;
  return [];
}

async function list(options = {}) {
  const result = await callTool(TOOLS.list, {}, options);
  return listFrom(result).map(threadRow);
}

async function status(threadId, options = {}) {
  if (!threadId) return null;
  const rows = await list(options);
  const row = rows.find((r) => r.id === String(threadId));
  return row || null;
}

async function launch(opts = {}, options = {}) {
  const args = {
    project: opts.project,
    title: opts.title,
    provider: opts.provider,
    model: opts.model,
    task: opts.task,
    option: Array.isArray(opts.option) && opts.option.length ? opts.option : undefined,
    worktree: opts.worktree,
    branch: opts.branch,
  };
  const result = await callTool(TOOLS.launch, args, options);
  const threadId = threadIdOf(result);
  if (!threadId) throw new McpError('launch returned no thread id', { code: 'no-thread' });
  const row = result && result.thread && typeof result.thread === 'object' ? result.thread : result;
  return { threadId, link: row && row.link ? String(row.link) : null, raw: result };
}

async function read(threadId, options = {}) {
  if (!threadId) return '';
  const result = await callTool(TOOLS.read, { threadId: String(threadId), lines: options.lines }, options);
  if (typeof result === 'string') return result;
  if (result && typeof result.text === 'string') return result.text;
  if (result && typeof result.output === 'string') return result.output;
  return '';
}

async function send(threadId, task, options = {}) {
  if (!threadId) throw new McpError('a thread id is required', { code: 'no-thread' });
  const result = await callTool(TOOLS.send, {
    threadId: String(threadId),
    task: task == null ? '' : String(task),
  }, options);
  return result;
}

async function stop(threadId, options = {}) {
  if (!threadId) throw new McpError('a thread id is required', { code: 'no-thread' });
  return callTool(TOOLS.stop, { threadId: String(threadId) }, options);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Poll until a terminal status, a blocked thread, or the deadline. The same
// vocabulary as threadStatus, so the caller maps it exactly as before.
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
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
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
  let printed = 0;
  let final = null;
  const tick = async () => {
    if (!threadId) return;
    try {
      const text = await read(threadId, { ...options, lines: 200 });
      if (text) {
        process.stdout.write(`${text}${text.endsWith('\n') ? '' : '\n'}`);
        printed += text.length;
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

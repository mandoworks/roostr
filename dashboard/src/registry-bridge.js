'use strict';

// Standalone worker registry bridge for the Roostr dashboard.
//
// Reads and writes the shared Roostr state under roostrStateDir:
//   registry.json         worker records (reported truth)
//   tokens.json           SHA-256 hashed X-Roostr-Token digests
//   closed-sessions.jsonl append-only reap/idle-close log
//   logs/<id>.log         per-worker headless output
//
// Zero external dependencies. Every write is atomic and mode 0600.

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fileState = require('../../src/state');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SINGLE_LINE_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;

const VALID_STATES = new Set(['working', 'waiting-approval', 'idle', 'done', 'failed']);
const VALID_MODES = new Set(['headless', 'pane']);
const DEFAULT_STATE = 'working';
const DEFAULT_MODE = 'headless';

const DEFAULT_LOG_LINES = 40;
const MAX_LOG_LINES = 500;
const CLOSED_SESSIONS_READ_LIMIT = 100;
const MAX_CLOSED_SESSION_BYTES = 1024 * 1024;

// Field name to maximum length for single-line string fields.
const STRING_FIELDS = [
  ['owner', 64],
  ['orchestrator', 64],
  ['host', 64],
  ['task', 512],
  ['session', 256],
  ['kind', 32],
  ['command', 2048],
  ['logFile', 512],
  ['cwd', 512],
  ['placement', 32],
  ['placementReason', 256],
  ['model', 128],
  ['effort', 16],
  ['t3Provider', 128],
  ['paneId', 128],
  ['workspaceId', 128],
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function registryPaths(roostrStateDir) {
  const dir = typeof roostrStateDir === 'string' ? roostrStateDir.trim() : '';
  return {
    dir,
    registryPath: dir ? path.join(dir, 'registry.json') : '',
    tokensPath: dir ? path.join(dir, 'tokens.json') : '',
    closedSessionsPath: dir ? path.join(dir, 'closed-sessions.jsonl') : '',
    logsDir: dir ? path.join(dir, 'logs') : '',
  };
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, doc, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  const body = JSON.stringify(doc, null, 2) + '\n';
  try {
    fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

function appendLine(filePath, line, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const exists = fs.existsSync(filePath);
  fs.appendFileSync(filePath, line, { encoding: 'utf8', mode });
  if (!exists) {
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
  }
}

function normalizeId(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'id must be a string' };
  }
  const id = raw.trim();
  if (!ID_RE.test(id)) {
    return { ok: false, error: 'invalid worker id' };
  }
  return { ok: true, value: id };
}

function isValidWorkerId(raw) {
  return normalizeId(raw).ok;
}

function generateId() {
  return `w_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken), 'utf8').digest('hex');
}

function normalizeCommand(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (SINGLE_LINE_CONTROL_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeState(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string' || !VALID_STATES.has(raw.trim())) {
    return { ok: false, error: 'invalid state' };
  }
  return { ok: true, value: raw.trim() };
}

function normalizeMode(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string' || !VALID_MODES.has(raw.trim())) {
    return { ok: false, error: 'invalid mode' };
  }
  return { ok: true, value: raw.trim() };
}

function pickString(body, existing, key, maxLen) {
  const current = existing && existing[key] !== undefined ? existing[key] : null;
  if (body[key] === undefined || body[key] === null || body[key] === '') {
    return { ok: true, value: current };
  }
  if (typeof body[key] !== 'string') {
    return { ok: false, error: `${key} must be a string` };
  }
  const trimmed = body[key].trim();
  if (SINGLE_LINE_CONTROL_RE.test(trimmed)) {
    return { ok: false, error: `${key} contains disallowed control characters` };
  }
  if (trimmed.length > maxLen) {
    return { ok: false, error: `${key} exceeds ${maxLen} characters` };
  }
  return { ok: true, value: trimmed || null };
}

function pickNumber(body, existing, key, { integer = false } = {}) {
  const current = existing && existing[key] !== undefined ? existing[key] : null;
  if (body[key] === undefined || body[key] === null || body[key] === '') {
    return { ok: true, value: current };
  }
  const num = typeof body[key] === 'number' ? body[key] : Number(body[key]);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${key} must be a non-negative number` };
  }
  if (integer && !Number.isInteger(num)) {
    return { ok: false, error: `${key} must be an integer` };
  }
  return { ok: true, value: num };
}

function pickStringList(body, existing, key, { maxItems = 8, maxLen = 64 } = {}) {
  const current = existing && Array.isArray(existing[key]) ? existing[key] : null;
  if (body[key] === undefined || body[key] === null) {
    return { ok: true, value: current };
  }
  if (!Array.isArray(body[key])) {
    return { ok: false, error: `${key} must be an array of id=value strings` };
  }
  if (body[key].length > maxItems) {
    return { ok: false, error: `${key} exceeds ${maxItems} entries` };
  }
  const out = [];
  for (const raw of body[key]) {
    if (typeof raw !== 'string') {
      return { ok: false, error: `${key} entries must be strings` };
    }
    const value = raw.trim();
    if (!value) continue;
    if (SINGLE_LINE_CONTROL_RE.test(value)) {
      return { ok: false, error: `${key} contains disallowed control characters` };
    }
    if (value.length > maxLen) {
      return { ok: false, error: `${key} entry exceeds ${maxLen} characters` };
    }
    if (!/^[^=\s]+=\S+$/.test(value)) {
      return { ok: false, error: `${key} entries must be id=value` };
    }
    out.push(value);
  }
  return { ok: true, value: out };
}

function readWorkers(registryPath) {
  const doc = readJsonSafe(registryPath);
  if (!doc) return [];
  if (Array.isArray(doc)) {
    return doc.filter(isPlainObject);
  }
  if (Array.isArray(doc.workers)) {
    return doc.workers.filter(isPlainObject);
  }
  if (Array.isArray(doc.entries)) {
    return doc.entries.filter(isPlainObject);
  }
  return [];
}

function writeRegistry(registryPath, workers) {
  const existing = readJsonSafe(registryPath);
  let doc;
  if (Array.isArray(existing)) {
    doc = workers;
  } else {
    doc = {
      schema: existing && Number.isFinite(existing.schema) ? existing.schema : 1,
      updatedAt: new Date().toISOString(),
      workers,
    };
  }
  writeJsonAtomic(registryPath, doc, 0o600);
}

function buildWorkerRecord(body, existing, nowIso) {
  const record = {
    id: '',
    owner: null,
    orchestrator: null,
    host: null,
    task: null,
    session: null,
    kind: null,
    pid: null,
    command: null,
    rssKb: null,
    state: (existing && existing.state) || DEFAULT_STATE,
    mode: (existing && existing.mode) || DEFAULT_MODE,
    logFile: null,
    source: 'reported',
    startedAt: (existing && existing.startedAt) || nowIso,
    lastHeartbeat: nowIso,
    updatedAt: nowIso,
  };

  for (const [key, maxLen] of STRING_FIELDS) {
    const picked = pickString(body, existing, key, maxLen);
    if (!picked.ok) return { ok: false, error: picked.error };
    record[key] = picked.value;
  }

  const pid = pickNumber(body, existing, 'pid', { integer: true });
  if (!pid.ok) return { ok: false, error: pid.error };
  record.pid = pid.value;

  const rssKb = pickNumber(body, existing, 'rssKb', { integer: false });
  if (!rssKb.ok) return { ok: false, error: rssKb.error };
  record.rssKb = rssKb.value;

  const state = normalizeState(body.state);
  if (!state.ok) return { ok: false, error: state.error };
  if (state.value) record.state = state.value;

  const mode = normalizeMode(body.mode);
  if (!mode.ok) return { ok: false, error: mode.error };
  if (mode.value) record.mode = mode.value;

  const t3Options = pickStringList(body, existing, 't3Options');
  if (!t3Options.ok) return { ok: false, error: t3Options.error };
  record.t3Options = t3Options.value;

  // Fields set by the daemon, not a heartbeat's allowlist. Preserve them unless
  // the caller explicitly sends them, so a status POST cannot wipe hibernation,
  // a pending approval, a thread link or a reap stamp.
  for (const key of ['archived', 'archivedAt', 'hibernated', 'pendingApprovalId', 'threadLink', 'reapedAt', 'exitCode', 'usage', 'costUsd']) {
    if (body[key] !== undefined) record[key] = body[key];
    else record[key] = existing ? existing[key] : undefined;
  }
  record.archived = record.archived === true;
  record.hibernated = record.hibernated === true;

  // There is no private key to carry; rebuild in a stable field order.
  for (const [key] of STRING_FIELDS) {
    if (record[key] === undefined) record[key] = null;
  }

  return { ok: true, value: record };
}

function upsertWorker(roostrStateDir, body, { requireExisting = false } = {}) {
  const paths = registryPaths(roostrStateDir);
  if (!paths.dir) {
    return { ok: false, status: 500, error: 'roostrStateDir not configured' };
  }
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, error: 'body must be an object' };
  }

  let id = null;
  if (body.id !== undefined && body.id !== null && body.id !== '') {
    const idCheck = normalizeId(body.id);
    if (!idCheck.ok) {
      return { ok: false, status: 400, error: idCheck.error };
    }
    id = idCheck.value;
  } else if (requireExisting) {
    return { ok: false, status: 400, error: 'id is required' };
  } else {
    id = generateId();
  }

  return fileState.withFileLock(paths.registryPath, () => {
  const workers = readWorkers(paths.registryPath);
  const index = workers.findIndex((w) => w.id === id);
  const existing = index >= 0 ? workers[index] : null;

  if (requireExisting && !existing) {
    return { ok: false, status: 404, error: 'worker not found' };
  }

  const nowIso = new Date().toISOString();
  const built = buildWorkerRecord(body, existing, nowIso);
  if (!built.ok) {
    return { ok: false, status: 400, error: built.error };
  }

  const record = { ...built.value, id };
  if (existing) {
    record.startedAt = existing.startedAt || nowIso;
  }

  if (index >= 0) {
    workers[index] = record;
  } else {
    workers.push(record);
  }
  writeRegistry(paths.registryPath, workers);
  return { ok: true, worker: record };
  });
}

function registerWorker(roostrStateDir, body) {
  return upsertWorker(roostrStateDir, body, { requireExisting: false });
}

function updateWorkerStatus(roostrStateDir, body) {
  return upsertWorker(roostrStateDir, body, { requireExisting: true });
}

function listWorkers(roostrStateDir) {
  const paths = registryPaths(roostrStateDir);
  if (!paths.dir) return [];
  return readWorkers(paths.registryPath);
}

function parseMeminfo(text) {
  const map = {};
  for (const line of String(text).split('\n')) {
    const match = /^(\w+):\s+(\d+)\s*kB/i.exec(line.trim());
    if (match) {
      map[match[1]] = Number.parseInt(match[2], 10);
    }
  }
  return map;
}

function readHostMem() {
  let host = 'unknown';
  try {
    host = os.hostname();
  } catch {
    // Keep the fallback host label.
  }
  const mem = {
    host,
    physFreeKb: null,
    physTotalKb: null,
    swapUsedKb: null,
    swapTotalKb: null,
  };
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const parsed = parseMeminfo(raw);
    const total = Number.isFinite(parsed.MemTotal) ? parsed.MemTotal : null;
    const free = Number.isFinite(parsed.MemAvailable)
      ? parsed.MemAvailable
      : (Number.isFinite(parsed.MemFree) ? parsed.MemFree : null);
    const swapTotal = Number.isFinite(parsed.SwapTotal) ? parsed.SwapTotal : null;
    const swapFree = Number.isFinite(parsed.SwapFree) ? parsed.SwapFree : 0;
    mem.physFreeKb = free;
    mem.physTotalKb = total;
    mem.swapTotalKb = swapTotal;
    mem.swapUsedKb = swapTotal === null ? null : Math.max(0, swapTotal - swapFree);
  } catch {
    // Not Linux or /proc is not readable; leave the nulls in place.
  }
  return mem;
}

function readClosedSessions(closedSessionsPath, limit = CLOSED_SESSIONS_READ_LIMIT) {
  let raw;
  try {
    if (!fs.existsSync(closedSessionsPath)) return [];
    const stat = fs.statSync(closedSessionsPath);
    if (!stat.isFile()) return [];
    if (stat.size > MAX_CLOSED_SESSION_BYTES) {
      const fd = fs.openSync(closedSessionsPath, 'r');
      try {
        const start = Math.max(0, stat.size - MAX_CLOSED_SESSION_BYTES);
        const buf = Buffer.alloc(MAX_CLOSED_SESSION_BYTES);
        const read = fs.readSync(fd, buf, 0, MAX_CLOSED_SESSION_BYTES, start);
        raw = buf.subarray(0, read).toString('utf8');
        const firstBreak = raw.indexOf('\n');
        if (start > 0 && firstBreak >= 0) raw = raw.slice(firstBreak + 1);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      raw = fs.readFileSync(closedSessionsPath, 'utf8');
    }
  } catch {
    return [];
  }

  const lines = raw.split('\n').filter((line) => line.trim().length > 0);
  const slice = lines.slice(-Math.max(1, limit));
  const entries = [];
  for (const line of slice) {
    try {
      const parsed = JSON.parse(line);
      if (isPlainObject(parsed)) entries.push(parsed);
    } catch {
      // Skip corrupt lines.
    }
  }
  return entries;
}

function appendClosedSession(closedSessionsPath, entry) {
  if (!closedSessionsPath) return;
  const line = JSON.stringify(entry) + '\n';
  appendLine(closedSessionsPath, line, 0o600);
}

function getRegistrySnapshot(roostrStateDir) {
  const paths = registryPaths(roostrStateDir);
  const workers = paths.dir ? readWorkers(paths.registryPath) : [];
  const sorted = workers.slice().sort((a, b) => {
    const ta = Date.parse(a.lastHeartbeat || a.updatedAt || '') || 0;
    const tb = Date.parse(b.lastHeartbeat || b.updatedAt || '') || 0;
    return tb - ta;
  });
  return {
    workers: sorted,
    hostMem: readHostMem(),
    closedSessions: paths.dir ? readClosedSessions(paths.closedSessionsPath) : [],
  };
}

function normalizeLogLines(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: DEFAULT_LOG_LINES };
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return { ok: false, error: 'lines must be a positive integer' };
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < 1) {
    return { ok: false, error: 'lines must be at least 1' };
  }
  return { ok: true, value: Math.min(num, MAX_LOG_LINES) };
}

function isWithin(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function tailWorkerLog(roostrStateDir, id, lines = DEFAULT_LOG_LINES) {
  const idCheck = normalizeId(id);
  if (!idCheck.ok) {
    return { ok: false, status: 400, error: idCheck.error };
  }
  const linesCheck = normalizeLogLines(lines);
  if (!linesCheck.ok) {
    return { ok: false, status: 400, error: linesCheck.error };
  }
  const paths = registryPaths(roostrStateDir);
  if (!paths.dir) {
    return { ok: false, status: 500, error: 'roostrStateDir not configured' };
  }

  const candidates = [path.join(paths.logsDir, `${idCheck.value}.log`)];
  const worker = readWorkers(paths.registryPath).find((w) => w && w.id === idCheck.value);
  if (worker && typeof worker.logFile === 'string' && worker.logFile.trim()) {
    const candidate = path.resolve(worker.logFile.trim());
    if (isWithin(paths.dir, candidate)) candidates.push(candidate);
  }

  for (const candidate of candidates) {
    if (!isWithin(paths.logsDir, candidate) && !isWithin(paths.dir, candidate)) continue;
    try {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
      const raw = fs.readFileSync(candidate, 'utf8');
      const all = raw.split(/\r?\n/);
      if (all.length > 0 && all[all.length - 1] === '') all.pop();
      return { ok: true, id: idCheck.value, text: all.slice(-linesCheck.value).join('\n') };
    } catch {
      // Try the next candidate.
    }
  }
  return { ok: true, id: idCheck.value, text: '' };
}

function readProcTable() {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc', { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number.parseInt(entry.name, 10);
    let command = '';
    try {
      const raw = fs.readFileSync(path.join('/proc', entry.name, 'cmdline'), 'utf8');
      command = raw.split('\0').filter(Boolean).join(' ').trim();
    } catch {
      continue;
    }
    if (!command) continue;
    out.push({ pid, command });
  }
  return out;
}

function reapWorkerProcess(roostrStateDir, id, payload = {}, deps = {}) {
  const idCheck = normalizeId(id);
  if (!idCheck.ok) {
    return { ok: false, status: 400, error: idCheck.error };
  }

  const pidNum = Number(payload.pid);
  if (!Number.isInteger(pidNum) || pidNum <= 0) {
    return { ok: false, status: 400, error: 'pid must be a positive integer' };
  }
  if (typeof payload.command !== 'string' || !payload.command.trim()) {
    return { ok: false, status: 400, error: 'command is required' };
  }
  const wantedCommand = normalizeCommand(payload.command);

  const paths = registryPaths(roostrStateDir);
  if (!paths.dir) {
    return { ok: false, status: 500, error: 'roostrStateDir not configured' };
  }

  return fileState.withFileLock(paths.registryPath, () => {
  const workers = readWorkers(paths.registryPath);
  const index = workers.findIndex((w) => w && w.id === idCheck.value);
  if (index === -1) {
    return { ok: false, status: 404, error: 'worker not found' };
  }
  const entry = workers[index];

  if (Number(entry.pid) !== pidNum || normalizeCommand(entry.command) !== wantedCommand) {
    return { ok: false, status: 409, error: 'pid/command mismatch' };
  }

  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  let table;
  if (typeof deps.processTable === 'function') {
    try {
      table = deps.processTable();
    } catch {
      table = [];
    }
  } else if (Array.isArray(deps.processTable)) {
    table = deps.processTable;
  } else {
    table = readProcTable();
  }
  const live = Array.isArray(table)
    ? table.find((p) => p && Number(p.pid) === pidNum)
    : null;
  if (!live || normalizeCommand(live.command) !== wantedCommand) {
    return { ok: false, status: 409, error: 'live process does not match pid/command' };
  }

  const killImpl = typeof deps.killImpl === 'function'
    ? deps.killImpl
    : (pid, signal) => process.kill(pid, signal);
  try {
    killImpl(pidNum, 'SIGTERM');
  } catch (err) {
    const message = err && err.message ? err.message : 'unknown error';
    return { ok: false, status: 502, error: `kill failed: ${message}` };
  }

  const iso = new Date(nowFn()).toISOString();
  appendClosedSession(paths.closedSessionsPath, {
    at: iso,
    id: entry.id,
    pid: pidNum,
    command: entry.command || payload.command,
    model: entry.model || null,
    ramKb: Number.isFinite(entry.rssKb) ? entry.rssKb : null,
    session: entry.session || null,
    paneId: entry.paneId || null,
    workspaceId: entry.workspaceId || null,
    reason: 'reaped',
  });

  const updated = {
    ...entry,
    state: 'failed',
    lastHeartbeat: iso,
    updatedAt: iso,
    reapedAt: iso,
  };
  workers[index] = updated;
  writeRegistry(paths.registryPath, workers);

  return {
    ok: true,
    id: entry.id,
    pid: pidNum,
    command: entry.command || payload.command,
    closed: { at: iso },
  };
  });
}

function tokenEntries(doc) {
  const list = Array.isArray(doc) ? doc
    : doc && Array.isArray(doc.tokens) ? doc.tokens
      : doc && typeof doc === 'object' ? Object.values(doc) : [];
  const out = [];
  for (const entry of list) {
    if (typeof entry === 'string' && /^[a-f0-9]{64}$/i.test(entry)) out.push({ hash: entry });
    else if (entry && typeof entry.hash === 'string' && /^[a-f0-9]{64}$/i.test(entry.hash)) out.push(entry);
  }
  return out;
}

function extractTokenDigests(doc) {
  const out = [];
  const pushString = (value) => {
    if (typeof value === 'string' && SHA256_HEX_RE.test(value.trim())) {
      out.push(value.trim().toLowerCase());
    }
  };
  const considerEntry = (entry) => {
    if (typeof entry === 'string') {
      pushString(entry);
      return;
    }
    if (!isPlainObject(entry)) return;
    for (const key of ['hash', 'digest', 'sha256', 'tokenHash', 'token_hash', 'hash_sha256']) {
      pushString(entry[key]);
    }
  };

  if (Array.isArray(doc)) {
    for (const entry of doc) considerEntry(entry);
  } else if (isPlainObject(doc)) {
    for (const key of ['tokens', 'entries', 'digests']) {
      if (Array.isArray(doc[key])) {
        for (const entry of doc[key]) considerEntry(entry);
      }
    }
    // Also accept a hash-keyed or label-keyed map.
    for (const [key, value] of Object.entries(doc)) {
      if (key === 'schema' || key === 'updatedAt') continue;
      if (key === 'tokens' || key === 'entries' || key === 'digests') continue;
      pushString(key);
      considerEntry(value);
    }
  }
  return [...new Set(out)];
}

function authenticateTokenInfo(req, roostrStateDir) {
  if (!req || !req.headers) return null;
  const rawHeader = req.headers['x-roostr-token'];
  const token = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof token !== 'string' || !token.trim()) return null;

  const paths = registryPaths(roostrStateDir);
  if (!paths.tokensPath) return null;
  const doc = readJsonSafe(paths.tokensPath);
  const entries = tokenEntries(doc);
  if (entries.length === 0) return null;

  const candidate = crypto.createHash('sha256').update(token.trim(), 'utf8').digest();
  for (const entry of entries) {
    try {
      const expected = Buffer.from(entry.hash, 'hex');
      if (expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected)) {
        return {
          label: entry.label || null,
          role: entry.role === 'resident-operator' ? 'resident-operator' : 'worker',
          hostScope: entry.hostScope === 'mac' ? 'mac' : entry.hostScope === 'ovh' ? 'ovh' : null,
        };
      }
    } catch {
      // Ignore malformed digest entries.
    }
  }
  return null;
}

function authenticateToken(req, roostrStateDir) {
  return authenticateTokenInfo(req, roostrStateDir) !== null;
}

// --------------------------------------------------------- spawn & recommend
// The empirical picker shared by the TUI [S spawn] drawer and the Web
// `+ Spawn Worker` modal. `recommend` wraps src/advisor.js and narrows its
// output to the fields a picker needs; `spawnWorker` validates an operator's
// choice, checks the governor, launches a detached headless run through
// src/runner.js, and records the spawn in the ledger. Both are dependency
// injected so the HTTP layer and tests can stub the heavy modules.

const SPAWN_DIRECT_TOOLS = ['opencode', 'claude', 'kilo', 'agy'];
const SPAWN_TOOLS = [...SPAWN_DIRECT_TOOLS, 't3'];
const roostrConfig = lazyRequire('../../src/config');
const SPAWN_EFFORTS = (roostrConfig && Array.isArray(roostrConfig.EFFORTS)
  ? roostrConfig.EFFORTS
  : ['low', 'medium', 'high', 'xhigh', 'max']).slice();
const SPAWN_HOSTS = ['ovh', 'mac'];
const SPAWN_TASK_MAX = 512;
const SPAWN_MODEL_MAX = 128;
const T3_PROVIDER_MAX = 128;
const T3_OPTIONS_MAX = 8;
const T3_PROBE_TIMEOUT_MS = 500;
const T3_CACHE_TTL_MS = 30 * 1000;

// The provider option that carries effort. antigravity encodes effort in the
// model slug and an unknown provider has no option at all.
const T3_EFFORT_OPTIONS = { claudeAgent: 'effort', codex: 'reasoningEffort' };

let t3Availability = null; // { at, value } or null

function lazyRequire(specifier) {
  try {
    return require(specifier);
  } catch {
    return null;
  }
}

// The `governor` block of the operator's config, or undefined for the defaults.
function configuredGovernor() {
  const governor = lazyRequire('../../src/governor');
  return governor && typeof governor.configured === 'function' ? governor.configured() : undefined;
}

function t3Module(deps = {}) {
  if (deps.t3 !== undefined) return deps.t3;
  return lazyRequire('../../src/t3');
}

// src/t3.js probes asynchronously, but `recommend` has to stay synchronous for
// its existing callers. A boolean `t3Available` dep keeps tests deterministic;
// otherwise a short sync probe, cached like the adapter's own probe.
function t3IsAvailable(deps = {}) {
  if (typeof deps.t3Available === 'boolean') return deps.t3Available;
  if (typeof deps.t3Available === 'function') {
    try {
      return Boolean(deps.t3Available());
    } catch {
      return false;
    }
  }
  const now = Date.now();
  const ttl = Number(deps.t3CacheTtlMs) >= 0 ? Number(deps.t3CacheTtlMs) : T3_CACHE_TTL_MS;
  if (!deps.force && t3Availability && now - t3Availability.at < ttl) return t3Availability.value;
  const mod = t3Module(deps);
  const bin = (mod && typeof mod.resolveBin === 'function' ? mod.resolveBin(deps) : null)
    || process.env.T3_BIN_PATH || 't3';
  let value = false;
  try {
    execFileSync(bin, ['status'], { timeout: T3_PROBE_TIMEOUT_MS, stdio: 'ignore' });
    value = true;
  } catch (err) {
    // A timed out probe still proves the binary exists.
    value = Boolean(err && (err.killed || err.signal || err.code === 'ETIMEDOUT'));
  }
  t3Availability = { at: now, value };
  return value;
}

function resetT3AvailabilityCache() {
  t3Availability = null;
}

// The provider/model menu a t3 picker renders, from the T3 model manifest.
function t3ProviderChoices(deps = {}) {
  const mod = t3Module(deps);
  if (!mod || typeof mod.capabilities !== 'function') return [];
  let caps;
  try {
    caps = mod.capabilities(deps.t3Capabilities || deps);
  } catch {
    return [];
  }
  const drivers = caps && Array.isArray(caps.drivers) ? caps.drivers : [];
  const out = [];
  for (const driver of drivers) {
    if (!driver || typeof driver.driver !== 'string') continue;
    const models = [];
    for (const model of Array.isArray(driver.models) ? driver.models : []) {
      if (!model || !model.slug) continue;
      models.push({
        slug: String(model.slug),
        name: String(model.name || model.slug),
        options: Array.isArray(model.options) ? model.options : [],
      });
    }
    out.push({ provider: driver.driver, models });
  }
  return out;
}

// Map the Roostr effort onto the provider's option id. No option for
// antigravity (the effort is in the model slug) or an unknown provider.
function t3EffortOptions(provider, effort) {
  const id = T3_EFFORT_OPTIONS[provider];
  if (!id || !effort) return [];
  return [`${id}=${effort}`];
}

const T3_PROVIDER_ORDER = ['opencode', 'antigravity', 'claudeAgent', 'codex'];
const T3_MODEL_PREFERENCE = {
  opencode: [
    'explabs/deepseek-v4.1-flash-uncensored-fast:free',
    'explabs/deepseek-v4.1-flash',
    'explabs/deepseek-v4.1-flash-1017',
    'explabs/glm-5.3-flash-uncensored',
  ],
};

function t3DefaultPick(providers, effort) {
  if (!Array.isArray(providers) || !providers.length) return null;
  const rank = (p) => {
    const at = T3_PROVIDER_ORDER.indexOf(p && p.provider);
    return at === -1 ? T3_PROVIDER_ORDER.length : at;
  };
  const ordered = providers.slice().sort((a, b) => rank(a) - rank(b));
  const first = ordered[0];
  if (!first || !first.provider) return null;
  const models = Array.isArray(first.models) ? first.models : [];
  const preferred = (T3_MODEL_PREFERENCE[first.provider] || [])
    .map((slug) => models.find((m) => m && m.slug === slug))
    .find(Boolean);
  const model = preferred || models[0] || null;
  return {
    provider: first.provider,
    model: model ? model.slug : null,
    options: t3EffortOptions(first.provider, effort),
  };
}


function spawnModelChoices(cfg) {
  const models = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.trim()) models.add(value.trim());
  };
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
  for (const tool of SPAWN_DIRECT_TOOLS) byTool[tool] = list.slice();
  return byTool;
}

function spawnConfig(deps) {
  if (deps && deps.config) return deps.config;
  const config = (deps && deps.configModule) || lazyRequire('../../src/config');
  try {
    return config ? config.loadConfig().config : {};
  } catch {
    return {};
  }
}

function recordedModelStat(rec) {
  const stats = (rec && rec.modelStats) || {};
  const pick = (s) => (s && Number.isFinite(s.count) && s.count >= 3 ? s : null);
  return pick(stats.best) || pick(stats.configured)
    || (stats.configured && Number.isFinite(stats.configured.passRate) ? stats.configured : null)
    || (stats.best && Number.isFinite(stats.best.passRate) ? stats.best : null);
}

// `GET /agents/api/recommend` -> the advisor's empirical pick plus the menus.
function recommend(task, kind, deps = {}) {
  const advisor = deps.advisor || lazyRequire('../../src/advisor');
  if (!advisor || typeof advisor.recommend !== 'function') {
    return { ok: false, status: 500, error: 'advisor unavailable' };
  }
  const text = typeof task === 'string' ? task : '';
  const requestedKind = typeof kind === 'string' && kind.trim() ? kind.trim() : null;
  const opts = {};
  if (requestedKind) opts.kind = requestedKind;
  if (deps.config) opts.config = deps.config;
  let rec;
  try {
    rec = advisor.recommend(text, null, null, opts);
  } catch (err) {
    return { ok: false, status: 400, error: err && err.message ? err.message : 'recommend failed' };
  }
  const stat = recordedModelStat(rec);
  const empirical = rec.empirical || null;
  const passRate = stat && Number.isFinite(stat.passRate) ? stat.passRate
    : (empirical && Number.isFinite(empirical.passRate) ? empirical.passRate : null);
  const avgCostUsd = stat && Number.isFinite(stat.avgCost) ? stat.avgCost
    : (empirical && Number.isFinite(empirical.avgCost) ? empirical.avgCost : null);

  const t3Available = t3IsAvailable(deps);
  const providers = t3Available ? t3ProviderChoices(deps) : [];
  const selected = typeof deps.selectedTool === 'string' && deps.selectedTool.trim()
    ? deps.selectedTool.trim() : null;
  const chosenTool = selected || rec.recommendedTool || null;
  const recommended = {
    tool: chosenTool,
    model: rec.recommendedModel || null,
    effort: rec.recommendedEffort || null,
    tier: rec.recommendedTier || null,
    host: 'ovh',
    passRate,
    avgCostUsd,
    rationale: rec.rationale || null,
  };
  if (chosenTool === 't3') {
    const pick = t3DefaultPick(providers, recommended.effort);
    recommended.t3Provider = pick ? pick.provider : null;
    recommended.t3Options = pick ? pick.options : [];
    if (pick && pick.model) recommended.model = pick.model;
  }

  const tools = SPAWN_DIRECT_TOOLS.slice();
  if (t3Available) tools.push('t3');
  const choices = {
    tools,
    efforts: SPAWN_EFFORTS.slice(),
    hosts: SPAWN_HOSTS.slice(),
    modelsByTool: spawnModelsByTool(spawnConfig(deps)),
  };
  if (t3Available) choices.t3Providers = providers;

  return {
    ok: true,
    kind: rec.kind,
    recommended,
    choices,
  };
}

function liveWorkerCount(roostrStateDir, host = null) {
  return listWorkers(roostrStateDir).filter((w) => (
    w && w.state === 'working' && (!host || w.host === host)
  )).length;
}

function swapUsedPct() {
  const mem = readHostMem();
  if (!Number.isFinite(mem.swapTotalKb) || mem.swapTotalKb <= 0 || !Number.isFinite(mem.swapUsedKb)) {
    return null;
  }
  return (mem.swapUsedKb / mem.swapTotalKb) * 100;
}

// The governor gate. Prefers governor.canSpawn (the spawn-policy synonym), then
// checkPaneSpawn, then a local swap check if src/governor.js is unavailable.
function canSpawn(roostrStateDir, input = {}, deps = {}) {
  const placement = input.placement === 'mac' ? 'mac' : 'ovh';
  if (placement === 'mac' && !(typeof input.placementReason === 'string' && input.placementReason.trim())) {
    return { allowed: false, reason: 'mac placement requires macReason', fallback: 'ovh' };
  }
  let governor = deps.governor;
  if (governor === undefined) governor = lazyRequire('../../src/governor');
  const ctx = {
    config: input.config,
    placement,
    host: input.host || placement,
    placementReason: input.placementReason,
    livePaneCount: Number.isFinite(input.livePaneCount)
      ? input.livePaneCount
      : liveWorkerCount(roostrStateDir, 'mac'),
    swapUsedPct: Number.isFinite(input.swapUsedPct) ? input.swapUsedPct : swapUsedPct(),
  };
  if (governor && typeof governor.canSpawn === 'function') {
    try {
      return governor.canSpawn(ctx);
    } catch (err) {
      return { allowed: false, reason: err && err.message ? err.message : 'governor error' };
    }
  }
  if (governor && typeof governor.checkPaneSpawn === 'function') {
    try {
      return governor.checkPaneSpawn(ctx);
    } catch (err) {
      return { allowed: false, reason: err && err.message ? err.message : 'governor error' };
    }
  }
  if (ctx.swapUsedPct !== null && ctx.swapUsedPct >= 80) {
    return { allowed: false, reason: 'swap pressure threshold exceeded', fallback: 'headless' };
  }
  return { allowed: true, reason: null };
}

function optionalName(body, key) {
  const raw = body[key];
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: `${key} must be a string` };
  const value = normalizeName(raw);
  if (value === null) return { ok: false, error: `invalid ${key}` };
  return { ok: true, value };
}

// `POST /agents/api/spawn` -> validate the pick, pass the governor, run the
// detached headless worker, and return its registered row.
async function spawnWorker(roostrStateDir, body, deps = {}) {
  if (!isPlainObject(body)) return { ok: false, status: 400, error: 'body must be an object' };

  const task = typeof body.task === 'string' ? normalizeName(body.task) : null;
  if (!task) return { ok: false, status: 400, error: 'task is required' };
  if (task.length > SPAWN_TASK_MAX) {
    return { ok: false, status: 400, error: `task exceeds ${SPAWN_TASK_MAX} characters` };
  }

  const fields = {};
  for (const key of ['owner', 'kind', 'tool', 'model', 'effort', 'host', 'macReason', 'cwd', 't3Provider']) {
    const picked = optionalName(body, key);
    if (!picked.ok) return { ok: false, status: 400, error: picked.error };
    fields[key] = picked.value;
  }

  const tool = fields.tool || fields.kind;
  if (tool && !SPAWN_TOOLS.includes(tool)) {
    return { ok: false, status: 400, error: `disallowed tool: ${tool}` };
  }
  if (fields.effort && !SPAWN_EFFORTS.includes(fields.effort)) {
    return { ok: false, status: 400, error: `disallowed effort: ${fields.effort}` };
  }
  const host = fields.host || 'ovh';
  if (!SPAWN_HOSTS.includes(host)) {
    return { ok: false, status: 400, error: `disallowed host: ${host}` };
  }
  if (host === 'mac' && !fields.macReason) {
    return { ok: false, status: 400, error: 'macReason is required for host=mac' };
  }
  if (fields.model && fields.model.length > SPAWN_MODEL_MAX) {
    return { ok: false, status: 400, error: `model exceeds ${SPAWN_MODEL_MAX} characters` };
  }
  if (fields.cwd) {
    let real;
    try {
      real = fs.realpathSync(fields.cwd);
    } catch {
      return { ok: false, status: 400, error: `cwd does not exist: ${fields.cwd}` };
    }
    const roots = (deps.allowedRoots || [process.cwd()]).map((root) => {
      try {
        return fs.realpathSync(root);
      } catch {
        return null;
      }
    }).filter(Boolean);
    const inside = roots.some((root) => real === root || real.startsWith(root + path.sep));
    if (!inside) {
      return { ok: false, status: 400, error: `cwd is outside the allowed roots: ${real}` };
    }
    fields.cwd = real;
  }

  let t3Provider = null;
  let t3Options = null;
  if (tool === 't3') {
    t3Provider = fields.t3Provider;
    if (!t3Provider) {
      return { ok: false, status: 400, error: 't3Provider is required for tool=t3' };
    }
    if (t3Provider.length > T3_PROVIDER_MAX) {
      return { ok: false, status: 400, error: `t3Provider exceeds ${T3_PROVIDER_MAX} characters` };
    }
    if (!fields.model) {
      return { ok: false, status: 400, error: 'model is required for tool=t3' };
    }
    const picked = pickStringList(body, null, 't3Options', { maxItems: T3_OPTIONS_MAX });
    if (!picked.ok) return { ok: false, status: 400, error: picked.error };
    t3Options = picked.value || [];
  }

  const gate = canSpawn(
    roostrStateDir,
    { placement: host, host, placementReason: fields.macReason, config: deps.governorConfig || configuredGovernor() },
    deps
  );
  if (!gate.allowed) {
    return {
      ok: false,
      status: 429,
      error: gate.reason || 'spawn refused by the governor',
      fallback: gate.fallback || null,
    };
  }

  const runner = (deps.runner) || lazyRequire('../../src/runner');
  const spawnHeadless = deps.spawnHeadless
    || (runner && runner.spawnHeadless)
    || null;
  if (typeof spawnHeadless !== 'function') {
    return { ok: false, status: 500, error: 'runner unavailable' };
  }

  const paths = registryPaths(roostrStateDir);
  const opts = {
    kind: tool || 'opencode',
    task,
    model: fields.model,
    effort: fields.effort,
    owner: fields.owner,
    host,
    placement: host,
    placementReason: fields.macReason,
    cwd: fields.cwd || process.cwd(),
  };
  if (tool === 't3') {
    opts.t3Provider = t3Provider;
    opts.t3Options = t3Options;
  }
  if (paths.dir) {
    opts.registryFile = paths.registryPath;
    opts.logsDir = paths.logsDir;
  }

  // The run id exists before the launch, so ROOSTR_RUN_ID, the registry row
  // and the ledger row agree.
  const runId = crypto.randomUUID();
  opts.runId = runId;
  const at = new Date().toISOString();

  let result;
  try {
    result = await spawnHeadless(opts, deps.runnerDeps || {});
  } catch (err) {
    return { ok: false, status: 502, error: err && err.message ? err.message : 'spawn failed' };
  }
  if (!result || result.error) {
    return { ok: false, status: 502, error: (result && result.error) || 'spawn failed' };
  }

  // The worker is already running: a lost row is reported, never fatal.
  try {
    const ledger = deps.ledger || lazyRequire('../../src/ledger');
    const record = ledger && (ledger.recordSpawn || ledger.spawn);
    if (typeof record !== 'function') throw new Error('ledger unavailable');
    record({
      runId,
      at,
      paneId: result.id,
      task,
      role: 'worker',
      // `kind` doubles as the tool when no tool is given.
      kind: fields.tool ? fields.kind : null,
      tool: opts.kind,
      model: fields.model,
      effort: fields.effort,
      t3Options,
    }, paths.dir ? path.join(paths.dir, 'orchestration.jsonl') : undefined);
  } catch (err) {
    (deps.stderr || process.stderr).write(`roostr dashboard: spawn row not written for ${result.id}: ${err.message}\n`);
  }

  const worker = listWorkers(roostrStateDir).find((w) => w && w.id === result.id) || {
    id: result.id,
    runId,
    pid: result.pid,
    command: result.command,
    logFile: result.logFile,
    state: result.state || 'working',
    owner: fields.owner,
    host,
    task,
    kind: tool || 'opencode',
    model: fields.model,
    effort: fields.effort,
    t3Provider: tool === 't3' ? t3Provider : null,
    t3Options: tool === 't3' ? t3Options : null,
    mode: 'headless',
    source: 'reported',
  };
  return { ok: true, worker, runId };
}

module.exports = {
  ID_RE,
  VALID_STATES,
  VALID_MODES,
  DEFAULT_LOG_LINES,
  MAX_LOG_LINES,
  registryPaths,
  isValidWorkerId,
  hashToken,
  authenticateToken,
  authenticateTokenInfo,
  buildWorkerRecord,
  registerWorker,
  updateWorkerStatus,
  listWorkers,
  getRegistrySnapshot,
  readHostMem,
  readClosedSessions,
  appendClosedSession,
  tailWorkerLog,
  reapWorkerProcess,
  readProcTable,
  normalizeCommand,
  SPAWN_TOOLS,
  SPAWN_DIRECT_TOOLS,
  SPAWN_EFFORTS,
  SPAWN_HOSTS,
  t3IsAvailable,
  resetT3AvailabilityCache,
  t3EffortOptions,
  recommend,
  canSpawn,
  spawnWorker,
};

'use strict';
// MuseSight memory wiring: recall relevant memories into a worker brief and
// retain a short outcome when a task reaches `done` or `blocked`.
//
// The wiring is deliberately fail-soft. Recall never throws and never blocks a
// dispatch: it runs on a 4 s budget and returns at most 5 memories / 1,200
// chars. Retain is fire-and-forget; a failed write spools to
// ~/.roostr/memory-spool.jsonl and a bounded batch is replayed before the next
// retain. A bank the server says does not exist is never written to, because
// the server would create it on first write. The base URL, token and bank come
// from config or the environment; nothing here hard-codes an endpoint, and an
// unconfigured URL means memory stays off.

const fs = require('fs');
const path = require('path');
const stateDir = require('./state-dir');
const config = require('./config');

const DEFAULTS = {
  bankPrefix: 'coding-agent::',
  recallTimeoutMs: 4000,
  retainTimeoutMs: 10000,
  maxMemories: 5,
  maxChars: 1200,
  retainMaxChars: 600,
};

// How long a bank-existence answer is trusted. A missing bank is re-checked
// sooner, so creating it takes effect quickly.
const BANK_TTL_MS = { present: 10 * 60 * 1000, missing: 60 * 1000 };

// Spool bounds: how much one retain replays, and how much an outage may keep.
const SPOOL = { replayMax: 20, maxAgeMs: 14 * 24 * 60 * 60 * 1000, maxLines: 500 };

const bankCache = new Map();

// Strip control characters and cap. Memory text is untrusted server data, so
// it never carries control sequences into a prompt or a ledger line.
function clean(value, max = 400) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, max);
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function httpUrl(value) {
  const raw = clean(value, 400).replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? raw : '';
  } catch {
    return '';
  }
}

function isDisabled(env) {
  const value = String((env && env.ROOSTR_MEMORY) || '').trim().toLowerCase();
  return value === 'off' || value === '0' || value === 'false' || value === 'no';
}

function nowMs(now) {
  if (typeof now === 'function') return new Date(now()).getTime();
  if (now instanceof Date) return now.getTime();
  return Date.now();
}

function nowIso(now) {
  return new Date(nowMs(now)).toISOString();
}

// ~/.roostr/memory-spool.jsonl. ROOSTR_MEMORY_SPOOL keeps tests hermetic.
function spoolPath() {
  return stateDir.resolvePath('memory-spool.jsonl', ['ROOSTR_MEMORY_SPOOL', 'CREW_BOARD_MEMORY_SPOOL']);
}

// A bank prefix is at most 40 chars with no whitespace. Empty is valid and
// means the bare repo name; anything else invalid falls back to the default.
function bankPrefixOf(value) {
  if (typeof value !== 'string' || value.length > 40 || /[\s\x00-\x1f\x7f-\x9f]/.test(value)) return DEFAULTS.bankPrefix;
  return value;
}

// The main checkout's name for a directory. A linked worktree has a `.git`
// file pointing into <main>/.git/worktrees/<name>, so it maps back to the
// repo it belongs to. Outside git the directory name is used.
function repoName(dir) {
  const start = path.resolve(dir || process.cwd());
  let current = start;
  for (;;) {
    const marker = path.join(current, '.git');
    try {
      const stat = fs.statSync(marker);
      if (stat.isFile()) {
        const target = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(marker, 'utf8'));
        const gitDir = target ? path.resolve(current, target[1]) : '';
        if (path.basename(path.dirname(gitDir)) === 'worktrees') {
          const common = path.dirname(path.dirname(gitDir));
          const owner = path.basename(common) === '.git' ? path.dirname(common) : common;
          return path.basename(owner).replace(/\.git$/, '');
        }
      }
      return path.basename(current);
    } catch {
      // No marker here (or it is unreadable): keep walking up.
    }
    const parent = path.dirname(current);
    if (parent === current) return path.basename(start);
    current = parent;
  }
}

// The default bank is <prefix><repo name>, the per-project bank rule.
function repoBank(dir, prefix) {
  return `${bankPrefixOf(prefix === undefined ? DEFAULTS.bankPrefix : prefix)}${repoName(dir) || 'roostr'}`;
}

// One resolved view of the memory settings. Explicit call options win over the
// config file, which wins over the environment; a URL can also arrive from the
// environment alone. `enabled` is false until a URL exists.
function settings(opts = {}) {
  const env = opts.env || process.env;
  let cfg = opts.config;
  if (cfg === undefined) cfg = config.loadConfig().config;
  const mem = (cfg && typeof cfg === 'object' && cfg.memory) || {};
  const envUrl = httpUrl(env.ROOSTR_MUSESIGHT_URL);
  const memUrl = httpUrl(mem.url);
  const explicitUrl = httpUrl(opts.url);
  const url = explicitUrl || envUrl || memUrl;
  const token = clean(firstDefined(opts.token, env.ROOSTR_MUSESIGHT_TOKEN, mem.token), 400);
  const bank = clean(firstDefined(opts.bank, mem.bank), 120);
  let enabled;
  if (opts.enabled !== undefined) enabled = Boolean(opts.enabled);
  else if (isDisabled(env)) enabled = false;
  else if (!url) enabled = false;
  else if (explicitUrl || envUrl) enabled = true;
  else enabled = mem.enabled !== false;
  return {
    enabled: Boolean(enabled),
    url,
    token,
    bank,
    bankPrefix: bankPrefixOf(firstDefined(opts.bankPrefix, mem.bankPrefix, DEFAULTS.bankPrefix)),
    hostTag: firstDefined(opts.hostTag, mem.hostTag) === true,
    recallTimeoutMs: positiveInt(firstDefined(opts.recallTimeoutMs, mem.recallTimeoutMs), DEFAULTS.recallTimeoutMs),
    retainTimeoutMs: positiveInt(firstDefined(opts.retainTimeoutMs, mem.retainTimeoutMs), DEFAULTS.retainTimeoutMs),
    maxMemories: positiveInt(firstDefined(opts.maxMemories, mem.maxMemories), DEFAULTS.maxMemories),
    maxChars: positiveInt(firstDefined(opts.maxChars, mem.maxChars), DEFAULTS.maxChars),
    retainMaxChars: positiveInt(firstDefined(opts.retainMaxChars, mem.retainMaxChars), DEFAULTS.retainMaxChars),
    spoolFile: clean(firstDefined(opts.spoolFile, mem.spoolFile), 400) || spoolPath(),
    fetch: opts.fetch,
    now: opts.now,
  };
}

function bankPath(bank, suffix) {
  return `/v1/default/banks/${encodeURIComponent(bank)}${suffix}`;
}

// The lean request shape from the MuseSight helper: low budget, 1000 tokens,
// observations preferred, entities off.
function recallPayload(query) {
  return {
    query,
    budget: 'low',
    max_tokens: 1000,
    prefer_observations: true,
    include: { entities: null },
  };
}

// POST/GET JSON with a hard timeout. The local timer wins even if a fetch
// implementation ignores the abort signal, so recall can never hang a dispatch.
async function requestJson(s, method, suffix, body, timeoutMs) {
  const fetchImpl = typeof s.fetch === 'function' ? s.fetch : globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
  const headers = { Accept: 'application/json' };
  if (s.token) headers.Authorization = `Bearer ${s.token}`;
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (controller) init.signal = controller.signal;
  let timer = null;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (controller) {
          try { controller.abort(); } catch { /* already gone */ }
        }
        reject(new Error(`MuseSight request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const res = await Promise.race([fetchImpl(`${s.url}${suffix}`, init), timeout]);
    if (!res || typeof res.ok !== 'boolean') throw new Error('MuseSight returned an invalid response');
    if (!res.ok) throw Object.assign(new Error(`MuseSight HTTP ${res.status}`), { status: res.status });
    const raw = await res.text();
    if (!raw || !raw.trim()) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error('MuseSight returned non-JSON');
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Whether the server has this bank: true, false, or null when it cannot say
// (down, slow or erroring). The stats read never creates a bank; a write would.
async function bankExists(bank, opts = {}) {
  const s = opts.settings || settings(opts);
  const key = `${s.url}\n${bank}`;
  const at = nowMs(s.now);
  const hit = bankCache.get(key);
  if (hit && at - hit.at < (hit.exists ? BANK_TTL_MS.present : BANK_TTL_MS.missing)) return hit.exists;
  let exists = null;
  try {
    await requestJson(s, 'GET', bankPath(bank, '/stats'), undefined, s.recallTimeoutMs);
    exists = true;
  } catch (e) {
    if (e && e.status === 404) exists = false;
  }
  if (exists === null) bankCache.delete(key);
  else bankCache.set(key, { exists, at });
  return exists;
}

function resetBankCache() {
  bankCache.clear();
}

function missingBankError(bank) {
  return `bank ${bank} does not exist`;
}

function coreText(value) {
  const head = value.includes(' | ') ? value.split(' | ')[0] : value;
  return head.replace(/\s+/g, ' ').trim().toLowerCase();
}

// Mirror the helper's relevance filter so padding results do not fill the
// budget. A result with no scores is kept (nothing to judge it by).
function relevant(result) {
  const scores = result && result.scores;
  if (!scores || typeof scores !== 'object') return true;
  const semantic = scores.semantic;
  const reranker = scores.reranker;
  if (semantic == null && reranker == null) return true;
  return (semantic != null && semantic >= 0.55) || (reranker != null && reranker >= 0.5);
}

// Dedupe, filter and trim to at most `maxMemories` lines / `maxChars` chars.
function selectMemories(data, maxMemories, maxChars) {
  const results = data && Array.isArray(data.results) ? data.results : [];
  const out = [];
  const seen = new Set();
  let used = 0;
  for (const result of results) {
    let value = typeof result === 'string'
      ? result
      : (result && typeof result.text === 'string' ? result.text : '');
    value = value.replace(/\s+/g, ' ').trim();
    if (!value) continue;
    const key = coreText(value);
    if (seen.has(key)) continue;
    seen.add(key);
    if (typeof result === 'object' && result && !relevant(result)) continue;
    let line = value;
    if (used + line.length > maxChars) {
      const room = maxChars - used;
      if (room < 40) break;
      line = `${line.slice(0, room - 3).trimEnd()}...`;
    }
    out.push(line);
    used += line.length;
    if (out.length >= maxMemories) break;
  }
  return out;
}

function formatBlock(memories) {
  if (!Array.isArray(memories) || !memories.length) return null;
  return `Relevant memory:\n${memories.map((m) => `- ${m}`).join('\n')}`;
}

// Recall never rejects. A disabled or empty call returns no block with no
// error; a failed or timed-out call returns `error` so the caller can note it.
async function recall(query, opts = {}) {
  let s;
  try {
    s = settings(opts);
  } catch (e) {
    return { ok: false, enabled: false, memories: [], block: null, error: e && e.message ? e.message : String(e) };
  }
  if (!s.enabled) return { ok: false, enabled: false, memories: [], block: null, error: null };
  const q = clean(query, 500);
  const bank = s.bank || repoBank(opts.cwd, s.bankPrefix);
  if (!q) return { ok: true, enabled: true, bank, memories: [], block: null, error: null };
  try {
    if (await bankExists(bank, { settings: s }) === false) {
      return { ok: false, enabled: true, bank, memories: [], block: null, error: missingBankError(bank), missingBank: bank };
    }
    const data = await requestJson(s, 'POST', bankPath(bank, '/memories/recall'), recallPayload(q), s.recallTimeoutMs);
    const memories = selectMemories(data, s.maxMemories, s.maxChars);
    return { ok: true, enabled: true, bank, memories, block: formatBlock(memories), error: null };
  } catch (e) {
    return { ok: false, enabled: true, bank, memories: [], block: null, error: e && e.message ? e.message : String(e) };
  }
}

// Async retain: the server answers once the item is queued, instead of after
// fact extraction, which takes far longer than the retain budget.
async function sendRetain(s, bank, content, tags, timeoutMs) {
  const item = { content };
  if (Array.isArray(tags) && tags.length) item.tags = tags;
  const data = await requestJson(s, 'POST', bankPath(bank, '/memories'), { items: [item], async: true }, timeoutMs);
  if (data && data.success === false) throw new Error('MuseSight reported success=false');
  return data;
}

function readSpool(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object' && typeof entry.content === 'string' && entry.content.trim()) out.push(entry);
    } catch {
      // A malformed spool line is dropped, never fatal.
    }
  }
  return out;
}

function writeSpool(file, entries) {
  try {
    if (!entries.length) {
      try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, { mode: 0o600 });
  } catch {
    // The spool is best effort; a local write failure never surfaces.
  }
}

// Apply the spool bounds: drop entries past the age limit, then the oldest
// over the line limit. An entry with no readable timestamp is kept.
function boundSpool(entries, at) {
  const fresh = entries.filter((entry) => {
    const written = Date.parse(entry.at);
    return !Number.isFinite(written) || at - written <= SPOOL.maxAgeMs;
  });
  const kept = fresh.slice(Math.max(0, fresh.length - SPOOL.maxLines));
  return { kept, droppedOld: entries.length - fresh.length, droppedOverflow: fresh.length - kept.length };
}

function appendSpool(file, entry) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  const bounded = boundSpool(readSpool(file), Date.parse(entry.at));
  if (bounded.droppedOld || bounded.droppedOverflow) writeSpool(file, bounded.kept);
  return bounded;
}

// A failure that says the server is unreachable or unwell, as opposed to one
// that is about this entry alone.
function serverDown(e) {
  return !e || !e.status || e.status >= 500;
}

// Replay a bounded batch of spooled retains. Entries for a bank that does not
// exist are dropped; the first sign the server is down ends the batch.
async function replaySpool(s, opts) {
  const result = { replayed: 0, remaining: 0, attempted: 0, droppedOld: 0, droppedOverflow: 0, droppedMissing: 0 };
  const entries = readSpool(s.spoolFile);
  if (!entries.length) return result;
  const bounded = boundSpool(entries, nowMs(s.now));
  result.droppedOld = bounded.droppedOld;
  result.droppedOverflow = bounded.droppedOverflow;
  const remaining = [];
  let stopped = false;
  for (const entry of bounded.kept) {
    if (stopped || result.attempted >= SPOOL.replayMax) {
      remaining.push(entry);
      continue;
    }
    result.attempted += 1;
    const bank = clean(entry.bank, 120) || s.bank || repoBank(opts.cwd, s.bankPrefix);
    if (await bankExists(bank, { settings: s }) === false) {
      result.droppedMissing += 1;
      continue;
    }
    try {
      await sendRetain(s, bank, clean(entry.content, s.retainMaxChars), Array.isArray(entry.tags) ? entry.tags : [], s.retainTimeoutMs);
      result.replayed += 1;
    } catch (e) {
      remaining.push(entry);
      if (serverDown(e)) stopped = true;
    }
  }
  result.remaining = remaining.length;
  writeSpool(s.spoolFile, remaining);
  return result;
}

// Fire-and-forget retain. The returned promise never rejects so a caller can
// detach it without an unhandled rejection. On failure the write is spooled; a
// write to a missing bank is dropped, since no retry can make it right.
async function retain(value, opts = {}) {
  let s;
  try {
    s = settings(opts);
  } catch (e) {
    return { ok: false, enabled: false, spooled: false, error: e && e.message ? e.message : String(e) };
  }
  if (!s.enabled) return { ok: false, enabled: false, spooled: false, error: null };
  const content = clean(value, s.retainMaxChars);
  if (!content) return { ok: false, enabled: true, spooled: false, error: null };
  const bank = s.bank || repoBank(opts.cwd, s.bankPrefix);
  const tags = Array.isArray(opts.tags)
    ? opts.tags.map((t) => clean(t, 80)).filter(Boolean).slice(0, 10)
    : [];
  let replay = { replayed: 0, remaining: 0 };
  try {
    replay = await replaySpool(s, opts);
  } catch {
    // A spool read hiccup must not stop the live retain.
  }
  const base = { enabled: true, bank, replayed: replay.replayed, replay };
  try {
    if (await bankExists(bank, { settings: s }) === false) {
      return { ...base, ok: false, spooled: false, dropped: true, missingBank: bank, error: missingBankError(bank) };
    }
    await sendRetain(s, bank, content, tags, s.retainTimeoutMs);
    return { ...base, ok: true, spooled: false, error: null };
  } catch (e) {
    let spooled = false;
    try {
      appendSpool(s.spoolFile, { at: nowIso(s.now), bank, content, tags });
      spooled = true;
    } catch {
      // A spool write failure is swallowed; the caller already has the error.
    }
    return { ...base, ok: false, spooled, error: e && e.message ? e.message : String(e) };
  }
}

module.exports = {
  DEFAULTS,
  BANK_TTL_MS,
  SPOOL,
  settings,
  bankPath,
  recallPayload,
  selectMemories,
  formatBlock,
  repoName,
  repoBank,
  bankExists,
  resetBankCache,
  readSpool,
  boundSpool,
  spoolPath,
  recall,
  retain,
};

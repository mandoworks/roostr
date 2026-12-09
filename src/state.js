'use strict';
// The small state dir roostr keeps: exact usage reports per pane, and the
// board's own memory (colour tag per pane, when each status started).
// Default ~/.roostr/state, override with ROOSTR_STATE_DIR / CREW_BOARD_STATE_DIR.

const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('./log');
const stateDirHelper = require('./state-dir');

// Monotonic counter for temp names: two writes in the same process and
// millisecond still get distinct temp files, and the random suffix keeps them
// apart across processes too.
let tmpSeq = 0;

function stateDir() {
  return stateDirHelper.resolvePath('state', ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR']);
}

// A worker id is either a Herdr pane id ("w11:p3") or a standalone headless
// worker id ("opencode-1a2b3c-abcdef"). Both fit the runner's id alphabet.
const WORKER_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function validWorkerId(id) {
  if (typeof id !== 'string') return false;
  if (!WORKER_ID_RE.test(id)) return false;
  if (id.includes('..')) return false;
  if (id.includes('/') || id.includes('\\')) return false;
  if (id.startsWith('.')) return false;
  return true;
}

// Kept as an alias: existing callers and tests pass either name.
const validPaneId = validWorkerId;

function paneFile(id) {
  const safe = String(id).replace(/_/g, '__').replace(/:/g, '_');
  return path.join(stateDir(), `${safe}.json`);
}

// When the pane entered its current status, written by the status event hook.
// Bad ids are rejected here too, so no caller can point it outside the state dir.
function eventFile(id) {
  if (!validWorkerId(id)) throw new Error('bad pane id');
  return path.join(stateDir(), 'events', `${id.replace(/:/g, '_')}.json`);
}

function readJson(file) {
  let fileExists = false;
  try {
    if (fs.existsSync(file)) {
      fileExists = true;
      const data = fs.readFileSync(file, 'utf8');
      return JSON.parse(data);
    }
  } catch (e) {
    if (fileExists) {
      log.warn(`corrupted state file ${file}, falling back to .bak`);
    }
    // Try backup if exists
    try {
      const bak = file + '.bak';
      if (fs.existsSync(bak)) {
        const data = fs.readFileSync(bak, 'utf8');
        return JSON.parse(data);
      }
    } catch (e2) {}
    return null;
  }
  return null;
}

// Write to a temp file and rename, so a reader never sees half a file.
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Keep backup of existing good file
  try {
    if (fs.existsSync(file)) {
      fs.copyFileSync(file, file + '.bak');
    }
  } catch (e) {}
  const tmp = `${file}.${process.pid}.${++tmpSeq}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Replace a task file's content: 2-space indent, and the mode it already has.
// A symlinked task file keeps its link; the target is what gets replaced.
function writeTaskFile(file, data) {
  let target = file;
  let mode = null;
  try {
    target = fs.realpathSync(file);
    mode = fs.statSync(target).mode & 0o7777;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${++tmpSeq}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  if (mode !== null) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, target);
}

// The one way to change an existing task file: lock, re-read, let `mutate`
// apply only its own change, write. `mutate` must be synchronous; returning
// false leaves the file untouched. Returns the content as it now stands.
function updateTaskFile(file, mutate) {
  let key = path.resolve(file);
  try {
    key = fs.realpathSync(key);
  } catch (e) {
    // A missing file fails on the read below.
  }
  return withFileLock(key, () => {
    const raw = JSON.parse(fs.readFileSync(key, 'utf8'));
    if (mutate(raw) !== false) writeTaskFile(key, raw);
    return raw;
  });
}

// Best-effort liveness check for a lock holder's pid. EPERM means the process
// exists but we may not signal it, which still counts as alive.
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Synchronous sleep so a lock waiter can back off without an async API.
function sleepMs(ms) {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

// Advisory lock around a read-modify-write on `file`. The lock is a sibling
// `<file>.lock` created with O_EXCL, holding { pid, at }. A lock whose holder
// pid is dead, or older than staleMs, is reclaimed; otherwise the caller waits
// up to timeoutMs before giving up. `fn` runs with the lock held and its return
// value is passed through.
const heldLocks = new Set();
// The creator writes its pid just after the exclusive create, so a lock that is
// still empty this soon is held, not abandoned.
const EMPTY_LOCK_GRACE_MS = 1000;

function withFileLock(file, fn, opts = {}) {
  // Reentrant inside one process: an outer mutation may call a helper that
  // also locks the same file, and POSIX advisory locks here are not recursive.
  if (heldLocks.has(file)) return fn();
  const timeoutMs = opts.timeoutMs === undefined ? 2500 : opts.timeoutMs;
  const staleMs = opts.staleMs === undefined ? 15000 : opts.staleMs;
  const lockPath = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const started = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder = null;
      let starting = false;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch (e2) {
        try {
          starting = Date.now() - fs.statSync(lockPath).mtimeMs < EMPTY_LOCK_GRACE_MS;
        } catch (e6) {
          if (e6.code === 'ENOENT') continue; // released meanwhile
          throw e6;
        }
      }
      const holderPid = holder && Number(holder.pid);
      const holderAt = holder && Number(holder.at);
      const dead = !holderPid || !pidAlive(holderPid);
      const stale = !holderAt || (Date.now() - holderAt) > staleMs;
      if (!starting && (dead || stale)) {
        try {
          fs.unlinkSync(lockPath);
        } catch (e3) {
          // Another waiter won the reclaim; loop and try again.
        }
        continue;
      }
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`timed out waiting for lock ${lockPath}`);
      }
      sleepMs(20);
    }
  }
  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
    heldLocks.add(file);
    return fn();
  } finally {
    heldLocks.delete(file);
    try {
      fs.closeSync(fd);
    } catch (e4) {}
    try {
      fs.unlinkSync(lockPath);
    } catch (e5) {}
  }
}

// Read-modify-write on a JSON file under the advisory lock, so concurrent
// processes cannot drop each other's updates. `fallback` is used when the file
// is missing or unreadable, and `mutatorFn(prev)` returns the next value.
function updateJson(file, fallback, mutatorFn) {
  return withFileLock(file, () => {
    const prev = readJson(file);
    const base = prev === null || prev === undefined ? fallback : prev;
    const next = mutatorFn(base);
    writeJson(file, next);
    return next;
  });
}

const load = readJson;
const save = writeJson;

module.exports = { stateDir, validWorkerId, validPaneId, paneFile, eventFile, readJson, writeJson, load, save, withFileLock, updateJson, writeTaskFile, updateTaskFile };

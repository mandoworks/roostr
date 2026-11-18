'use strict';
// src/board/viewer.js
// Standalone collapsible log-tail split and native CLI interactive TTY attach.
// Part of the modular board (zero external dependencies). See src/board.js for
// the backward-compatible barrel that re-exports every symbol.
//
// Two features live here:
//   * LogTailViewer  - watches ~/.roostr/logs/<workerId>.log via fs.watch and a
//     byte-offset fs.readSync into a bounded ring buffer, so the TUI can show
//     the tail of a worker's log in a collapsible right or bottom split panel
//     toggled with Enter or l.
//   * attachInteractiveSession - pauses the TUI (raw mode off on stdin/stdout),
//     hands the terminal to the worker's native CLI (`opencode --session <id>`,
//     `claude --resume <id>`, `kilo --session <id>`, `agy --session <id>`) with
//     stdio 'inherit', and restores the TUI when the user detaches.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const DEFAULT_MAX_LINES = 500;
const MAX_READ_BYTES = 64 * 1024;

class LogTailViewer {
  constructor(maxLines = DEFAULT_MAX_LINES) {
    this.maxLines = maxLines;
    this.workerId = null;
    this.logPath = null;
    this.offset = 0;
    this.partial = '';
    this.lines = [];
    this.watcher = null;
  }

  // Open a worker's log. Re-opening the same worker is a no-op; opening a new
  // one closes the previous watcher and replays from byte zero.
  open(workerId, logPath, onUpdate) {
    if (this.workerId === workerId && this.logPath === logPath) return;
    this.close();
    this.workerId = workerId;
    this.logPath = logPath || this.defaultLogPath(workerId);
    this.offset = 0;
    this.partial = '';
    this.lines = [];
    this._readNewBytes();
    try {
      this.watcher = fs.watch(this.logPath, () => {
        if (this._readNewBytes() && typeof onUpdate === 'function') onUpdate();
      });
      this.watcher.on('error', () => {});
    } catch {}
  }

  // Default conventional location: ~/.roostr/logs/<workerId>.log
  defaultLogPath(workerId, home = os.homedir()) {
    return path.join(home, '.roostr', 'logs', `${String(workerId).replace(/[^\w.-]+/g, '_')}.log`);
  }

  // Read any bytes appended since the last read into the ring buffer. Returns
  // true when the visible content changed.
  _readNewBytes() {
    if (!this.logPath) return false;
    let st;
    try {
      st = fs.statSync(this.logPath);
    } catch {
      return false;
    }
    // Truncation (log rotation) resets the view.
    if (st.size < this.offset) {
      this.offset = 0;
      this.partial = '';
      this.lines = [];
    }
    if (st.size === this.offset) return false;
    const len = Math.min(st.size - this.offset, MAX_READ_BYTES);
    const start = st.size - len;
    const buf = Buffer.allocUnsafe(len);
    let fd;
    try {
      fd = fs.openSync(this.logPath, 'r');
      const bytes = fs.readSync(fd, buf, 0, len, start);
      this.offset = start + bytes;
      const chunk = this.partial + buf.subarray(0, bytes).toString('utf8');
      const parts = chunk.split(/\r?\n/);
      this.partial = parts.pop() || '';
      for (const line of parts) this.lines.push(line.replace(ANSI_RE, ''));
      if (this.lines.length > this.maxLines) {
        this.lines.splice(0, this.lines.length - this.maxLines);
      }
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    }
  }

  // The last `height` lines, including any trailing unbuffered partial line.
  visibleLines(height) {
    this._readNewBytes();
    const all = this.partial ? [...this.lines, this.partial] : this.lines;
    return all.slice(-Math.max(1, height));
  }

  close() {
    if (this.watcher) {
      try { this.watcher.close(); } catch {}
      this.watcher = null;
    }
    this.workerId = null;
    this.logPath = null;
  }
}

// The native CLI invocation that resumes a worker's session in place.
function buildResumeArgv(worker) {
  const tool = String(worker.tool || 'opencode').toLowerCase();
  const sid = worker.sessionId || worker.session;
  if (!sid) return null;
  if (tool === 'claude') return { bin: 'claude', args: ['--resume', String(sid)] };
  if (tool === 'kilo') return { bin: 'kilo', args: ['--session', String(sid)] };
  if (tool === 'agy') return { bin: 'agy', args: ['--session', String(sid)] };
  return { bin: 'opencode', args: ['--session', String(sid)] };
}

// Pause the TUI, hand the terminal to the worker's CLI, then restore it.
// `hooks` accepts either { onBeforeSpawn, onAfterExit } or two functions
// (ttyPauseFn, ttyResumeFn), matching both documented call shapes.
function attachInteractiveSession(worker, hooks, resumeFn) {
  const opts = typeof hooks === 'function' ? { onBeforeSpawn: hooks, onAfterExit: resumeFn } : (hooks || {});
  const spec = buildResumeArgv(worker);
  if (!spec) return Promise.resolve({ ok: false, reason: 'No resumable sessionId on worker' });
  if (typeof opts.onBeforeSpawn === 'function') opts.onBeforeSpawn();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.bin, spec.args, { cwd: worker.cwd || process.cwd(), stdio: 'inherit' });
    } catch (err) {
      if (typeof opts.onAfterExit === 'function') opts.onAfterExit();
      return resolve({ ok: false, reason: err.message });
    }
    child.on('exit', (code, signal) => {
      if (typeof opts.onAfterExit === 'function') opts.onAfterExit();
      resolve({ ok: true, code, signal });
    });
    child.on('error', (err) => {
      if (typeof opts.onAfterExit === 'function') opts.onAfterExit();
      resolve({ ok: false, reason: err.message });
    });
  });
}

// Render the collapsible split panel as an array of display lines.
//   side 'right'  -> a vertical column of `width` cells, `height` lines tall
//   side 'bottom' -> a horizontal strip of `height` lines across `width` cells
// Returns [] when collapsed or when there is nothing to show.
function renderLogSplit(viewer, { width = 80, height = 24, side = 'bottom', ratio = 0.35, collapsed = false, title = null } = {}) {
  if (collapsed || !viewer) return [];
  const label = title || (viewer.workerId ? `logs: ${viewer.workerId}` : 'logs');
  if (side === 'right') {
    const panelWidth = Math.max(20, Math.min(width - 10, Math.round(width * ratio)));
    const rows = Math.max(3, height);
    const body = viewer.visibleLines(rows - 1);
    return fitPanel([`─ ${label} `.slice(0, panelWidth), ...body], panelWidth, rows);
  }
  const panelHeight = Math.max(3, Math.min(height - 5, Math.round(height * ratio)));
  const body = viewer.visibleLines(panelHeight - 1);
  return fitPanel([`─ ${label} `, ...body], width, panelHeight);
}

// Pad/truncate every line to exactly `cols` cells and clip to `rows` lines.
function fitPanel(lines, cols, rows) {
  const out = [];
  for (let i = 0; i < rows; i++) {
    const raw = lines[i] === undefined ? '' : String(lines[i]);
    out.push(raw.length > cols ? raw.slice(0, cols) : raw + ' '.repeat(cols - raw.length));
  }
  return out;
}

module.exports = {
  LogTailViewer,
  buildResumeArgv,
  attachInteractiveSession,
  renderLogSplit,
  fitPanel,
  DEFAULT_MAX_LINES,
};

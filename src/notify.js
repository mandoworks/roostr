'use strict';
// Push notification for a big decision waiting on a person.
//
// One Pushover-compatible POST (application/x-www-form-urlencoded with token,
// user, title, message, url, url_title) per big-decision approval. Configured
// under the config key `notify`; off unless `url`, `tokenCommand` and
// `userCommand` are all set. There is no default host.
//
// The token and user key are never stored: each comes from an argv array run
// with execFile (never a shell) at send time, so a secrets manager CLI can
// supply them and nothing is written to disk. They are never logged, returned
// or put in an error message.
//
// The message is safe on a lock screen: the kind of approval and the task
// count, never a command, title or path. A send is one attempt with a 5 second
// limit. Its failure is returned, never thrown, so it cannot fail the approval.

const { execFile } = require('node:child_process');

const SEND_TIMEOUT_MS = 5000;
const COMMAND_MAX_BYTES = 16 * 1024;

function isHttpUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function argvOf(value) {
  if (!Array.isArray(value) || !value.length) return null;
  if (!value.every((v) => typeof v === 'string' && v.length > 0)) return null;
  return value.slice();
}

// The usable settings, or null when notification is off.
function settings(notifyConfig) {
  const n = notifyConfig && typeof notifyConfig === 'object' ? notifyConfig : {};
  const url = isHttpUrl(n.url) ? n.url : '';
  const tokenCommand = argvOf(n.tokenCommand);
  const userCommand = argvOf(n.userCommand);
  if (!url || !tokenCommand || !userCommand) return null;
  return { url, tokenCommand, userCommand, linkUrl: isHttpUrl(n.linkUrl) ? n.linkUrl : '' };
}

// Run one secret command. Resolves to the trimmed stdout; rejects with a fixed
// message naming only which secret failed, never its output.
function readSecret(argv, which, deps = {}, timeoutMs = SEND_TIMEOUT_MS) {
  const run = deps.execFile || execFile;
  return new Promise((resolve, reject) => {
    try {
      run(argv[0], argv.slice(1), {
        shell: false, timeout: timeoutMs, maxBuffer: COMMAND_MAX_BYTES, windowsHide: true,
      }, (err, stdout) => {
        const value = err ? '' : String(stdout == null ? '' : stdout).trim();
        if (!value) return reject(new Error(`${which} command failed`));
        return resolve(value);
      });
    } catch {
      reject(new Error(`${which} command failed`));
    }
  });
}

// What a lock screen may show: the kind of approval and a count, nothing from
// the request itself.
function lockScreenText(approval) {
  const ctx = approval && approval.context && typeof approval.context === 'object' ? approval.context : {};
  if (ctx.kind === 'plan') {
    const n = Array.isArray(ctx.tasks) ? ctx.tasks.length : 0;
    return { title: 'Roostr: plan approval', message: `A plan with ${n} task${n === 1 ? '' : 's'} is waiting for your approval.` };
  }
  return { title: 'Roostr: approval needed', message: 'A big decision is waiting for your approval.' };
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (typeof onTimeout === 'function') onTimeout();
      reject(new Error('timed out'));
    }, ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Send one notification. Resolves to { ok, skipped?, status?, error? } and
// never rejects. `deps.fetchImpl` and `deps.execFile` are injectable for tests.
async function send(approval, notifyConfig, deps = {}) {
  const s = settings(notifyConfig);
  if (!s) return { ok: false, skipped: true };
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch unavailable' };
  const timeoutMs = Number(deps.timeoutMs) > 0 ? Number(deps.timeoutMs) : SEND_TIMEOUT_MS;
  const controller = new AbortController();
  const attempt = (async () => {
    const [token, user] = await Promise.all([
      readSecret(s.tokenCommand, 'token', deps, timeoutMs),
      readSecret(s.userCommand, 'user', deps, timeoutMs),
    ]);
    const text = lockScreenText(approval);
    const body = new URLSearchParams({
      token,
      user,
      title: text.title,
      message: text.message,
      url: s.linkUrl,
      url_title: 'Open approvals',
    });
    let res;
    try {
      res = await fetchImpl(s.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: controller.signal,
      });
    } catch {
      throw new Error('send failed');
    }
    const status = res ? Number(res.status) || 0 : 0;
    // Drain the body so the socket is released; its content is not used.
    try { if (res && typeof res.text === 'function') await res.text(); } catch { /* ignored */ }
    return status >= 200 && status < 300 ? { ok: true, status } : { ok: false, status, error: `http ${status}` };
  })();
  try {
    return await withTimeout(attempt, timeoutMs, () => controller.abort());
  } catch (err) {
    // Only fixed messages reach here; no secret is ever part of one.
    const msg = err && /^(token|user) command failed$|^send failed$|^timed out$/.test(err.message) ? err.message : 'send failed';
    return { ok: false, error: msg };
  } finally {
    attempt.catch(() => {});
  }
}

module.exports = { SEND_TIMEOUT_MS, settings, send, lockScreenText };

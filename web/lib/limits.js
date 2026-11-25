'use strict';

// Per-caller token buckets for the public tier. No dependency: the buckets are
// a Map keyed by caller, and an idle entry is dropped after fifteen minutes so
// a scan of many addresses cannot grow the process without bound.
//
// A bucket is capacity `burst`, refilled at `limit` tokens per minute. A
// request that finds less than one token is refused with the whole seconds
// until the next token, which the caller sends as Retry-After.
//
// The IP is the first `x-forwarded-for` hop because the box terminates TLS in
// Caddy and its own socket address is always the bridge; the raw socket is the
// fallback for a direct request.

const WINDOW_MS = 60 * 1000;
const IDLE_MS = 15 * 60 * 1000;
const SWEEP_MS = 60 * 1000;

const ANON = { limit: 120, burst: 40, windowMs: WINDOW_MS };
const USER = { limit: 300, burst: 60, windowMs: WINDOW_MS };
const CONTRIBUTE = { limit: 30, burst: 10, windowMs: WINDOW_MS };

function clientIp(req) {
  const forwarded = String((req && req.headers && req.headers['x-forwarded-for']) || '')
    .split(',')[0]
    .trim();
  if (forwarded) return forwarded;
  const socket = req && req.socket && req.socket.remoteAddress;
  return socket ? String(socket).trim() : 'unknown';
}

function createLimiter({ now = () => Date.now() } = {}) {
  const buckets = new Map();
  let lastSweep = now();

  function sweep(nowMs) {
    for (const [key, entry] of buckets) {
      if (nowMs - entry.seen >= IDLE_MS) buckets.delete(key);
    }
    lastSweep = nowMs;
  }

  function fill(key, rule, nowMs) {
    const entry = buckets.get(key);
    if (!entry) {
      const fresh = { tokens: rule.burst, seen: nowMs };
      buckets.set(key, fresh);
      return fresh;
    }
    const elapsed = nowMs - entry.seen;
    if (elapsed > 0) {
      entry.tokens = Math.min(rule.burst, entry.tokens + (elapsed / 1000) * (rule.limit / 60));
      entry.seen = nowMs;
    }
    return entry;
  }

  function consume(key, rule, nowMs = now()) {
    if (nowMs - lastSweep >= SWEEP_MS) sweep(nowMs);
    const entry = fill(key, rule, nowMs);
    if (entry.tokens >= 1) {
      entry.tokens -= 1;
      return { ok: true, remaining: Math.floor(entry.tokens) };
    }
    const missing = 1 - entry.tokens;
    const perSecond = rule.limit / 60;
    return { ok: false, retryAfter: Math.max(1, Math.ceil(missing / perSecond)) };
  }

  return { consume, sweep, buckets };
}

module.exports = {
  WINDOW_MS,
  IDLE_MS,
  SWEEP_MS,
  ANON,
  USER,
  CONTRIBUTE,
  clientIp,
  createLimiter,
};

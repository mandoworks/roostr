'use strict';

// A short-lived whole-response cache for the public aggregate pages. The point
// is to keep the pool of four from re-running the same window-function query
// for every visitor, so only pages that are identical for everyone are stored:
// the leaderboard, patterns, insights and model pages, keyed by path plus
// query. Signed-in and auth responses are never stored.
//
// A fresh entry is served for fifteen seconds. For thirty seconds after that it
// is still served while the caller refreshes it in the background, which is the
// same contract the `stale-while-revalidate` header advertises downstream.

const TTL_MS = 15 * 1000;
const STALE_MS = 30 * 1000;
const MAX_ENTRIES = 500;
const CACHE_CONTROL = 'public, max-age=15, stale-while-revalidate=30';

const HOP_HEADERS = new Set(['set-cookie', 'connection', 'transfer-encoding', 'content-length']);

function createCache({ ttlMs = TTL_MS, staleMs = STALE_MS, now = () => Date.now() } = {}) {
  const entries = new Map();

  function read(key) {
    const entry = entries.get(key);
    if (!entry) return { state: 'miss' };
    const age = now() - entry.at;
    if (age <= ttlMs) return { state: 'fresh', entry };
    if (age <= ttlMs + staleMs) return { state: 'stale', entry };
    entries.delete(key);
    return { state: 'miss' };
  }

  function write(key, value) {
    if (!entries.has(key) && entries.size >= MAX_ENTRIES) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [candidate, entry] of entries) {
        if (entry.at < oldestAt) {
          oldestAt = entry.at;
          oldestKey = candidate;
        }
      }
      if (oldestKey !== null) entries.delete(oldestKey);
    }
    const entry = { status: value.status, headers: value.headers, body: value.body, at: now() };
    entries.set(key, entry);
    return entry;
  }

  function clear() {
    entries.clear();
  }

  return { read, write, clear, entries };
}

// A stand-in for the http response while a cacheable route renders, so the
// route can keep calling sendJson/sendHtml unchanged. `end` buffers the body
// instead of writing it to the socket.
function createCapture() {
  const headers = Object.create(null);
  const chunks = [];
  const capture = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    getHeader(name) {
      return headers[String(name).toLowerCase()];
    },
    removeHeader(name) {
      delete headers[String(name).toLowerCase()];
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      capture.headersSent = true;
      capture.writableEnded = true;
    },
  };
  capture.snapshot = () => {
    const copy = {};
    for (const [name, value] of Object.entries(headers)) {
      if (!HOP_HEADERS.has(name)) copy[name] = value;
    }
    return { status: capture.statusCode, headers: copy, body: Buffer.concat(chunks) };
  };
  return capture;
}

function replay(res, method, entry) {
  res.statusCode = entry.status;
  for (const [name, value] of Object.entries(entry.headers || {})) res.setHeader(name, value);
  res.setHeader('Cache-Control', CACHE_CONTROL);
  res.end(method === 'HEAD' ? undefined : entry.body);
}

module.exports = {
  TTL_MS,
  STALE_MS,
  MAX_ENTRIES,
  CACHE_CONTROL,
  createCache,
  createCapture,
  replay,
};

'use strict';
// HTTP surface for the Web models screen. One read endpoint and two writes,
// mounted under /agents/api/models by app.js. All three sit behind the passkey
// session; the POSTs additionally carry the usual CSRF header and Origin.
//
// Validation and config writes live in src/model-stats.js so the TUI and the
// Web UI share one source of truth. This file is only request/response mapping.

const modelStats = require('../../src/model-stats');

const GET_PATH = '/agents/api/models';
const PIN_PATH = '/agents/api/models/pin';
const DISABLE_PATH = '/agents/api/models/disable';

function createModelsBridge(deps = {}) {
  const options = { ...deps };
  return {
    matches(pathname) {
      return pathname === GET_PATH || pathname === PIN_PATH || pathname === DISABLE_PATH;
    },

    // Returns { status, body } and never throws. A missing session is a 401 so
    // the route behaves the same when called without the app's auth gate.
    async handle({ method, pathname, body, session } = {}) {
      if (!session) return { status: 401, body: { error: 'unauthorized' } };

      if (pathname === GET_PATH) {
        if (method !== 'GET' && method !== 'HEAD') {
          return { status: 405, body: { error: 'method not allowed' } };
        }
        try {
          return { status: 200, body: await modelStats.buildModelReport(options) };
        } catch (err) {
          return { status: 500, body: { error: err && err.message ? err.message : 'report failed' } };
        }
      }

      if (method !== 'POST') {
        return { status: 405, body: { error: 'method not allowed' } };
      }

      if (pathname === PIN_PATH) {
        const result = modelStats.pinModel(body, options);
        if (!result.ok) {
          const { ok, ...rest } = result;
          return { status: rest.status || 400, body: { ...rest, status: undefined } };
        }
        const { ok, ...rest } = result;
        return { status: 200, body: { ok: true, ...rest } };
      }

      const result = modelStats.disableModel(body, options);
      if (!result.ok) {
        const { ok, ...rest } = result;
        return { status: rest.status || 400, body: { ...rest, status: undefined } };
      }
      const { ok, ...rest } = result;
      return { status: 200, body: { ok: true, ...rest } };
    },
  };
}

module.exports = {
  GET_PATH,
  PIN_PATH,
  DISABLE_PATH,
  createModelsBridge,
};

'use strict';

// Read-only Web bridge for the Active sessions failsafe view.
//
// A thin adapter over src/active-sessions.js scoped to a roostrStateDir. The
// registry is the only source, so the endpoint keeps answering after the board
// or Herdr is gone. Nothing is executed from here.

const activeSessions = require('../../src/active-sessions');

function createActiveSessionsBridge(deps = {}) {
  const roostrStateDir = typeof deps.roostrStateDir === 'string' ? deps.roostrStateDir.trim() : '';
  const options = roostrStateDir ? { dir: roostrStateDir } : {};
  if (deps.now !== undefined) options.now = deps.now;

  function list({ limit = null } = {}) {
    return activeSessions.listActiveSessions({ ...options, limit });
  }

  return {
    options,
    list,
  };
}

module.exports = {
  createActiveSessionsBridge,
};

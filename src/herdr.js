'use strict';
// Compatibility shim.
//
// The Herdr CLI adapter is demoted to an optional viewer and now lives in
// src/viewers/herdr.js. This module re-exports it so every existing caller
// keeps working, and requiring this file never touches Herdr. It stays
// loadable when herdr is stopped or uninstalled; a caller that wants to make a
// live call should ask `isAvailable()` first, which never throws.

module.exports = require('./viewers/herdr');

'use strict';
// Per-CLI capability matrix for headless and pane workers. Zero external
// dependencies (Node.js builtins only).

const { execFile } = require('child_process');

const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

const CAPABILITIES = Object.freeze({
  agy: Object.freeze({
    modelFlag: '--model',
    effortFlag: '--effort',
    effortValues: Object.freeze(['low', 'medium', 'high']),
    resumeFlag: '--conversation',
    reportsCost: false,
    reportsTokens: false,
    readDetection: 'log',
  }),
  claude: Object.freeze({
    modelFlag: '--model',
    effortFlag: '--effort',
    effortValues: Object.freeze(['low', 'medium', 'high', 'max']),
    resumeFlag: '--resume',
    reportsCost: true,
    reportsTokens: true,
    readDetection: 'json-events',
  }),
  opencode: Object.freeze({
    modelFlag: '--model',
    effortFlag: null,
    effortValues: Object.freeze([]),
    resumeFlag: '--session',
    reportsCost: false,
    reportsTokens: false,
    readDetection: 'log',
  }),
  kilo: Object.freeze({
    modelFlag: '--model',
    effortFlag: null,
    effortValues: Object.freeze([]),
    resumeFlag: '--session',
    reportsCost: false,
    reportsTokens: false,
    readDetection: 'log',
  }),
  codex: Object.freeze({
    modelFlag: '--model',
    effortFlag: '-c',
    effortFormat: 'model_reasoning_effort=%s',
    effortValues: Object.freeze(['low', 'medium', 'high', 'xhigh']),
    resumeSubcommand: 'resume',
    reportsCost: false,
    reportsTokens: true,
    readDetection: 'json-events',
  }),
  t3: Object.freeze({
    modelFlag: null,
    effortFlag: null,
    effortValues: Object.freeze([]),
    resumeFlag: null,
    reportsCost: false,
    reportsTokens: false,
    readDetection: 'log',
  }),
  custom: Object.freeze({
    modelFlag: null,
    effortFlag: null,
    effortValues: Object.freeze([]),
    resumeFlag: null,
    reportsCost: false,
    reportsTokens: false,
    readDetection: 'log',
  }),
});

function normalizeTool(tool) {
  if (typeof tool !== 'string') return '';
  return tool.trim().toLowerCase();
}

function getCapability(tool) {
  const key = normalizeTool(tool);
  if (!key || !Object.prototype.hasOwnProperty.call(CAPABILITIES, key)) return null;
  return CAPABILITIES[key];
}

function supportsEffort(tool, effort) {
  const cap = getCapability(tool);
  if (!cap || !cap.effortFlag || !Array.isArray(cap.effortValues) || cap.effortValues.length === 0) {
    return false;
  }
  if (effort === undefined || effort === null) return true;
  if (typeof effort !== 'string') return false;
  const norm = effort.trim().toLowerCase();
  if (!norm) return false;
  return cap.effortValues.includes(norm);
}

function effectiveEffort(tool, effort) {
  if (typeof effort !== 'string') return null;
  const norm = effort.trim().toLowerCase();
  if (!norm || !EFFORT_LEVELS.includes(norm)) return null;

  const cap = getCapability(tool);
  if (!cap || !cap.effortFlag || !Array.isArray(cap.effortValues) || cap.effortValues.length === 0) {
    return null;
  }
  if (cap.effortValues.includes(norm)) return norm;

  // Map or clamp top-tier aliases (xhigh <-> max) to the closest supported level.
  if (norm === 'max' && cap.effortValues.includes('xhigh')) return 'xhigh';
  if (norm === 'xhigh' && cap.effortValues.includes('max')) return 'max';
  if ((norm === 'max' || norm === 'xhigh') && cap.effortValues.includes('high')) return 'high';
  return null;
}

function supportedTools() {
  return Object.keys(CAPABILITIES);
}

function probeTool(tool, deps = {}) {
  const key = normalizeTool(tool);
  const cap = getCapability(key);
  if (!cap) {
    return Promise.resolve({
      tool: key || null,
      bin: null,
      available: false,
      version: null,
      capability: null,
      error: 'unknown tool',
    });
  }

  const bin = deps.bin || (key === 'custom' ? null : key);
  if (!bin) {
    return Promise.resolve({
      tool: key,
      bin: null,
      available: false,
      version: null,
      capability: cap,
      error: 'custom tool has no fixed binary',
    });
  }

  const execFn = deps.execFile || execFile;
  const timeout = Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : 2000;

  return new Promise((resolve) => {
    try {
      execFn(bin, ['--version'], { timeout }, (error, stdout, stderr) => {
        if (error) {
          resolve({
            tool: key,
            bin,
            available: false,
            version: null,
            capability: cap,
            error: error && error.message ? error.message : String(error),
          });
          return;
        }
        const raw = String(stdout || stderr || '').trim();
        const version = raw ? raw.split(/\r?\n/)[0].trim() : null;
        resolve({
          tool: key,
          bin,
          available: true,
          version,
          capability: cap,
        });
      });
    } catch (err) {
      resolve({
        tool: key,
        bin,
        available: false,
        version: null,
        capability: cap,
        error: err && err.message ? err.message : String(err),
      });
    }
  });
}

module.exports = {
  CAPABILITIES,
  getCapability,
  supportsEffort,
  effectiveEffort,
  supportedTools,
  probeTool,
};

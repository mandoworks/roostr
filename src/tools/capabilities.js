'use strict';
// Per-CLI capability matrix for headless and pane workers. Zero external
// dependencies (Node.js builtins only).

const { execFile } = require('child_process');

const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

// Per-model reasoning-effort levels. The tool table below says whether a CLI can
// carry an effort at all; this table says which efforts a given model accepts.
// A harness that owns model selection (dsh) has no --model/--effort flag: both
// come from a patch overlay, so the model is what constrains the effort.
//
// Model ids arrive provider-prefixed (`explabs/deepseek-v4.1-flash`) or bare
// (`deepseek-v4.1-flash`); both normalise to the bare id. A model that is not
// listed carries no per-model constraint and falls back to the tool table.
const MODEL_EFFORT_VALUES = Object.freeze({
  'deepseek-v4.1-flash': Object.freeze(['low', 'high', 'max']),
  'deepseek-v4-pro': Object.freeze(['high', 'max']),
  'claude-sonnet': Object.freeze(['low', 'medium', 'high', 'max']),
});

// A worker's environment is an allow-list: BASE_ENV for every worker, plus the
// TOOL_ENV entry of its tool, plus `workerEnv.pass` from the user config. A name
// is an exact variable name, or a prefix ending in `*`.
const BASE_ENV = Object.freeze([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'TZ',
  'LANG', 'LANGUAGE', 'LC_*', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'XDG_*',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'T3_BIN_PATH', 'T3CODE_HOME', 'T3CODE_THREAD_ID', 'T3CODE_PROJECT_ROOT', 'T3CODE_WORKTREE_PATH',
  'HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID', 'HERDR_SOCKET_PATH',
]);

// Roostr's own variables also pass, except the ones that hold a credential (a
// relay admin token, a memory token) or say where one is kept. Those need a tool
// entry or the config.
const ROOSTR_ENV = Object.freeze(['ROOSTR_*', 'CREW_BOARD_*']);
const SECRET_NAME_RE = /(_(TOKEN|KEY|SECRET|PASSWORD|COOKIE|CREDENTIAL)S?(_FILE)?|_SECRETS_DIR)$/i;

// These tie a process to the session that launched it (its message socket and
// token, its identity). A worker never inherits them unless the user config
// names them, even though claude also receives CLAUDE_CODE_*.
const PARENT_SESSION_ENV = Object.freeze([
  'CLAUDE_CODE_MESSAGING_*', 'CLAUDE_CODE_SESSION_*', 'CLAUDE_CODE_CHILD_*',
]);

// opencode and kilo route to whichever provider the model names.
const PROVIDER_KEY_ENV = Object.freeze([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY', 'MISTRAL_API_KEY', 'DEEPSEEK_API_KEY', 'XAI_API_KEY',
]);

// What each tool receives on top of BASE_ENV, keyed like CAPABILITIES. `when`
// adds names only while its switch variable is on.
const TOOL_ENV = Object.freeze({
  agy: Object.freeze({
    names: Object.freeze([
      'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GENAI_USE_VERTEXAI', 'DBUS_SESSION_BUS_ADDRESS',
    ]),
  }),
  claude: Object.freeze({
    names: Object.freeze(['ANTHROPIC_*', 'CLAUDE_CODE_*', 'CLAUDE_CONFIG_DIR']),
    when: Object.freeze({
      CLAUDE_CODE_USE_BEDROCK: Object.freeze(['AWS_*']),
      CLAUDE_CODE_USE_VERTEX: Object.freeze([
        'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'CLOUD_ML_REGION', 'VERTEX_*',
      ]),
    }),
  }),
  opencode: Object.freeze({ names: Object.freeze([...PROVIDER_KEY_ENV, 'OPENCODE_*']) }),
  kilo: Object.freeze({
    names: Object.freeze([...PROVIDER_KEY_ENV, 'KILO_*', 'KILOCODE_*', 'OPENCODE_*']),
  }),
  codex: Object.freeze({
    names: Object.freeze([
      'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT',
      'AZURE_OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'DBUS_SESSION_BUS_ADDRESS',
    ]),
  }),
  dsh: Object.freeze({ names: Object.freeze(['EXPLABS_API_KEY']) }),
  // A mac run is an ssh process or an MCP poller; both authenticate from here.
  t3: Object.freeze({
    names: Object.freeze(['T3_*', 'T3CODE_*', 'SSH_AUTH_SOCK', 'ROOSTR_T3_MCP_TOKEN']),
  }),
  custom: Object.freeze({ names: Object.freeze([]) }),
});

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
  dsh: Object.freeze({
    // DeepSeek's own headless harness. It has no --model/--effort flag: both
    // come from a `--patch` overlay, so the model is what constrains effort.
    modelFlag: null,
    effortFlag: null,
    effortVia: 'overlay',
    effortValues: Object.freeze([]),
    resumeFlag: '--session-id',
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

// Bare model id: strip any provider prefix and a trailing `:tag`, lowercased.
function normalizeModel(model) {
  if (typeof model !== 'string') return '';
  const raw = model.trim().toLowerCase();
  if (!raw) return '';
  const last = raw.split('/').pop();
  return last.split(':')[0];
}

// The effort levels a model accepts, or null when it has no per-model rule.
// The match tolerates build suffixes (`deepseek-v4.1-flash-1017`), and the
// claude sonnet family by name.
function modelEffortValues(model) {
  const id = normalizeModel(model);
  if (!id) return null;
  if (Object.prototype.hasOwnProperty.call(MODEL_EFFORT_VALUES, id)) {
    return MODEL_EFFORT_VALUES[id];
  }
  for (const key of Object.keys(MODEL_EFFORT_VALUES)) {
    if (id.startsWith(`${key}-`)) return MODEL_EFFORT_VALUES[key];
  }
  if (id.includes('sonnet')) return MODEL_EFFORT_VALUES['claude-sonnet'];
  return null;
}

function isDeepSeekModel(model) {
  return /deepseek/.test(normalizeModel(model));
}

// Map a requested effort into a list of supported levels, tolerating the
// xhigh/max top-tier aliases. Returns null when the level is not supported.
function mapEffortInto(norm, levels) {
  if (!Array.isArray(levels) || levels.length === 0) return null;
  if (levels.includes(norm)) return norm;
  if (norm === 'max' && levels.includes('xhigh')) return 'xhigh';
  if (norm === 'xhigh' && levels.includes('max')) return 'max';
  if ((norm === 'max' || norm === 'xhigh') && levels.includes('high')) return 'high';
  return null;
}

// A tool carries an effort when it has an effort flag, or when it takes the
// effort from an overlay (dsh).
function capabilityPassesEffort(cap) {
  if (!cap) return false;
  return Boolean(cap.effortFlag) || cap.effortVia === 'overlay';
}

function getCapability(tool) {
  const key = normalizeTool(tool);
  if (!key || !Object.prototype.hasOwnProperty.call(CAPABILITIES, key)) return null;
  return CAPABILITIES[key];
}

// Prefer DeepSeek's own harness over a generic CLI for DeepSeek models: it
// knows each model's thinking levels and reports usage. Only an empty pick or
// opencode is swapped; an explicit other tool is left alone.
function preferToolForModel(tool, model) {
  if (!isDeepSeekModel(model)) return tool;
  const norm = normalizeTool(tool);
  if (!norm || norm === 'opencode') return 'dsh';
  return tool;
}

function supportsEffort(tool, effort, model) {
  const levels = model ? modelEffortValues(model) : null;
  if (levels) {
    if (effort === undefined || effort === null) return true;
    if (typeof effort !== 'string') return false;
    const norm = effort.trim().toLowerCase();
    if (!norm) return false;
    return mapEffortInto(norm, levels) !== null;
  }
  const cap = getCapability(tool);
  if (!cap || !Array.isArray(cap.effortValues) || cap.effortValues.length === 0) {
    return false;
  }
  if (effort === undefined || effort === null) return true;
  if (typeof effort !== 'string') return false;
  const norm = effort.trim().toLowerCase();
  if (!norm) return false;
  return cap.effortValues.includes(norm);
}

function effectiveEffort(tool, effort, model) {
  if (typeof effort !== 'string') return null;
  const norm = effort.trim().toLowerCase();
  if (!norm || !EFFORT_LEVELS.includes(norm)) return null;

  const levels = model ? modelEffortValues(model) : null;
  if (levels) return mapEffortInto(norm, levels);

  const cap = getCapability(tool);
  if (!cap || !capabilityPassesEffort(cap) || !Array.isArray(cap.effortValues) || cap.effortValues.length === 0) {
    return null;
  }
  if (cap.effortValues.includes(norm)) return norm;

  // Map or clamp top-tier aliases (xhigh <-> max) to the closest supported level.
  if (norm === 'max' && cap.effortValues.includes('xhigh')) return 'xhigh';
  if (norm === 'xhigh' && cap.effortValues.includes('max')) return 'max';
  if ((norm === 'max' || norm === 'xhigh') && cap.effortValues.includes('high')) return 'high';
  return null;
}

// Decide what to do with a requested (tool, model, effort). This is the single
// gate used by `roostr run`, `roostr tasks` validation and dispatch:
//   ok          - carry `effort`
//   none        - no effort requested
//   invalid     - unknown effort or tool (reject)
//   unsupported - the model or tool does not accept it (reject, name the levels)
//   tool-cannot - the tool cannot pass an effort: warn and record null
function validateEffort(tool, model, effort) {
  const requested = effort === undefined || effort === null ? '' : String(effort).trim();
  if (!requested) return { status: 'none', effort: null, levels: null, error: null, warning: null };
  const norm = requested.toLowerCase();
  if (!EFFORT_LEVELS.includes(norm)) {
    return {
      status: 'invalid', effort: null, levels: null,
      error: `unknown effort "${effort}" (try low, medium, high, xhigh or max)`, warning: null,
    };
  }
  const cap = getCapability(tool);
  if (!cap) {
    return {
      status: 'invalid', effort: null, levels: null,
      error: `unknown tool "${tool}"`, warning: null,
    };
  }
  const modelLevels = model ? modelEffortValues(model) : null;
  if (modelLevels && mapEffortInto(norm, modelLevels) === null) {
    const hint = norm === 'medium' ? '; claude sonnet supports medium' : '';
    return {
      status: 'unsupported', effort: null, levels: modelLevels,
      error: `model ${model} does not support effort "${norm}" (supported: ${modelLevels.join(', ')})${hint}`,
      warning: null,
    };
  }
  if (!capabilityPassesEffort(cap)) {
    const levels = modelLevels || (cap.effortValues.length ? cap.effortValues : null);
    return {
      status: 'tool-cannot', effort: null, levels,
      error: null,
      warning: `tool ${normalizeTool(tool)} cannot pass effort`
        + (levels ? ` (${normalizeModel(model) || 'model'} supports ${levels.join(', ')})` : '')
        + '; recording null',
    };
  }
  const effective = effectiveEffort(tool, norm, model);
  if (effective === null) {
    const levels = modelLevels || (cap.effortValues.length ? cap.effortValues : null);
    return {
      status: 'unsupported', effort: null, levels,
      error: `tool ${normalizeTool(tool)} does not support effort "${norm}"`
        + (levels ? ` (supported: ${levels.join(', ')})` : ''),
      warning: null,
    };
  }
  return { status: 'ok', effort: effective, levels: modelLevels || cap.effortValues, error: null, warning: null };
}

function envMatches(name, patterns) {
  return patterns.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));
}

// The part of `source` a worker of this tool may see. `pass` is the user's own
// list from config. Windows names are case insensitive, so they compare upper.
function allowedEnv(tool, source = {}, pass = [], platform = process.platform) {
  const own = TOOL_ENV[normalizeTool(tool)] || TOOL_ENV.custom;
  const fold = (s) => (platform === 'win32' ? s.toUpperCase() : s);
  const named = [...BASE_ENV, ...own.names, ...pass];
  for (const [flag, names] of Object.entries(own.when || {})) {
    const value = String(source[flag] || '').trim().toLowerCase();
    if (value && !['0', 'false', 'no', 'off'].includes(value)) named.push(...names);
  }
  const explicit = named.map(fold);
  const roostr = ROOSTR_ENV.map(fold);
  const out = {};
  for (const [name, value] of Object.entries(source)) {
    const key = fold(name);
    if (envMatches(key, PARENT_SESSION_ENV) && !envMatches(key, pass.map(fold))) continue;
    if (envMatches(key, explicit) || (envMatches(key, roostr) && !SECRET_NAME_RE.test(key))) {
      out[name] = value;
    }
  }
  return out;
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
  BASE_ENV,
  TOOL_ENV,
  allowedEnv,
  CAPABILITIES,
  MODEL_EFFORT_VALUES,
  getCapability,
  normalizeTool,
  normalizeModel,
  modelEffortValues,
  isDeepSeekModel,
  preferToolForModel,
  capabilityPassesEffort,
  supportsEffort,
  effectiveEffort,
  validateEffort,
  supportedTools,
  probeTool,
};

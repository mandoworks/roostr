'use strict';
// The user's setup: tools, preferred models, head name and role defaults. `~/.roostr/config.json`, override with ROOSTR_CONFIG / CREW_BOARD_CONFIG or ROOSTR_STATE_DIR / CREW_BOARD_STATE_DIR.
// JSON only. The crew file stays TOML.

const fs = require('fs');
const os = require('os');
const path = require('path');
const state = require('./state');
const stateDir = require('./state-dir');

const TOOLS = ['claude', 'opencode', 'kilo', 'agy', 'codex', 'gemini'];
const ROLES = ['head-honcho', 'worker', 'reviewer'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const GRILL_MODES = ['recommended', 'none', 'custom'];
const LANGUAGES = ['en', 'es', 'pt', 'fr'];
const TASK_KINDS = ['docs', 'review', 'tests', 'tooling', 'complex', 'feature'];

const HEAD_NAMES = [
  { name: 'la-jefa', meaning: 'Spanish, the boss' },
  { name: 'el-patron', meaning: 'Spanish, the boss' },
  { name: 'il-capo', meaning: 'Italian, the boss' },
  { name: 'don', meaning: 'Italian and Spanish honorific' },
  { name: 'maharaja', meaning: 'Hindi, great king' },
  { name: 'shogun', meaning: 'Japanese, military ruler' },
  { name: 'pharaoh', meaning: 'Egyptian, great house' },
  { name: 'sultan', meaning: 'Arabic, ruler' },
  { name: 'cacique', meaning: 'Taino, chief' },
  { name: 'tlatoani', meaning: 'Nahuatl, speaker and ruler' },
];

const TIER_BY_EFFORT = { low: 'fast', medium: 'balanced', high: 'reasoning', xhigh: 'reasoning', max: 'reasoning' };

// The repo's own skills are always a root. A user root next to the state dir is
// additive when it exists, so extra skills can be layered without config edits.
function defaultSkillRoots() {
  const roots = [path.join(__dirname, '..', 'skills')];
  const extra = path.join(os.homedir(), '.roostr', 'skills-extra');
  try {
    if (fs.statSync(extra).isDirectory()) roots.push(extra);
  } catch {
    // No extra root on this machine.
  }
  return roots;
}

function defaultConfig() {
  return {
    version: 1,
    tools: ['claude'],
    customTools: [],
    disabledModels: [],
    defaultTool: 'claude',
    headName: 'auto',
    headLanguage: 'en',
    models: {},
    taskKinds: {
      docs: { tool: '', model: '', fallbacks: [], effort: '' },
      review: { tool: '', model: '', fallbacks: [], effort: '' },
      tests: { tool: '', model: '', fallbacks: [], effort: '' },
      tooling: { tool: '', model: '', fallbacks: [], effort: '' },
      complex: { tool: '', model: '', fallbacks: [], effort: '' },
      feature: { tool: '', model: '', fallbacks: [], effort: '' },
    },
    roles: {
      'head-honcho': { tool: 'claude', model: '', effort: 'high', args: [] },
      worker: { tool: 'claude', model: '', effort: 'medium', args: [] },
      reviewer: { tool: 'claude', model: '', effort: 'medium', args: [] },
    },
    grillSkill: { mode: 'recommended', command: '' },
    skills: { roots: defaultSkillRoots(), maxPerTask: 3, maxBytes: 0, enabled: true, auto: true },
    orchestration: { enabled: false },
    // The post-merge wiki keeper: one cheap docs worker per merged batch, with a
    // per-day cap so a busy day cannot spawn a keeper for every small merge.
    wiki: { keeper: { enabled: true, maxPerDay: 6 } },
    // MuseSight memory: off until a URL is configured, then recall into worker
    // briefs and retain what a report marks as worth keeping. The bank defaults
    // to bankPrefix plus the repo name.
    memory: {
      enabled: false,
      url: '',
      token: '',
      bank: '',
      bankPrefix: 'coding-agent::',
      hostTag: false,
      recallTimeoutMs: 4000,
      retainTimeoutMs: 10000,
      maxMemories: 5,
      maxChars: 1200,
      retainMaxChars: 600,
      spoolFile: '',
    },
    // Resource limits for new workers; see docs/spawn-policy.md. A mac pane
    // budget, the swap and RAM floor and load ceiling every local spawn must
    // clear, and how long a finished worker may sit before the reaper stops it.
    governor: {
      macMaxLivePanes: 3,
      swapThresholdPct: 80,
      idleReapMinutes: 30,
      minAvailableMb: 1024,
      maxLoadPerCpu: 4,
    },
    t3Remote: {
      sshHost: '', cwdMap: {}, connectTimeoutMs: 2000,
      transport: 'ssh', mcpUrl: '', environmentId: '', tokenFile: '',
    },
    share: { mode: 'off', url: 'https://roostr.mando.works', taskLabels: false },
    // Tool lists for headless claude workers. null keeps the runner's defaults.
    claude: { allowedTools: null, disallowedTools: null },
    // Extra variables every headless worker may inherit, on top of the base and
    // per-tool allow-list: exact names, or a prefix ending in `*`.
    workerEnv: { pass: [] },
    // Push for a big decision (src/notify.js). Off until url and both commands
    // are set. Each command is an argv array whose stdout is the secret.
    notify: { url: '', tokenCommand: [], userCommand: [], linkUrl: '' },
  };
}

const SHARE_MODES = ['on', 'off'];
const SHARE_URL = 'https://roostr.mando.works';
const LABEL_OFF = new Set(['off', '0', 'false', 'no']);
const LABEL_ON = new Set(['on', '1', 'true', 'yes']);

// ROOSTR_SHARE_LABELS is a convenience switch for one shell or timer run. An
// unknown value falls back to the stored preference instead of guessing.
function labelsFromEnv(value, fallback) {
  const raw = text(value, 8).toLowerCase();
  if (LABEL_OFF.has(raw)) return false;
  if (LABEL_ON.has(raw)) return true;
  return fallback !== false;
}

// Only http(s) URLs are useful to fetch(), and a slash at the end would double
// up when the endpoint path is appended.
function shareUrl(value) {
  const raw = text(value, 240).replace(/\/+$/, '');
  if (!raw) return SHARE_URL;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return SHARE_URL;
    return raw;
  } catch {
    return SHARE_URL;
  }
}

// Project overrides are merged field by field over the global task kinds.
function mergeTaskKinds(base = {}, overrides = {}) {
  const out = {};
  for (const kind of TASK_KINDS) {
    const b = (base && base[kind]) || {};
    const o = (overrides && overrides[kind]) || {};
    out[kind] = {
      tool: typeof o.tool === 'string' ? o.tool : (typeof b.tool === 'string' ? b.tool : ''),
      model: typeof o.model === 'string' ? o.model : (typeof b.model === 'string' ? b.model : ''),
      fallbacks: Array.isArray(o.fallbacks) ? o.fallbacks.slice() : (Array.isArray(b.fallbacks) ? b.fallbacks.slice() : []),
      effort: typeof o.effort === 'string' ? o.effort : (typeof b.effort === 'string' ? b.effort : ''),
    };
  }
  return out;
}

function configPath(options = {}) {
  return stateDir.resolvePath('config.json', ['ROOSTR_CONFIG', 'CREW_BOARD_CONFIG'], {
    ...options,
    dirEnvNames: stateDir.DIR_ENV_NAMES,
  });
}

function plainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function text(v, max = 120) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max);
}

function list(v) {
  return Array.isArray(v) ? v.map((x) => text(x, 80)).filter(Boolean) : null;
}

function bool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback;
}

function normalize(raw) {
  const warnings = [];
  const config = defaultConfig();
  if (!plainObject(raw)) {
    warnings.push('config is not a JSON object; using defaults');
    return { config, warnings };
  }

  const foundTools = list(raw.tools);
  const custom = new Set(list(raw.customTools) || []);
  const tools = [];
  if (foundTools) {
    for (const t of foundTools) {
      if (TOOLS.includes(t)) tools.push(t);
      else {
        custom.add(t);
        warnings.push(`unknown tool "${t}" moved to customTools`);
      }
    }
  }
  if (tools.length === 0) {
    if (foundTools && foundTools.length) warnings.push('no known tool selected; using claude');
    tools.push('claude');
  }
  config.tools = [...new Set(tools)];
  config.customTools = [...custom];

  const wantedDefault = text(raw.defaultTool, 40);
  if (wantedDefault && [...config.tools, ...config.customTools].includes(wantedDefault)) {
    config.defaultTool = wantedDefault;
  } else {
    config.defaultTool = config.tools[0];
    if (wantedDefault) warnings.push(`default tool "${wantedDefault}" is not selected; using ${config.defaultTool}`);
  }

  const wantedHead = text(raw.headName, 32).toLowerCase();
  if (wantedHead === 'auto' || HEAD_NAMES.some((h) => h.name === wantedHead)) config.headName = wantedHead;
  else if (wantedHead) warnings.push(`head name "${wantedHead}" is not auto or a known boss title; using auto`);

  const wantedLanguage = text(raw.headLanguage, 2).toLowerCase();
  if (LANGUAGES.includes(wantedLanguage)) config.headLanguage = wantedLanguage;
  else if (wantedLanguage) warnings.push('headLanguage must be en, es, pt or fr; using en');

  if (plainObject(raw.models)) {
    const models = {};
    for (const tier of ['fast', 'balanced', 'reasoning']) {
      const v = text(raw.models[tier], 120);
      if (v) models[tier] = v;
    }
    config.models = models;
  } else if (raw.models !== undefined) {
    warnings.push('models must be an object');
  }

  const disabled = list(raw.disabledModels);
  config.disabledModels = disabled ? [...new Set(disabled)] : [];

  if (plainObject(raw.taskKinds)) {
    for (const [kind, value] of Object.entries(raw.taskKinds)) {
      if (!TASK_KINDS.includes(kind)) {
        warnings.push(`unknown task kind "${kind}" ignored`);
        continue;
      }
      if (!plainObject(value)) {
        warnings.push(`[taskKinds.${kind}] must be an object`);
        continue;
      }
      const tool = text(value.tool, 40);
      if (tool && ![...config.tools, ...config.customTools].includes(tool)) {
        warnings.push(`[taskKinds.${kind}] tool "${tool}" is not selected; using auto`);
      } else if (tool) {
        config.taskKinds[kind].tool = tool;
      }
      const model = text(value.model, 120);
      if (model) config.taskKinds[kind].model = model;
      if (Array.isArray(value.fallbacks)) {
        const seen = new Set();
        for (const item of value.fallbacks) {
          const name = text(item, 120);
          if (!name || seen.has(name)) continue;
          seen.add(name);
          config.taskKinds[kind].fallbacks.push(name);
          if (config.taskKinds[kind].fallbacks.length >= 5) break;
        }
      } else if (value.fallbacks !== undefined) {
        warnings.push(`[taskKinds.${kind}] fallbacks must be an array`);
      }
      const effort = text(value.effort, 12);
      if (effort) {
        if (EFFORTS.includes(effort)) config.taskKinds[kind].effort = effort;
        else warnings.push(`[taskKinds.${kind}] effort must be low, medium, high, xhigh or max`);
      }
    }
  } else if (raw.taskKinds !== undefined) {
    warnings.push('taskKinds must be an object');
  }

  if (plainObject(raw.roles)) {
    for (const role of ROLES) {
      const r = raw.roles[role];
      if (!plainObject(r)) continue;
      const tool = text(r.tool, 40);
      const model = text(r.model, 120);
      const effort = text(r.effort, 12);
      const args = list(r.args);
      if (tool && [...config.tools, ...config.customTools].includes(tool)) config.roles[role].tool = tool;
      else if (tool) warnings.push(`[${role}] tool "${tool}" is not selected; using ${config.defaultTool}`);
      if (model) config.roles[role].model = model;
      if (EFFORTS.includes(effort)) config.roles[role].effort = effort;
      else if (effort) warnings.push(`[${role}] effort must be low, medium, high, xhigh or max`);
      if (args) config.roles[role].args = args;
      else if (r.args !== undefined) warnings.push(`[${role}] args must be an array; using []`);
    }
  } else if (raw.roles !== undefined) {
    warnings.push('roles must be an object');
  }
  // A role with no explicit model follows the tier its effort names.
  for (const role of ROLES) {
    const r = config.roles[role];
    if (!r.model) r.model = config.models[TIER_BY_EFFORT[r.effort]] || '';
  }

  const grill = plainObject(raw.grillSkill) ? raw.grillSkill : {};
  const mode = text(grill.mode, 20);
  if (mode) {
    if (GRILL_MODES.includes(mode)) config.grillSkill.mode = mode;
    else warnings.push('grillSkill.mode must be recommended, none or custom; using recommended');
  }
  config.grillSkill.command = text(grill.command, 240);

  const skills = plainObject(raw.skills) ? raw.skills : {};
  if (raw.skills !== undefined && !plainObject(raw.skills)) warnings.push('skills must be an object');
  if (skills.roots !== undefined) {
    if (Array.isArray(skills.roots)) {
      const roots = skills.roots.map((r) => text(r, 400)).filter(Boolean).slice(0, 10);
      if (roots.length) config.skills.roots = roots;
      else warnings.push('skills.roots is empty; using the default roots');
    } else {
      warnings.push('skills.roots must be an array of paths; using the default roots');
    }
  }
  if (skills.maxPerTask !== undefined) {
    const n = Number(skills.maxPerTask);
    if (Number.isInteger(n) && n >= 0 && n <= 5) config.skills.maxPerTask = n;
    else warnings.push('skills.maxPerTask must be 0-5; using 3');
  }
  if (skills.maxBytes !== undefined) {
    const n = Number(skills.maxBytes);
    if (Number.isInteger(n) && n >= 0) config.skills.maxBytes = n;
    else warnings.push('skills.maxBytes must be a whole number (0 means no total cap); using 0');
  }
  config.skills.enabled = bool(skills.enabled, true);
  config.skills.auto = bool(skills.auto, true);

  const orchestration = plainObject(raw.orchestration) ? raw.orchestration : {};
  if (orchestration.enabled !== undefined && typeof orchestration.enabled !== 'boolean') {
    warnings.push('orchestration.enabled must be true or false; using false');
  }
  config.orchestration = { enabled: bool(orchestration.enabled, false) };

  const wiki = plainObject(raw.wiki) ? raw.wiki : {};
  if (raw.wiki !== undefined && !plainObject(raw.wiki)) warnings.push('wiki must be an object');
  const keeper = plainObject(wiki.keeper) ? wiki.keeper : {};
  if (wiki.keeper !== undefined && !plainObject(wiki.keeper)) warnings.push('wiki.keeper must be an object');
  config.wiki.keeper.enabled = bool(keeper.enabled, true);
  if (keeper.maxPerDay !== undefined) {
    const n = Number(keeper.maxPerDay);
    if (Number.isInteger(n) && n >= 0) config.wiki.keeper.maxPerDay = n;
    else warnings.push('wiki.keeper.maxPerDay must be a non-negative integer; using 6');
  }

  const governor = plainObject(raw.governor) ? raw.governor : {};
  if (raw.governor !== undefined && !plainObject(raw.governor)) warnings.push('governor must be an object');
  const governorRules = {
    macMaxLivePanes: (n) => Number.isInteger(n) && n >= 1,
    swapThresholdPct: (n) => Number.isFinite(n) && n >= 1 && n <= 100,
    idleReapMinutes: (n) => Number.isInteger(n) && n >= 1,
    minAvailableMb: (n) => Number.isInteger(n) && n >= 0,
    maxLoadPerCpu: (n) => Number.isFinite(n) && n > 0,
  };
  for (const [key, ok] of Object.entries(governorRules)) {
    if (governor[key] === undefined) continue;
    const n = Number(governor[key]);
    if (ok(n)) config.governor[key] = n;
    else warnings.push(`governor.${key} is not a valid value; using ${config.governor[key]}`);
  }

  const memory = plainObject(raw.memory) ? raw.memory : {};
  if (raw.memory !== undefined && !plainObject(raw.memory)) warnings.push('memory must be an object');
  if (memory.url !== undefined) {
    const url = text(memory.url, 400).replace(/\/+$/, '');
    if (url && (url.startsWith('http://') || url.startsWith('https://'))) config.memory.url = url;
    else if (url) warnings.push('memory.url must be an http(s) URL; memory stays disabled');
  }
  config.memory.token = text(memory.token, 400);
  config.memory.bank = text(memory.bank, 120);
  if (memory.bankPrefix !== undefined) {
    const prefix = memory.bankPrefix;
    if (typeof prefix === 'string' && prefix.length <= 40 && !/\s/.test(prefix)) config.memory.bankPrefix = prefix;
    else warnings.push('memory.bankPrefix must be at most 40 chars with no whitespace; using coding-agent::');
  }
  config.memory.hostTag = bool(memory.hostTag, false);
  config.memory.spoolFile = text(memory.spoolFile, 400);
  // Off until a URL is configured. An explicit `enabled` still needs the URL.
  const wantedMemory = typeof memory.enabled === 'boolean' ? memory.enabled : Boolean(config.memory.url);
  config.memory.enabled = Boolean(config.memory.url) && wantedMemory;
  for (const key of ['recallTimeoutMs', 'retainTimeoutMs', 'maxMemories', 'maxChars', 'retainMaxChars']) {
    if (memory[key] === undefined) continue;
    const n = Number(memory[key]);
    if (Number.isInteger(n) && n > 0) config.memory[key] = n;
    else warnings.push(`memory.${key} must be a positive integer; using ${config.memory[key]}`);
  }

  const remote = plainObject(raw.t3Remote) ? raw.t3Remote : {};
  if (raw.t3Remote !== undefined && !plainObject(raw.t3Remote)) warnings.push('t3Remote must be an object');
  if (remote.sshHost !== undefined) {
    const host = text(remote.sshHost, 200);
    if (host && !/^[A-Za-z0-9_.:@-]+$/.test(host)) warnings.push('t3Remote.sshHost must be a host or user@host; ignoring it');
    else config.t3Remote.sshHost = host;
  }
  if (remote.cwdMap !== undefined) {
    const map = {};
    const pairs = Array.isArray(remote.cwdMap)
      ? remote.cwdMap
      : plainObject(remote.cwdMap)
        ? Object.entries(remote.cwdMap).map(([k, v]) => `${k}=${v}`)
        : null;
    if (!pairs) {
      warnings.push('t3Remote.cwdMap must be an object or a list of local=remote pairs');
    } else {
      for (const pair of pairs) {
        if (typeof pair !== 'string') continue;
        const at = pair.indexOf('=');
        if (at <= 0 || at === pair.length - 1) {
          warnings.push(`t3Remote.cwdMap pair "${text(pair, 200)}" is not local=remote`);
          continue;
        }
        const local = text(pair.slice(0, at), 400).replace(/\/+$/, '');
        const target = text(pair.slice(at + 1), 400).replace(/\/+$/, '');
        if (local && target) map[local] = target;
      }
      config.t3Remote.cwdMap = map;
    }
  }
  if (remote.connectTimeoutMs !== undefined) {
    const ms = Number(remote.connectTimeoutMs);
    if (Number.isFinite(ms) && ms >= 100 && ms <= 60000) config.t3Remote.connectTimeoutMs = Math.round(ms);
    else warnings.push('t3Remote.connectTimeoutMs must be 100-60000; using 2000');
  }
  // The transport is explicit: a stored `mcp` is the only way a mac call ever
  // leaves the ssh shim, so the fallback can never flip a machine silently.
  if (remote.transport !== undefined) {
    const transport = text(remote.transport, 8).toLowerCase();
    if (transport === 'ssh' || transport === 'mcp') config.t3Remote.transport = transport;
    else warnings.push('t3Remote.transport must be ssh or mcp; using ssh');
  }
  if (remote.mcpUrl !== undefined) {
    const url = text(remote.mcpUrl, 300).replace(/\/+$/, '').replace(/\/mcp$/i, '');
    if (url && /^https?:\/\//i.test(url)) config.t3Remote.mcpUrl = url;
    else if (url) warnings.push('t3Remote.mcpUrl must be an http(s) URL; ignoring it');
  }
  if (remote.environmentId !== undefined) config.t3Remote.environmentId = text(remote.environmentId, 200);
  if (remote.tokenFile !== undefined) config.t3Remote.tokenFile = text(remote.tokenFile, 400);

  // Read from this user file only: a crew file sits in the repo, where a worker
  // with edit rights could widen its successor's permissions.
  const claude = plainObject(raw.claude) ? raw.claude : {};
  if (raw.claude !== undefined && !plainObject(raw.claude)) warnings.push('claude must be an object');
  for (const key of ['allowedTools', 'disallowedTools']) {
    if (claude[key] === undefined || claude[key] === null) continue;
    if (Array.isArray(claude[key])) config.claude[key] = claude[key].map((v) => text(v, 200)).filter(Boolean);
    else warnings.push(`claude.${key} must be an array; using the defaults`);
  }

  // Read from this user file only, like `claude`: a repo must not be able to
  // hand its own workers more secrets.
  const workerEnv = plainObject(raw.workerEnv) ? raw.workerEnv : {};
  if (raw.workerEnv !== undefined && !plainObject(raw.workerEnv)) warnings.push('workerEnv must be an object');
  if (Array.isArray(workerEnv.pass)) {
    for (const item of workerEnv.pass) {
      // A bare `*` is refused: it would hand every worker the whole environment.
      if (typeof item === 'string' && /^[A-Za-z_][A-Za-z0-9_]*\*?$/.test(item)) config.workerEnv.pass.push(item);
      else warnings.push(`workerEnv.pass entry "${text(String(item), 80)}" is not a name or PREFIX*; ignoring it`);
    }
  } else if (workerEnv.pass !== undefined) {
    warnings.push('workerEnv.pass must be an array of variable names');
  }

  const share = plainObject(raw.share) ? raw.share : {};
  const shareMode = text(share.mode, 4).toLowerCase();
  if (shareMode) {
    if (SHARE_MODES.includes(shareMode)) config.share.mode = shareMode;
    else warnings.push('share.mode must be on or off; using off');
  }
  if (share.url !== undefined) {
    if (typeof share.url !== 'string' || !text(share.url, 240)) {
      warnings.push('share.url must be an http(s) URL; using the default');
    } else if (shareUrl(share.url) !== text(share.url, 240).replace(/\/+$/, '')) {
      warnings.push('share.url must be an http(s) URL; using the default');
    }
    config.share.url = shareUrl(share.url);
  }
  if (share.taskLabels !== undefined) {
    if (typeof share.taskLabels !== 'boolean') {
      warnings.push('share.taskLabels must be true or false; using false');
    } else {
      config.share.taskLabels = share.taskLabels;
    }
  }

  // Read from this user file only, like `claude`: a repo crew file must not
  // choose which commands run or where a notification goes.
  const notify = plainObject(raw && raw.notify) ? raw.notify : {};
  if (raw && raw.notify !== undefined && !plainObject(raw.notify)) warnings.push('notify must be an object');
  for (const key of ['url', 'linkUrl']) {
    if (notify[key] === undefined || notify[key] === '') continue;
    const value = typeof notify[key] === 'string' ? notify[key].trim() : '';
    if (envHttpUrl(value) && !/[\x00-\x20\x7f]/.test(value)) config.notify[key] = value;
    else warnings.push(`notify.${key} must be an http(s) URL; ignoring it`);
  }
  for (const key of ['tokenCommand', 'userCommand']) {
    const v = notify[key];
    // Unset, or the empty default a saved config writes back.
    if (v === undefined || (Array.isArray(v) && v.length === 0)) continue;
    if (Array.isArray(v) && v.length && v.length <= 32 && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 1000)) {
      config.notify[key] = v.slice();
    } else {
      warnings.push(`notify.${key} must be a non-empty array of strings (an argv, never a shell line); ignoring it`);
    }
  }

  return { config, warnings };
}

let cached = { path: null, mtime: null, value: null };

function loadConfig() {
  const loaded = loadRaw(configPath());
  // An explicit environment switch always beats the stored preference. Clone
  // the cached value so the override does not stick after the env is removed.
  const envMode = String(process.env.ROOSTR_SHARE || '').trim().toLowerCase();
  const envSkills = String(process.env.ROOSTR_SKILLS || '').trim().toLowerCase();
  const labelsEnv = process.env.ROOSTR_SHARE_LABELS;
  const memUrl = envHttpUrl(process.env.ROOSTR_MUSESIGHT_URL);
  const memToken = process.env.ROOSTR_MUSESIGHT_TOKEN;
  const memMode = String(process.env.ROOSTR_MEMORY || '').trim().toLowerCase();
  const memOff = ['off', '0', 'false', 'no'].includes(memMode);
  const memOn = ['on', '1', 'true', 'yes'].includes(memMode);
  const hasMemoryEnv = Boolean(memUrl) || memToken !== undefined || memOff || memOn;
  if (!SHARE_MODES.includes(envMode) && envSkills !== 'off' && labelsEnv === undefined && !hasMemoryEnv) return loaded;
  const config = { ...loaded.config };
  if (SHARE_MODES.includes(envMode)) config.share = { ...config.share, mode: envMode };
  if (labelsEnv !== undefined) config.share = { ...config.share, taskLabels: labelsFromEnv(labelsEnv, config.share.taskLabels) };
  if (envSkills === 'off') config.skills = { ...config.skills, enabled: false };
  if (hasMemoryEnv) {
    config.memory = { ...config.memory };
    if (memUrl) config.memory.url = memUrl;
    if (memToken !== undefined) config.memory.token = text(memToken, 400);
    if (memOff) config.memory.enabled = false;
    else if (config.memory.url) config.memory.enabled = true;
  }
  return { ...loaded, config };
}

// Validate an http(s) URL from the environment; a bad value leaves memory off.
function envHttpUrl(value) {
  const raw = text(value, 400).replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? raw : '';
  } catch {
    return '';
  }
}

function loadRaw(p) {
  try {
    const stat = fs.statSync(p);
    if (cached.path === p && cached.mtime === stat.mtimeMs) return cached.value;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const value = { ...normalize(raw), path: p };
    cached = { path: p, mtime: stat.mtimeMs, value };
    return value;
  } catch (e) {
    cached = { path: null, mtime: null, value: null };
    if (e && e.code === 'ENOENT') return { config: defaultConfig(), warnings: [], path: p };
    const base = normalize(null);
    base.warnings.push(`config could not be read (${e.message}); using defaults`);
    return { ...base, path: p };
  }
}

function saveConfig(config) {
  const normalized = normalize(config);
  const p = configPath();
  state.writeJson(p, normalized.config);
  cached = { path: null, mtime: null, value: null };
  return { ...normalized, path: p };
}

module.exports = {
  TOOLS, ROLES, EFFORTS, GRILL_MODES, LANGUAGES, HEAD_NAMES, TIER_BY_EFFORT, TASK_KINDS,
  SHARE_MODES, SHARE_URL, shareUrl, labelsFromEnv,
  defaultConfig, configPath, normalize, loadConfig, loadRaw, saveConfig, mergeTaskKinds,
};

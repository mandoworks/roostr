'use strict';
// Unified empirical router: kind detection, capability-filtered arm space,
// Beta-Bernoulli Thompson sampling with hierarchical backoff, exploration
// guardrails, and skill recommendation.
//
// Zero external dependencies (Node.js builtins only).

const fs = require('fs');
const config = require('./config');
const crewfile = require('./crewfile');
const evidence = require('./evidence');
const pricing = require('./pricing');
const skillsRecommend = require('./skills-recommend');
const stateDir = require('./state-dir');
const capabilities = require('./tools/capabilities');

const POLICY_VERSION = 'v2.0';
const DEFAULT_EXPLORE_RATE = 0.10;
const MAX_EXPLORE_RATE = 0.10;
const DEFAULT_LAMBDA = 0.15;
const DEFAULT_MU = 0.05;

const EFFORT_ORDER = ['low', 'medium', 'high'];
const EFFORT_RANK = { low: 1, medium: 2, high: 3, xhigh: 4, max: 4 };
const TIER_BY_EFFORT = { low: 'fast', medium: 'balanced', high: 'reasoning', xhigh: 'reasoning', max: 'reasoning' };

// Severity order for tie-breaking when multiple archetypes match equally.
const KIND_SEVERITY = ['complex', 'tests', 'feature', 'tooling', 'review', 'docs'];

const ARCHETYPES = {
  complex: {
    patterns: [/\b(concurrency|race condition|deadlock|mutex|async|thread|memory leak|crash|rearchitect|refactor architecture|security|crypto|kernel|engine core|compiler)\b/ig],
    tier: 'reasoning',
    effort: 'high',
    rationale: 'Complex state and architectural changes suffer high rework rates when under-provisioned.',
  },
  tests: {
    patterns: [/\b(tests?|spec|units?|fixtures?|triage|flaky|assert|e2e|coverage)\b/ig],
    tier: 'balanced',
    effort: 'medium',
    rationale: 'Test cases require verifying branch conditions, fitting well within medium reasoning.',
  },
  feature: {
    patterns: [],
    tier: 'balanced',
    effort: 'medium',
    rationale: 'Standard feature work balances code generation with moderate reasoning.',
  },
  tooling: {
    patterns: [/\b(tool|tooling|script|cli|pipeline|blender|automation|ci|cd|build)\b/ig],
    tier: 'balanced',
    effort: 'medium',
    rationale: 'Scripts and pipelines have deterministic error outputs that resolve quickly on medium effort.',
  },
  review: {
    patterns: [/\b(review|audit|diff|inspect|analyze|analysis|check)\b/ig],
    tier: 'balanced',
    effort: 'medium',
    rationale: 'Code reviews need structured inspection but rarely deep recursive generation.',
  },
  docs: {
    patterns: [/\b(docs?|documentation|readme|markdown|typos?|comments?|license|formatting|lint|css|style|copy|naming|rename)\b/ig],
    tier: 'fast',
    effort: 'low',
    rationale: 'Rote work passes reliably on low effort; high effort wastes tokens without quality gains.',
  },
};

function countMatches(text, patterns) {
  let hits = 0;
  for (const pat of patterns) {
    const flags = pat.flags.includes('g') ? pat.flags : `${pat.flags}g`;
    const re = new RegExp(pat.source, flags);
    const matches = text.match(re);
    if (matches) hits += matches.length;
  }
  return hits;
}

function detectKind(task) {
  if (!task || typeof task !== 'string') return 'feature';
  let bestKind = 'feature';
  let bestScore = 0;

  for (const kind of KIND_SEVERITY) {
    if (kind === 'feature') continue;
    const def = ARCHETYPES[kind];
    const score = countMatches(task, def.patterns);
    if (score > bestScore) {
      bestScore = score;
      bestKind = kind;
    }
  }
  return bestScore > 0 ? bestKind : 'feature';
}

function readModelMapSafe() {
  const envPath = process.env.ROOSTR_MODELS || process.env.CREW_BOARD_MODELS;
  const p = envPath || stateDir.resolvePath('models.json', ['ROOSTR_MODELS', 'CREW_BOARD_MODELS']);
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    for (const tier of ['fast', 'balanced', 'reasoning']) {
      if (typeof raw[tier] === 'string' && raw[tier].trim()) out[tier] = raw[tier].trim();
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

function clampRng(rng) {
  const v = typeof rng === 'function' ? rng() : Math.random();
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(1e-12, Math.min(1 - 1e-12, v));
}

function sampleNormal(rng) {
  const u1 = clampRng(rng);
  const u2 = clampRng(rng);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// Marsaglia and Tsang (2000) Gamma sampler for shape >= 1.
function sampleGamma(shape, rng) {
  if (shape < 1) {
    const g = sampleGamma(shape + 1, rng);
    return g * Math.pow(clampRng(rng), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 64; i++) {
    let x;
    let v;
    do {
      x = sampleNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = clampRng(rng);
    if (u < 1 - 0.0331 * (x * x) * (x * x)) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d;
}

function sampleBeta(alpha, beta, rng) {
  const a = Math.max(1e-3, alpha);
  const b = Math.max(1e-3, beta);
  const g1 = sampleGamma(a, rng);
  const g2 = sampleGamma(b, rng);
  const total = g1 + g2;
  return total > 0 ? g1 / total : a / (a + b);
}

function summarizeGroup(rows) {
  let count = 0;
  let passes = 0;
  let costSum = 0;
  let costN = 0;
  let durSum = 0;
  let durN = 0;

  for (const r of rows) {
    count++;
    if (r.firstTryPass) passes++;
    if (Number.isFinite(r.cost)) {
      costSum += r.cost;
      costN++;
    }
    if (Number.isFinite(r.durationMs)) {
      durSum += r.durationMs;
      durN++;
    }
  }
  return {
    count,
    passes,
    failures: count - passes,
    avgCost: costN > 0 ? costSum / costN : null,
    avgDurationMs: durN > 0 ? durSum / durN : null,
  };
}

function estimateModelCostProxy(model) {
  if (!model || model === 'unknown') return null;
  const rate = pricing.rateFor(model);
  if (!rate) return null;
  // Approximate 10k input + 2k output tokens as a comparable per-run USD proxy.
  return (10000 * rate.input + 2000 * rate.output) / 1e6;
}

function resolveAvailableTools(cfg, options) {
  const requested = Array.isArray(options.availableTools)
    ? options.availableTools
    : (Array.isArray(options.tools) ? options.tools : null);
  const raw = requested && requested.length
    ? requested
    : (Array.isArray(cfg.tools) && cfg.tools.length ? cfg.tools : [cfg.defaultTool || 'claude']);
  const seen = new Set();
  const out = [];
  for (const t of raw) {
    const norm = String(t || '').trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    if (!capabilities.getCapability(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out.length ? out : ['claude'];
}

function resolveCandidateModels(cfg, kindSettings, rows, options) {
  const disabled = new Set(Array.isArray(cfg.disabledModels) ? cfg.disabledModels : []);
  const out = [];
  const seen = new Set();

  const add = (m) => {
    if (typeof m !== 'string') return;
    const trimmed = m.trim();
    if (!trimmed || trimmed === 'unknown' || disabled.has(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  if (Array.isArray(options.models)) {
    for (const m of options.models) add(m);
  } else if (options.models && typeof options.models === 'object') {
    for (const m of Object.values(options.models)) add(m);
  }

  if (cfg.models && typeof cfg.models === 'object') {
    for (const m of Object.values(cfg.models)) add(m);
  }
  const fileMap = readModelMapSafe();
  if (fileMap) {
    for (const m of Object.values(fileMap)) add(m);
  }
  if (kindSettings) {
    add(kindSettings.model);
    if (Array.isArray(kindSettings.fallbacks)) {
      for (const m of kindSettings.fallbacks) add(m);
    }
  }
  for (const r of rows) {
    add(r.model);
  }

  return out.length ? out : [null];
}

function validEffortsForTool(tool, model) {
  const cap = capabilities.getCapability(tool);
  if (!cap || !capabilities.capabilityPassesEffort(cap)) {
    return [null];
  }
  const out = [];
  for (const eff of EFFORT_ORDER) {
    const mapped = capabilities.effectiveEffort(tool, eff, model);
    if (mapped && !out.includes(mapped)) out.push(mapped);
  }
  return out.length ? out : [null];
}

// DeepSeek models route to dsh by default: it knows each model's thinking
// levels. opencode stays in the arm space so evidence can still pick it.
function withDeepSeekHarness(tools, models) {
  const list = Array.isArray(models) ? models : [];
  if (!list.some((m) => capabilities.isDeepSeekModel(m))) return tools;
  if (!capabilities.getCapability('dsh')) return tools;
  if (tools.includes('dsh')) return tools;
  return [...tools, 'dsh'];
}

function resolvePins(inputObj, kindSettings, options) {
  const pinSrc = (options && options.pins) || (inputObj && inputObj.pins) || {};
  const explicitTool = pinSrc.tool || (options && options.tool) || (inputObj && inputObj.tool) || null;
  const explicitModel = pinSrc.model || (options && options.model) || (inputObj && inputObj.model) || null;
  const explicitEffort = pinSrc.effort || (options && options.effort) || (inputObj && inputObj.effort) || null;

  const kindTool = kindSettings && kindSettings.tool ? kindSettings.tool : null;
  const kindModel = kindSettings && kindSettings.model ? kindSettings.model : null;
  const kindEffort = kindSettings && kindSettings.effort ? kindSettings.effort : null;

  const tool = explicitTool || kindTool || null;
  const model = explicitModel || kindModel || null;
  const effort = explicitEffort || kindEffort || null;
  const overridden = Boolean(tool || model || effort);

  return { tool, model, effort, overridden };
}

function posteriorForArm(arm, kind, rows, defaultArm) {
  const effKey = arm.effort || 'unknown';
  const modKey = arm.model || 'unknown';

  // Level 1: (kind, tool, model, effort)
  const l1 = rows.filter((r) => r.kind === kind && r.tool === arm.tool && r.model === modKey && r.effort === effKey);
  if (l1.length > 0) {
    const s = summarizeGroup(l1);
    return { alpha: 1 + s.passes, beta: 1 + s.failures, level: 'kind_tool_model_effort', ...s };
  }

  // Level 2: (tool, model, effort)
  const l2 = rows.filter((r) => r.tool === arm.tool && r.model === modKey && r.effort === effKey);
  if (l2.length > 0) {
    const s = summarizeGroup(l2);
    return { alpha: 1 + s.passes, beta: 1 + s.failures, level: 'tool_model_effort', ...s };
  }

  // Level 3: (kind, effort)
  const l3 = rows.filter((r) => r.kind === kind && r.effort === effKey);
  if (l3.length > 0) {
    const s = summarizeGroup(l3);
    return { alpha: 1 + s.passes, beta: 1 + s.failures, level: 'kind_effort', ...s };
  }

  // Level 4: config default arm pseudo-count prior (3 pass / 1 fail) vs uniform prior
  const isDefault = arm.tool === defaultArm.tool
    && (defaultArm.model === null || arm.model === defaultArm.model)
    && (arm.effort === defaultArm.effort || arm.effort === null);
  if (isDefault) {
    return { alpha: 4, beta: 2, level: 'default_prior', count: 0, passes: 3, failures: 1, avgCost: null, avgDurationMs: null };
  }
  return { alpha: 1, beta: 1, level: 'uniform_prior', count: 0, passes: 0, failures: 0, avgCost: null, avgDurationMs: null };
}

// Higher effort never gets a lower prior mean than lower effort for the same (tool, model).
function enforceMonotonicPriors(arms) {
  const byToolModel = new Map();
  for (const arm of arms) {
    if (!arm.effort) continue;
    const key = `${arm.tool}::${arm.model || ''}`;
    if (!byToolModel.has(key)) byToolModel.set(key, []);
    byToolModel.get(key).push(arm);
  }
  for (const group of byToolModel.values()) {
    group.sort((a, b) => (EFFORT_RANK[a.effort] || 0) - (EFFORT_RANK[b.effort] || 0));
    let prevMean = 0;
    for (const arm of group) {
      const total = arm.alpha + arm.beta;
      const mean = arm.alpha / total;
      if (mean < prevMean) {
        arm.alpha = prevMean * total;
        arm.beta = (1 - prevMean) * total;
        arm.monotonicAdjusted = true;
      }
      prevMean = arm.alpha / (arm.alpha + arm.beta);
    }
  }
}

function confidenceFromCount(count) {
  if (count >= 10) return 'high';
  if (count >= 3) return 'medium';
  return 'low';
}

function loadCanonicalRows(options) {
  if (Array.isArray(options.rows)) return options.rows;
  if (Array.isArray(options.entries)) return evidence.rowsFromEntries(options.entries, options);
  try {
    return evidence.loadRows(options);
  } catch {
    return [];
  }
}

function recommendSkillsSafe(task, kind, cfg, options, owns) {
  if (!task) return [];
  try {
    return skillsRecommend.recommend(task, kind, {
      index: options.skillsIndex,
      config: cfg,
      owns,
      cwd: options.cwd,
    }) || [];
  } catch {
    return [];
  }
}

function route(input, options = {}) {
  const inputObj = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  const task = inputObj ? String(inputObj.task || inputObj.brief || inputObj.title || '') : String(input || '');
  const cfg = options.config || config.loadConfig().config;
  const crew = options.crew || null;

  const requestedKind = (options.kind || (inputObj && inputObj.kind) || '').trim();
  const kind = requestedKind || detectKind(task);
  const archetype = ARCHETYPES[kind] || ARCHETYPES.feature;

  const mergedKinds = config.mergeTaskKinds((cfg && cfg.taskKinds) || {}, crew && crew.taskKinds);
  const kindSettings = mergedKinds[kind] || { tool: '', model: '', fallbacks: [], effort: '' };

  const rows = loadCanonicalRows(options);
  const pins = resolvePins(inputObj, kindSettings, options);
  const constraints = options.constraints || (inputObj && inputObj.constraints) || {};
  const maxCostUsd = Number.isFinite(constraints.maxCostUsd) ? constraints.maxCostUsd : null;

  const tools = pins.tool ? [String(pins.tool).trim().toLowerCase()] : resolveAvailableTools(cfg, options);
  const models = pins.model ? [pins.model] : resolveCandidateModels(cfg, kindSettings, rows, options);
  const armTools = pins.tool ? tools : withDeepSeekHarness(tools, models);

  const defaultModel = (cfg.models && cfg.models[archetype.tier]) || models[0] || null;
  let defaultTool = (cfg.roles && cfg.roles.worker && cfg.roles.worker.tool) || cfg.defaultTool || armTools[0];
  if (!pins.tool) defaultTool = capabilities.preferToolForModel(defaultTool, defaultModel);
  const defaultEffort = archetype.effort;
  const defaultArm = { tool: defaultTool, model: defaultModel, effort: defaultEffort };

  // Build capability-valid candidate arms.
  const rawArms = [];
  for (const tool of armTools) {
    for (const model of models) {
      let efforts;
      if (pins.effort) {
        efforts = [capabilities.effectiveEffort(tool, pins.effort, model)];
      } else {
        efforts = validEffortsForTool(tool, model);
      }
      for (const effort of efforts) {
        rawArms.push({ tool, model, effort });
      }
    }
  }

  // Attach posteriors and cost/duration estimates.
  const candidates = rawArms.map((arm) => {
    const post = posteriorForArm(arm, kind, rows, defaultArm);
    const estCost = post.avgCost !== null ? post.avgCost : estimateModelCostProxy(arm.model);
    return {
      tool: arm.tool,
      model: arm.model,
      effort: arm.effort,
      tier: arm.effort ? (TIER_BY_EFFORT[arm.effort] || archetype.tier) : archetype.tier,
      alpha: post.alpha,
      beta: post.beta,
      level: post.level,
      count: post.count,
      passes: post.passes,
      failures: post.failures,
      avgCost: estCost,
      avgDurationMs: post.avgDurationMs,
      monotonicAdjusted: false,
    };
  });

  // Filter by maxCostUsd constraint if provided.
  let eligible = maxCostUsd !== null
    ? candidates.filter((c) => c.avgCost === null || c.avgCost <= maxCostUsd)
    : candidates.slice();
  if (!eligible.length) eligible = candidates.slice();

  enforceMonotonicPriors(eligible);

  // Normalize cost and duration across eligible arms.
  const lambda = Number.isFinite(options.lambda) ? options.lambda : DEFAULT_LAMBDA;
  const mu = Number.isFinite(options.mu) ? options.mu : DEFAULT_MU;
  const rng = typeof options.rng === 'function' ? options.rng : Math.random;

  let maxCost = 0;
  let maxDur = 0;
  for (const c of eligible) {
    if (Number.isFinite(c.avgCost) && c.avgCost > maxCost) maxCost = c.avgCost;
    if (Number.isFinite(c.avgDurationMs) && c.avgDurationMs > maxDur) maxDur = c.avgDurationMs;
  }

  const lowRisk = kind === 'docs' || kind === 'tooling';
  for (const c of eligible) {
    c.mean = c.alpha / (c.alpha + c.beta);
    const normCost = maxCost > 0 && Number.isFinite(c.avgCost) ? c.avgCost / maxCost : 0;
    const normDur = maxDur > 0 && Number.isFinite(c.avgDurationMs) ? c.avgDurationMs / maxDur : 0;
    const penalty = lambda * normCost + mu * normDur;
    c.greedyScore = c.mean - penalty;
    c.sample = sampleBeta(c.alpha, c.beta, rng);
    c.score = c.sample - penalty;
  }

  const compareArms = (scoreKey) => (a, b) => {
    const diff = b[scoreKey] - a[scoreKey];
    if (Math.abs(diff) > 1e-6) return diff;
    if (lowRisk) {
      const ca = Number.isFinite(a.avgCost) ? a.avgCost : Number.POSITIVE_INFINITY;
      const cb = Number.isFinite(b.avgCost) ? b.avgCost : Number.POSITIVE_INFINITY;
      if (ca !== cb) return ca - cb;
    }
    const ea = a.effort ? (EFFORT_RANK[a.effort] || 0) : 0;
    const eb = b.effort ? (EFFORT_RANK[b.effort] || 0) : 0;
    if (ea !== eb) return ea - eb;
    return `${a.tool}:${a.model || ''}`.localeCompare(`${b.tool}:${b.model || ''}`);
  };

  const greedySorted = eligible.slice().sort(compareArms('greedyScore'));
  const greedyBest = greedySorted[0];

  // Exploration guardrails.
  const requestedRate = Number.isFinite(options.exploreRate) ? options.exploreRate : DEFAULT_EXPLORE_RATE;
  let exploreRate = Math.min(MAX_EXPLORE_RATE, Math.max(0, requestedRate));
  if (pins.overridden || options.explore === false) exploreRate = 0;
  if (kind === 'complex' && options.explore !== true) exploreRate = 0;

  const minExploreEffortRank = (EFFORT_RANK[defaultEffort] || 2) - 1;
  const explorePool = eligible.filter((c) => {
    if (maxCostUsd !== null && c.avgCost !== null && c.avgCost > maxCostUsd) return false;
    if (c.effort && (EFFORT_RANK[c.effort] || 0) < minExploreEffortRank) return false;
    return true;
  });

  let chosen = greedyBest;
  let explored = false;
  let propensity = 1;

  if (exploreRate > 0 && explorePool.length > 1) {
    const gate = clampRng(rng);
    if (gate < exploreRate) {
      const sampledPool = explorePool.slice().sort(compareArms('score'));
      chosen = sampledPool[0];
      explored = chosen !== greedyBest;
      propensity = explored
        ? exploreRate / explorePool.length
        : (1 - exploreRate) + exploreRate / explorePool.length;
    } else {
      propensity = 1 - exploreRate;
    }
  }

  const reasons = [];
  reasons.push(`kind=${kind} (archetype ${archetype.tier}/${archetype.effort})`);
  if (pins.overridden) {
    reasons.push('explicit pin override applied');
  } else {
    reasons.push(`posterior=${chosen.level} (alpha=${chosen.alpha.toFixed(2)}, beta=${chosen.beta.toFixed(2)})`);
  }
  if (explored) {
    reasons.push(`explored alternative arm (propensity=${propensity.toFixed(4)})`);
  }
  if (kind === 'complex' && options.explore !== true) {
    reasons.push('exploration blocked on complex kind');
  }

  const skills = recommendSkillsSafe(task, kind, cfg, options, (inputObj && inputObj.owns) || options.owns);

  return {
    tool: chosen.tool,
    model: chosen.model,
    effort: chosen.effort,
    tier: chosen.tier,
    kind,
    skills,
    confidence: confidenceFromCount(chosen.count),
    reasons,
    explored,
    propensity,
    candidates: greedySorted,
    overridden: pins.overridden,
    policyVersion: POLICY_VERSION,
  };
}

function parseArgs(argv = []) {
  let task = '';
  let kind = null;
  let owns = [];
  let explain = false;
  let json = false;
  let explore;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { help: true };
    if (a === '--json') json = true;
    else if (a === '--explain') explain = true;
    else if (a === '--explore') explore = true;
    else if (a === '--no-explore') explore = false;
    else if (a === '--kind' && i + 1 < argv.length) kind = argv[++i];
    else if (a === '--owns' && i + 1 < argv.length) {
      owns = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (!a.startsWith('-') && !task) {
      task = a;
    }
  }
  return { task, kind, owns, explain, json, explore };
}

function formatHelp() {
  return [
    'usage: roostr route "<task>" [--kind <k>] [--owns <p1,p2>] [--explain] [--json]',
    '',
    'Route a task to an optimal (tool, model, effort) arm using empirical evidence and guardrails.',
    '',
    'options:',
    '  --kind <kind>       override detected task kind',
    '  --owns <p1,p2>      comma-separated owned paths',
    '  --explain           include candidate arm scores and posteriors',
    '  --json              output JSON decision',
    '  -h, --help          display this help text',
  ].join('\n');
}

function main(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const opts = parseArgs(argv);
  if (opts.help || !opts.task) {
    stdout.write(`${formatHelp()}\n`);
    return opts.help ? 0 : 2;
  }

  const crewPath = crewfile.findCrewFile(process.cwd());
  const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
  const decision = route(
    { task: opts.task, kind: opts.kind, owns: opts.owns },
    { crew, explore: opts.explore },
  );

  if (opts.json) {
    stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
    return 0;
  }

  const lines = [
    `kind:       ${decision.kind}`,
    `arm:        tool=${decision.tool} model=${decision.model || 'default'} effort=${decision.effort || 'none'} (${decision.tier})`,
    `confidence: ${decision.confidence} | explored=${decision.explored} | propensity=${decision.propensity.toFixed(4)} | overridden=${decision.overridden}`,
    `policy:     ${decision.policyVersion}`,
    `reasons:    ${decision.reasons.join('; ')}`,
  ];
  if (decision.skills.length) {
    lines.push(`skills:     ${decision.skills.map((s) => s.name).join(', ')}`);
  }
  if (opts.explain) {
    lines.push('candidates:');
    for (const c of decision.candidates) {
      lines.push(`  - ${c.tool}/${c.model || 'default'}/${c.effort || 'none'} score=${c.greedyScore.toFixed(3)} mean=${c.mean.toFixed(3)} a=${c.alpha.toFixed(2)} b=${c.beta.toFixed(2)} level=${c.level}`);
    }
  }
  stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

module.exports = {
  POLICY_VERSION,
  ARCHETYPES,
  KIND_SEVERITY,
  detectKind,
  sampleBeta,
  posteriorForArm,
  enforceMonotonicPriors,
  route,
  parseArgs,
  main,
};

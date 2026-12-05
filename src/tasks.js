'use strict';
// `crew-board tasks [--file <path>] [--crew <file>] [--json]`
//
// Reads the machine readable task list the Head Honcho writes next to the plan.
// The list is the bridge between prose briefs and the board: one row per work
// package, with its kind, owners, brief, report, dependencies and any explicit
// effort or model override. The command validates it and runs the same advisor
// used at spawn time, so a plan can be checked before work starts.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const crypto = require('node:crypto');
const advisor = require('./advisor');
const config = require('./config');
const crewfile = require('./crewfile');
const state = require('./state');
const runner = require('./runner');
const capabilities = require('./tools/capabilities');
const registry = require('./registry');
const t3remote = require('./t3remote');
const ledger = require('./ledger');
const webhooks = require('./webhooks');
const skillsIndex = require('./skills-index');
const skillsRecommend = require('./skills-recommend');

const TASK_FILE = path.join('docs', 'orchestration', 'tasks.json');
const STATUSES = ['pending', 'working', 'done', 'blocked'];
const USAGE = [
  'usage: roostr tasks [--file <path>] [--crew <file>] [--json]',
  '       roostr tasks dispatch [--file <path>] [--root <dir>] [--dry-run] [--max <n>] [--keep-going] [--json]',
  '       roostr tasks approve [--file <path>] [--by <name>] [--json]',
  '       roostr tasks verify <task-id> [--file <path>] [--cwd <dir>] [--json]',
  '       roostr tasks archive [--file <path>] [--json]',
].join('\n');

function text(v, max = 200) {
  return typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : '';
}

function stringList(v, max = 20) {
  if (!Array.isArray(v)) return null;
  return v.map((x) => text(x, 200)).filter(Boolean).slice(0, max);
}

function taskFile(cwd = process.cwd()) {
  return path.resolve(cwd, TASK_FILE);
}

function load(file = taskFile()) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('task list must be a JSON object');
  return raw;
}

// A plan is approved for an exact content hash. Any edit after approval drops
// the gate until it is approved again, so a changed brief cannot ride an old
// approval. The approval block itself is excluded from the hash.
function planHash(raw) {
  const body = { ...(raw || {}) };
  delete body.approval;
  return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

function approvalStatus(raw) {
  const approval = raw && raw.approval;
  if (!approval || approval.approved !== true) return { ok: false, reason: 'plan not approved' };
  if (approval.hash !== planHash(raw)) return { ok: false, reason: 'plan changed since approval' };
  return { ok: true, approval };
}

function registerOrchestratorOwner(owner, cwd, deps = {}) {
  const name = text(owner, 80);
  if (!name) return null;
  return registry.registerWorker({
    id: name,
    role: 'orchestrator',
    mode: 'orchestrator',
    state: 'working',
    cwd: path.resolve(cwd || process.cwd()),
  }, deps.registryOptions || {});
}

// Worker names are an optional fun alias because workers are ephemeral. A draw
// that fails, returns nothing, or collides never blocks a dispatch.
function drawWorkerName(cfg, exclude = [], deps = {}) {
  const language = (cfg && cfg.headLanguage) || 'en';
  try {
    if (typeof deps.drawName === 'function') {
      const drawn = deps.drawName({ language, exclude });
      return text(drawn, 80) || null;
    }
    const names = require('./names');
    const drawn = names.drawFor({ language, count: 1, exclude, role: 'worker' });
    const first = Array.isArray(drawn) ? drawn[0] : drawn;
    return text(first, 80) || null;
  } catch {
    return null;
  }
}

// Every id and name already on the board, plus the orchestrator and the worker
// being dispatched, so a new alias never shadows a permanent identity.
function nameExcludes(owner, workerId, deps = {}) {
  const out = new Set([owner, workerId].filter(Boolean).map((v) => String(v).toLowerCase()));
  try {
    for (const rec of registry.listWorkers(deps.registryOptions || {})) {
      if (rec.id) out.add(String(rec.id).toLowerCase());
      if (rec.name) out.add(String(rec.name).toLowerCase());
      if (rec.role === 'orchestrator' || rec.role === 'head-honcho') {
        if (rec.owner) out.add(String(rec.owner).toLowerCase());
      }
    }
  } catch {
    // A registry read is best effort here; naming never fails a dispatch.
  }
  return [...out];
}

async function approve(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const file = flagValue(argv, '--file') || deps.file || taskFile();
  const by = flagValue(argv, '--by') || process.env.ROOSTR_ACTOR || 'orchestrator';
  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const hash = planHash(raw);
  raw.approval = { approved: true, by: text(by, 80) || 'orchestrator', at: new Date().toISOString(), hash };
  try {
    state.writeJson(file, raw);
  } catch (e) {
    stderr.write(`roostr tasks: could not write ${file}: ${e.message}\n`);
    return 1;
  }
  const cwd = deps.cwd || process.cwd();
  const crewPath = flagValue(argv, '--crew') || deps.crewFile || crewfile.findCrewFile(cwd);
  const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
  const owner = flagValue(argv, '--owner') || deps.owner || (crew && crew.orchestrator) || null;
  if (owner) registerOrchestratorOwner(owner, cwd, deps);
  if (argv.includes('--json')) stdout.write(`${JSON.stringify(raw.approval, null, 2)}\n`);
  else stdout.write(`approved ${path.basename(file)} by ${raw.approval.by} (${hash.slice(0, 12)})\n`);
  return 0;
}

function validate(raw, options = {}) {
  const errors = [];
  const warnings = [];
  const tasks = [];
  const index = options.index === undefined ? skillsIndex.loadIndex() : options.index;
  const knownSkills = index ? new Set(index.skills.map((s) => s.name)) : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { plan: null, tasks, errors: ['task list must be a JSON object'], warnings };
  }
  const version = raw.version === undefined ? raw.schema : raw.version;
  if (version !== undefined && version !== 1) errors.push('version must be 1');
  const plan = text(raw.plan, 240);
  if (!Array.isArray(raw.tasks)) errors.push('tasks must be an array');
  const seen = new Set();
  for (const [i, t] of (Array.isArray(raw.tasks) ? raw.tasks : []).entries()) {
    const at = `tasks[${i}]`;
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    const id = text(t.id, 80);
    if (!id) errors.push(`${at}.id is required`);
    else if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id)) errors.push(`${at}.id must be lowercase letters, numbers and hyphens`);
    else if (seen.has(id)) errors.push(`${at}.id "${id}" is duplicated`);
    else seen.add(id);
    const title = text(t.title, 200);
    if (!title) errors.push(`${at}.title is required`);
    const kind = text(t.kind, 40);
    if (!kind) errors.push(`${at}.kind is required`);
    else if (!config.TASK_KINDS.includes(kind)) errors.push(`${at}.kind must be one of ${config.TASK_KINDS.join(', ')}`);
    const brief = text(t.brief, 240);
    const report = text(t.report, 240);
    if (!brief) errors.push(`${at}.brief is required`);
    if (!report) errors.push(`${at}.report is required`);
    const status = text(t.status, 20) || 'pending';
    if (!STATUSES.includes(status)) errors.push(`${at}.status must be one of ${STATUSES.join(', ')}`);
    const placement = text(t.placement, 10) || text(t.host, 10) || 'ovh';
    if (!['ovh', 'mac'].includes(placement)) errors.push(`${at}.placement must be ovh or mac`);
    const tool = text(t.tool, 40);
    const effort = text(t.effort, 12);
    if (effort && !config.EFFORTS.includes(effort)) errors.push(`${at}.effort must be low, medium, high, xhigh or max`);
    const model = text(t.model, 120);
    // Refuse an effort the model cannot honour; warn (and later record null) when
    // the tool cannot pass one. An auto tool defaults to the dsh harness for
    // DeepSeek models; an explicit tool is respected.
    const evalTool = tool || capabilities.preferToolForModel('opencode', model);
    const effortDecision = capabilities.validateEffort(evalTool, model, effort);
    if (effortDecision.status === 'unsupported') errors.push(`${at}.${effortDecision.error}`);
    else if (effortDecision.warning) warnings.push(`${at}: ${effortDecision.warning}`);
    if (t.baseSha !== undefined && typeof t.baseSha !== 'string') errors.push(`${at}.baseSha must be a string`);
    const baseSha = text(t.baseSha, 80);
    if (t.verify !== undefined && typeof t.verify !== 'string') errors.push(`${at}.verify must be a string`);
    const verify = text(t.verify, 500);
    const fallbacks = stringList(t.fallbacks, 5);
    if (t.fallbacks !== undefined && fallbacks === null) errors.push(`${at}.fallbacks must be an array`);
    const ownsRaw = t.owns === undefined ? t.owners : t.owns;
    const owns = stringList(ownsRaw, 40);
    if (ownsRaw !== undefined && owns === null) errors.push(`${at}.owns must be an array`);
    const dependsRaw = t.depends_on === undefined ? t.dependsOn : t.depends_on;
    const dependsOn = stringList(dependsRaw, 20);
    if (dependsRaw !== undefined && dependsOn === null) errors.push(`${at}.depends_on must be an array`);
    const skillNames = stringList(t.skills, 3);
    if (t.skills !== undefined && skillNames === null) errors.push(`${at}.skills must be an array`);
    if (Array.isArray(t.skills)) {
      for (const [j, value] of t.skills.entries()) {
        if (typeof value !== 'string' || !value.trim()) errors.push(`${at}.skills[${j}] must be a non-empty string`);
      }
    }
    if (Array.isArray(t.skills) && t.skills.length > 3) errors.push(`${at}.skills accepts at most 3`);
    for (const name of skillNames || []) {
      if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(name)) {
        errors.push(`${at}.skills entry "${name}" must be lowercase letters, numbers and hyphens`);
      } else if (knownSkills && !knownSkills.has(name)) {
        errors.push(`${at}.skills names unknown skill "${name}" (run roostr skills index)`);
      }
    }
    if (id && title && kind && brief && report) {
      tasks.push({
        id, title, kind, brief, report, status, tool, effort, model,
        fallbacks: fallbacks || [], owns: owns || [], depends_on: dependsOn || [], skills: skillNames, placement,
        ...(baseSha ? { baseSha } : {}),
        ...(verify ? { verify } : {}),
      });
    }
  }
  for (const t of tasks) {
    for (const dep of t.depends_on) {
      if (!seen.has(dep)) errors.push(`task "${t.id}" depends on unknown task "${dep}"`);
    }
  }
  // Detect dependency cycles (P0-4)
  const deps = new Map();
  for (const t of tasks) deps.set(t.id, t.depends_on || []);
  const visiting = new Set();
  const visited = new Set();
  function hasCycle(id, stack) {
    if (visited.has(id)) return false;
    if (visiting.has(id)) return stack.includes(id);
    visiting.add(id);
    stack.push(id);
    for (const d of deps.get(id) || []) {
      if (hasCycle(d, stack)) return true;
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    return false;
  }
  // Find cycles
  const cycles = [];
  for (const id of deps.keys()) {
    if (hasCycle(id, [])) {
      // Find which nodes form cycle
      if (!cycles.includes(id)) cycles.push(id);
    }
  }
  if (cycles.length) {
    errors.push(`dependency cycle detected involving: ${cycles.slice(0,5).join(', ')}`);
  }
  if (!tasks.length && !errors.length) errors.push('task list has no tasks');
  return { plan: plan || null, tasks, errors, warnings };
}

function applyOverrides(rec, task, cfg) {
  const out = { ...rec };
  if (task.tool) {
    out.recommendedTool = task.tool;
    out.toolSource = 'task-file';
  }
  if (task.effort && config.EFFORTS.includes(task.effort)) {
    out.recommendedEffort = task.effort;
    out.recommendedTier = config.TIER_BY_EFFORT[task.effort];
    out.source = 'task-file';
  }
  if (task.model) {
    out.preferredModel = task.model;
    out.modelSource = 'task-file';
    if (cfg.disabledModels.includes(task.model)) {
      out.recommendedModel = null;
      out.modelWarning = 'configure an available model';
      out.requiresModelChoice = true;
    } else {
      out.recommendedModel = task.model;
      out.requiresModelChoice = false;
      out.modelWarning = null;
    }
  }
  if (task.fallbacks && task.fallbacks.length) {
    out.fallbacks = task.fallbacks.slice(0, 5);
    out.availableFallbacks = out.fallbacks.filter((m) => !cfg.disabledModels.includes(m));
  }
  return out;
}

// Skills attached to a task, in the order the dispatch prompt will list them.
// Explicit names win; an empty list falls through to automatic picks only when
// config.skills.auto is on. A missing index is an empty list, never an error.
function resolveSkills(task, cfg, index) {
  if (!cfg || !cfg.skills || cfg.skills.enabled === false) return [];
  if (String(process.env.ROOSTR_SKILLS || '').trim().toLowerCase() === 'off') return [];
  const idx = index === undefined ? skillsIndex.loadIndex() : index;
  if (!idx || !Array.isArray(idx.skills)) return [];
  const explicit = Array.isArray(task.skills) ? task.skills.slice(0, 3) : [];
  if (explicit.length) {
    const picks = [];
    for (const name of explicit) {
      const skill = idx.skills.find((s) => s.name === name);
      if (!skill) continue;
      picks.push({ name: skill.name, hash: skill.hash, bytes: skill.bytes, path: skillsIndex.skillFile(skill) });
    }
    return picks;
  }
  if (!cfg.skills.auto) return [];
  return skillsRecommend
    .recommend(`${task.title || ''} ${task.brief || ''}`, task.kind, { index: idx, config: cfg, maxPerTask: cfg.skills.maxPerTask })
    .map((p) => ({ name: p.name, hash: p.hash, bytes: p.bytes, path: p.path }));
}

// The worker prompt: the brief pointer block, then one skills pointer line per
// attached skill. Bodies stay out; the worker reads them itself. `options.mapPath`
// rewrites every path for a mac worker so no local checkout path crosses the
// link; it defaults to identity, so an OVH prompt is byte-for-byte unchanged.
function buildTaskPrompt(task, worktree, skills = [], options = {}) {
  const mapPath = typeof options.mapPath === 'function' ? options.mapPath : (p) => p;
  const where = mapPath(worktree);
  const base = task.brief
    ? `${task.title}\n\nYou are in ${where}. Read and follow ${mapPath(task.brief)}. Write the report to ${mapPath(task.report)}. Use absolute paths under ${where} and do not cd to the main repo. Run the package tests and ./verify.sh before reporting.`
    : task.title;
  const lines = (skills || []).filter((s) => s && s.path).map((s) => `Skills: read ${mapPath(s.path)} for ${s.name}`);
  return lines.length ? `${base}\n\n${lines.join('\n')}` : base;
}

function enrich(list, { config: cfg = null, crew = null } = {}) {
  const c = cfg || config.loadConfig().config;
  return list.tasks.map((task) => ({
    ...task,
    recommendation: applyOverrides(advisor.recommend(task.title, null, task.model || null, { kind: task.kind, crew, config: c }), task, c),
  }));
}

function formatTable(rows) {
  const lines = ['id                kind      effort  tier       model                    conf    status'];
  for (const r of rows) {
    const rec = r.recommendation;
    const model = rec.recommendedModel || (rec.requiresModelChoice ? '<choose>' : '?');
    lines.push([
      r.id.padEnd(17),
      r.kind.padEnd(9),
      rec.recommendedEffort.padEnd(7),
      rec.recommendedTier.padEnd(10),
      model.padEnd(24),
      rec.confidence.padEnd(7),
      r.status,
    ].join(' '));
    if (rec.fallbacks.length) lines.push(`  fallbacks: ${rec.fallbacks.join(', ')}`);
    if (rec.requiresModelChoice) lines.push('  choice: preferred model is disabled, pick one fallback');
  }
  return lines.join('\n');
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

// -----------------------------------------------------------------------------
// Self-driving dispatch and the `owns` gate
// -----------------------------------------------------------------------------

// Run a program with an argv array (never a shell) and resolve with a small
// result object so callers do not have to branch on an Error.
function execFileP(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { maxBuffer: 8 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
        error: err || null,
      });
    });
  });
}

function splitLines(text) {
  return String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

function normalizeOwn(p) {
  const s = String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!s || s.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(s)) return '';
  return s;
}

function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const withTokens = escaped
    .replace(/\*\*\//g, '\0GLOBSTAR_SLASH\0')
    .replace(/\/\*\*/g, '\0SLASH_GLOBSTAR\0')
    .replace(/\*\*/g, '\0GLOBSTAR\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\0GLOBSTAR_SLASH\0/g, '(?:[^/]+/)*')
    .replace(/\0SLASH_GLOBSTAR\0/g, '/.*')
    .replace(/\0GLOBSTAR\0/g, '.*');
  return new RegExp(`^${withTokens}$`);
}

function ownMatches(rel, pattern) {
  if (!pattern) return false;
  if (pattern.includes('*')) return globToRegex(pattern).test(rel);
  return rel === pattern || rel.startsWith(`${pattern}/`);
}

// The owns gate: every changed path must be one the task declared it owns.
// Supports exact paths, directory prefixes, and simple globs (* and **).
// A task that edits anything else is blocked before it can be marked done.
function checkOwns(changed = [], owns = []) {
  const patterns = (owns || []).map(normalizeOwn).filter(Boolean);
  const offenders = [];
  for (const f of changed) {
    const raw = String(f || '').trim();
    if (!raw) continue;
    const rel = normalizeOwn(raw);
    if (!rel || !patterns.some((p) => ownMatches(rel, p))) offenders.push(rel || raw);
  }
  return { ok: offenders.length === 0, offenders };
}

// Vendored dependency trees and symlinked artifacts are environment noise, not
// worker edits, so they never fail the owns gate.
function isVendoredArtifact(rel) {
  return /(^|\/)node_modules(\/|$)/.test(String(rel));
}

function isSymlink(rel, cwd) {
  try {
    return fs.lstatSync(path.join(cwd, rel)).isSymbolicLink();
  } catch {
    return false;
  }
}

// Every path this worktree touched: committed changes since baseSha (or merge-base
// against main/master) unioned with uncommitted changes against HEAD and
// untracked files. `git diff --name-only` alone misses new or committed files.
async function changedFiles(cmd, cwd, baseSha = null) {
  const out = new Set();
  let usedBase = false;
  const base = typeof baseSha === 'string' ? baseSha.trim() : '';
  if (base) {
    const baseDiff = await cmd('git', ['diff', '--name-only', `${base}..HEAD`], { cwd });
    if (baseDiff.code === 0) {
      for (const f of splitLines(baseDiff.stdout)) out.add(f);
      usedBase = true;
    }
  }
  if (!usedBase) {
    const sym = await cmd('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd });
    if (sym.code === 0 && sym.stdout.trim()) {
      const headRev = await cmd('git', ['rev-parse', 'HEAD'], { cwd });
      const headSha = headRev.code === 0 ? headRev.stdout.trim() : '';
      for (const branch of ['main', 'master']) {
        const mb = await cmd('git', ['merge-base', branch, 'HEAD'], { cwd });
        const mbSha = mb.code === 0 ? mb.stdout.trim() : '';
        if (mbSha) {
          if (!headSha || mbSha !== headSha) {
            const mbDiff = await cmd('git', ['diff', '--name-only', `${mbSha}..HEAD`], { cwd });
            if (mbDiff.code === 0) {
              for (const f of splitLines(mbDiff.stdout)) out.add(f);
            }
          }
          break;
        }
      }
    }
  }
  const head = await cmd('git', ['diff', '--name-only', 'HEAD'], { cwd });
  if (head.code === 0) {
    for (const f of splitLines(head.stdout)) out.add(f);
  } else {
    const plain = await cmd('git', ['diff', '--name-only'], { cwd });
    if (plain.code === 0) for (const f of splitLines(plain.stdout)) out.add(f);
  }
  const untracked = await cmd('git', ['ls-files', '--others', '--exclude-standard'], { cwd });
  if (untracked.code === 0) for (const f of splitLines(untracked.stdout)) out.add(f);
  return [...out].filter((f) => !isVendoredArtifact(f) && !isSymlink(f, cwd)).sort();
}

function readWorktreeSymlinks(repoRoot) {
  for (const name of ['.roostr.toml', '.crew-board.toml']) {
    const p = path.join(repoRoot, name);
    if (!fs.existsSync(p)) continue;
    try {
      const data = crewfile.parseToml(fs.readFileSync(p, 'utf8'));
      const wt = data && data.worktree;
      if (!wt || typeof wt !== 'object' || Array.isArray(wt)) return [];
      if (!Array.isArray(wt.symlink)) return [];
      return wt.symlink.filter((s) => typeof s === 'string').map((s) => s.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

function pathExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function symlinkWorktreeAssets(repoRoot, worktreeDir, symlinks) {
  for (const rawRel of symlinks || []) {
    if (typeof rawRel !== 'string') continue;
    const trimmed = rawRel.trim();
    if (!trimmed || path.isAbsolute(trimmed)) continue;
    const rel = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) continue;
    const srcPath = path.join(repoRoot, rel);
    const dstPath = path.join(worktreeDir, rel);
    if (!fs.existsSync(srcPath) || pathExists(dstPath)) continue;
    try {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.symlinkSync(srcPath, dstPath);
    } catch {
      // Never fail dispatch if a symlink cannot be created.
    }
  }
}

function markTaskStatus(raw, id, status) {
  if (!raw || !Array.isArray(raw.tasks)) return false;
  const t = raw.tasks.find((x) => x && x.id === id);
  if (!t) return false;
  t.status = status;
  return true;
}

function formatDispatch(r) {
  const target = r.remoteWorktree && r.remoteWorktree !== r.worktree
    ? `${r.remoteWorktree} (mac; local ${r.worktree})`
    : r.worktree;
  if (r.action === 'would-dispatch') return `would dispatch ${r.id} -> ${target} (branch ${r.branch})`;
  if (r.action === 'dispatched') {
    const pid = r.worker && r.worker.pid ? ` pid=${r.worker.pid}` : '';
    return `dispatched ${r.id} -> ${target}${pid}`;
  }
  if (r.action === 'queued') return `queued ${r.id}: ${r.reason}`;
  return `failed ${r.id}: ${r.error}`;
}

// Find every pending task whose dependencies are done, cut a worktree for it,
// and launch a headless worker there. `--dry-run` prints the plan and touches
// nothing.
async function dispatch(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const dryRun = argv.includes('--dry-run') || deps.dryRun === true;
  const cwd = deps.cwd || process.cwd();
  const file = flagValue(argv, '--file') || deps.file || taskFile();
  const root = flagValue(argv, '--root') || deps.root || path.join(cwd, '.worktrees');
  const cmd = deps.execFile || execFileP;
  const spawnHeadless = deps.spawnHeadless || runner.spawnHeadless;
  const remote = deps.t3Remote || require('./t3remote');
  const cfg = deps.config || config.loadConfig().config;
  const remoteSettings = remote.settings({ config: cfg });
  const skillIdx = deps.skillsIndex === undefined ? skillsIndex.loadIndex() : deps.skillsIndex;

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const checked = validate(raw, { index: skillIdx });
  if (checked.errors.length) {
    for (const e of checked.errors) stderr.write(`roostr tasks: ${e}\n`);
    return 2;
  }

  const done = new Set(checked.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const allReady = checked.tasks.filter((t) => t.status === 'pending' && (t.depends_on || []).every((d) => done.has(d)));
  // Never flood the box: count what is already working and cap the wave. The
  // default is deliberately small; a wider wave is an explicit choice.
  const maxRaw = Number(flagValue(argv, '--max') || process.env.ROOSTR_TASKS_MAX || 4);
  const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 4;
  const working = checked.tasks.filter((t) => t.status === 'working').length;
  const slots = Math.max(0, max - working);
  const ready = allReady.slice(0, slots);
  const keepGoing = argv.includes('--keep-going');

  // A dispatch wave is gated on the plan the human actually read. `--force`
  // exists for a repair run, and says so.
  const gate = approvalStatus(raw);
  const forced = argv.includes('--force') || deps.forceApproval === true;
  if (!forced && !gate.ok && ready.length) {
    for (const t of ready) stderr.write(`roostr tasks: blocked ${t.id}: ${gate.reason}\n`);
    stderr.write('roostr tasks: run `roostr tasks approve` after review, or add --force\n');
    return 3;
  }
  if (forced && !gate.ok) stderr.write(`roostr tasks: warning: ${gate.reason}, dispatching anyway\n`);

  const crewPath = flagValue(argv, '--crew') || deps.crewFile || crewfile.findCrewFile(cwd);
  const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
  const owner = flagValue(argv, '--owner') || deps.owner || (crew && crew.orchestrator) || null;
  if (!dryRun && owner) registerOrchestratorOwner(owner, cwd, deps);

  const results = [];
  let failedWave = false;
  for (const t of ready) {
    if (failedWave && !keepGoing) break;
    const worktree = path.join(root, t.id);
    const branch = `crew/${t.id}`;
    const placement = t.placement || 'ovh';
    const attached = resolveSkills(t, cfg, skillIdx);
    // DeepSeek models run through dsh when the tool is not pinned; a tool that
    // cannot pass an effort records null in the ledger, registry and webhook.
    const taskTool = t.tool || capabilities.preferToolForModel('opencode', t.model);
    const effortDecision = capabilities.validateEffort(taskTool, t.model, t.effort);
    const runEffort = effortDecision.effort;
    if (effortDecision.warning) stderr.write(`roostr tasks: warning: task ${t.id}: ${effortDecision.warning}\n`);
    // A mac prompt must carry Mac paths, so the would-be target is shown too.
    const dryRemote = placement === 'mac' ? t3remote.mapPath(worktree, remoteSettings) : null;
    if (dryRun) {
      results.push({
        id: t.id,
        action: 'would-dispatch',
        worktree,
        branch,
        placement,
        skills: attached.map((s) => s.name),
        remoteWorktree: dryRemote || undefined,
      });
      continue;
    }
    // A mac task never falls back to OVH. A missing host is a clear failure; a
    // sleeping Mac keeps the task pending with a visible reason so a later
    // dispatch retries it.
    if (placement === 'mac') {
      if (!remoteSettings.sshHost) {
        failedWave = true;
        results.push({
          id: t.id,
          action: 'failed',
          worktree,
          branch,
          error: 'mac task needs an sshHost (set ROOSTR_T3_REMOTE_HOST or config t3Remote.sshHost)',
        });
        continue;
      }
      if (!(await remote.probe({ config: cfg }))) {
        results.push({ id: t.id, action: 'queued', worktree, branch, reason: 'mac offline' });
        continue;
      }
    }
    // Every path a mac worker will read or write is mapped before it crosses
    // the link: the worktree, the brief and report pointers, and each attached
    // skill. An absolute path outside cwdMap is refused here, before a worktree
    // is cut or a worker starts, and never silently left pointing at this box.
    let launchWorktree = worktree;
    let promptSkills = attached;
    let mapPath = null;
    let mapError = null;
    if (placement === 'mac') {
      mapPath = (p) => t3remote.mapPath(p, remoteSettings, { strict: true });
      try {
        launchWorktree = mapPath(worktree);
        promptSkills = attached.map((s) => ({ ...s, path: mapPath(s.path) }));
        if (t.brief) mapPath(t.brief);
        if (t.report) mapPath(t.report);
      } catch (e) {
        mapError = e.message;
      }
    }
    if (mapError) {
      failedWave = true;
      results.push({ id: t.id, action: 'failed', worktree, branch, error: mapError });
      continue;
    }
    // A worker alias is cosmetic and optional. Any failure here leaves it null
    // and the dispatch goes ahead with the worker id as its display name.
    const workerName = drawWorkerName(cfg, nameExcludes(owner, t.id, deps), deps);
    let worker = null;
    let error = null;
    let runId = null;
    let baseSha = null;
    const symlinks = deps.worktreeSymlinks || readWorktreeSymlinks(cwd);
    try {
      const wt = await cmd('git', ['worktree', 'add', worktree, '-b', branch], { cwd });
      if (wt.code !== 0) {
        error = (wt.stderr || wt.stdout || 'git worktree add failed').trim();
      } else {
        const rev = await cmd('git', ['rev-parse', 'HEAD'], { cwd });
        if (rev.code === 0 && rev.stdout.trim()) baseSha = rev.stdout.trim();
        symlinkWorktreeAssets(cwd, worktree, symlinks);
        try {
          const spawned = ledger.spawn({
            pane: t.id,
            task: t.id,
            role: 'worker',
            kind: t.kind || 'feature',
            model: t.model || null,
            effort: runEffort,
            skills: attached.map((s) => ({ name: s.name, hash: s.hash, bytes: s.bytes })),
          }, deps.ledgerFile);
          runId = spawned.entry.runId;
        } catch {
          // A ledger hiccup never fails a live dispatch.
        }
        const out = await spawnHeadless({
          id: t.id,
          runId,
          name: workerName || undefined,
          kind: taskTool,
          task: buildTaskPrompt(t, worktree, attached, mapPath ? { mapPath } : {}),
          skills: promptSkills,
          cwd: worktree,
          model: t.model || null,
          effort: runEffort,
          placement,
          placementReason: placement === 'mac' ? 'task is mac-marked' : null,
          owner: owner || null,
          orchestrator: owner || deps.orchestrator || 'head-honcho',
          registryFile: deps.registryFile,
          logsDir: deps.logsDir,
          remote: placement === 'mac' ? remoteSettings : undefined,
        }, deps.spawnDeps || {});
        if (out && out.error) error = out.error;
        else worker = out;
      }
    } catch (e) {
      error = e.message;
      if (process.env.T3REMOTE_DEBUG) console.error(e.stack);
    }
    if (error) {
      failedWave = true;
      results.push({ id: t.id, action: 'failed', worktree, branch, error });
    } else {
      const rawTask = Array.isArray(raw.tasks) ? raw.tasks.find((x) => x && x.id === t.id) : null;
      if (rawTask) {
        if (rawTask.runId) rawTask.reworkCount = (rawTask.reworkCount || 0) + 1;
        rawTask.runId = runId;
        rawTask.worktree = worktree;
        if (baseSha) rawTask.baseSha = baseSha;
      }
      markTaskStatus(raw, t.id, 'working');
      try {
        webhooks.emit('worker.spawned', {
          worker_id: t.id,
          pane_id: t.id,
          task: t.id,
          agent: taskTool,
          model: t.model || null,
          effort: runEffort,
          run_id: runId,
          status: 'working',
          severity: 'info',
        }).catch(() => {});
      } catch {
        // Webhooks never fail a dispatch.
      }
      results.push({
        id: t.id,
        action: 'dispatched',
        worktree,
        remoteWorktree: placement === 'mac' ? launchWorktree : undefined,
        branch,
        worker,
        runId,
        skills: attached.map((s) => s.name),
      });
    }
  }
  if (allReady.length > ready.length) {
    stderr.write(`roostr tasks: ${allReady.length - ready.length} ready task(s) held by the concurrency cap (${max})\n`);
  }

  if (!dryRun && results.some((r) => r.action === 'dispatched')) {
    try {
      state.writeJson(file, raw);
    } catch (e) {
      stderr.write(`roostr tasks: could not update ${file}: ${e.message}\n`);
    }
  }

  if (json) {
    stdout.write(JSON.stringify({
      dispatched: results.filter((r) => r.action === 'dispatched').length,
      queued: results.filter((r) => r.action === 'queued').length,
      results,
    }, null, 2) + '\n');
  } else if (results.length === 0) {
    stdout.write('no pending tasks are ready (nothing pending, or dependencies unfinished)\n');
  } else {
    for (const r of results) stdout.write(formatDispatch(r) + '\n');
  }
  return results.some((r) => r.action === 'failed') ? 1 : 0;
}

function resolveVerifyCwd(id, rawTask, baseCwd, argv = [], deps = {}) {
  const explicitCwd = flagValue(argv, '--cwd') || deps.verifyCwd || null;
  if (explicitCwd) return path.resolve(baseCwd, explicitCwd);
  const recorded = rawTask && typeof rawTask.worktree === 'string' ? rawTask.worktree.trim() : '';
  if (recorded) {
    const resolvedRecorded = path.resolve(baseCwd, recorded);
    if (fs.existsSync(resolvedRecorded)) return resolvedRecorded;
  }
  const wtRoot = flagValue(argv, '--root') || deps.root || path.join(baseCwd, '.worktrees');
  const candidate = path.join(wtRoot, id);
  if (fs.existsSync(candidate)) return candidate;
  return baseCwd;
}

// Verify one task: its diff must stay inside its owns, then the repo's
// verify.sh runs with HERDR_ENV unset. The outcome is appended to the ledger.
async function verifyTask(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const id = argv.find((a) => !a.startsWith('-'));
  if (!id) {
    stderr.write('usage: roostr tasks verify <task-id> [--file <path>] [--cwd <dir>] [--json]\n');
    return 2;
  }
  const file = flagValue(argv, '--file') || deps.file || taskFile();
  const cwd = deps.cwd || process.cwd();
  const cmd = deps.execFile || execFileP;
  const ledgerAppend = deps.ledgerAppend || ((entry) => ledger.append(entry, deps.ledgerFile));

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const task = validate(raw).tasks.find((t) => t.id === id);
  if (!task) {
    stderr.write(`roostr tasks: unknown task ${id}\n`);
    return 2;
  }
  const rawTask = Array.isArray(raw.tasks) ? raw.tasks.find((t) => t && t.id === id) : null;
  const runId = (rawTask && rawTask.runId) || task.runId || null;
  const rework = (rawTask && rawTask.reworkCount) || task.reworkCount || 0;
  const baseSha = (rawTask && rawTask.baseSha) || task.baseSha || null;
  const verifyCwd = resolveVerifyCwd(id, rawTask, cwd, argv, deps);

  const changed = await changedFiles(cmd, verifyCwd, baseSha);
  const gate = checkOwns(changed, task.owns);
  const at = new Date().toISOString();

  if (!gate.ok) {
    if (json) {
      stdout.write(JSON.stringify({ task: id, result: 'blocked', gate: 'owns', cwd: verifyCwd, offenders: gate.offenders }, null, 2) + '\n');
    } else {
      stdout.write(`owns gate failed for ${id}: ${gate.offenders.length} changed file(s) outside owns\n`);
      for (const f of gate.offenders) stdout.write(`  unowned: ${f}\n`);
    }
    ledgerAppend({ at, event: 'verify', stage: 'verify', runId, task: id, result: 'blocked', gate: 'owns', offenders: gate.offenders });
    if (runId) {
      ledgerAppend({ at, event: 'outcome', stage: 'verify', runId, outcome: 'fail', rework, cost: null, durationMs: null, note: 'owns gate failed' });
    }
    return 1;
  }

  const verifyArgs = task.verify
    ? ['-u', 'HERDR_ENV', 'sh', '-c', task.verify]
    : ['-u', 'HERDR_ENV', './verify.sh'];
  const run = await cmd('env', verifyArgs, { cwd: verifyCwd, timeout: deps.verifyTimeoutMs || 10 * 60 * 1000 });
  const result = run.code === 0 ? 'pass' : 'fail';
  ledgerAppend({ at, event: 'verify', stage: 'verify', runId, task: id, result, gate: 'ok', changed: changed.length, exitCode: run.code });
  if (runId) {
    ledgerAppend({ at, event: 'outcome', stage: 'verify', runId, outcome: result, rework, cost: null, durationMs: null, note: null });
  }

  if (json) {
    stdout.write(JSON.stringify({ task: id, result, gate: 'ok', cwd: verifyCwd, changed: changed.length, exitCode: run.code }, null, 2) + '\n');
  } else if (run.code === 0) {
    stdout.write(`verify ${id}: pass (${changed.length} changed file(s), all owned)\n`);
  } else {
    stdout.write(`verify ${id}: fail (${task.verify ? 'verify command' : 'verify.sh'} exit ${run.code})\n`);
    if (run.stdout) stdout.write(run.stdout.slice(-4000));
  }
  return run.code === 0 ? 0 : 1;
}

function resolveAutoAccept(task, now = new Date()) {
  if (!task || (task.kind !== 'docs' && task.kind !== 'tests')) return false;
  if (!(task.verifyPassed === true || task.verifyResult === 'pass')) return false;
  if (task.ownsClean === false) return false;
  if (task.reviewedAt || task.reviewOutcome) return false;
  if (!task.verifiedAt) return false;
  const verifiedMs = new Date(task.verifiedAt).getTime();
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  if (!Number.isFinite(verifiedMs) || !Number.isFinite(nowMs)) return false;
  return nowMs - verifiedMs > 24 * 60 * 60 * 1000;
}

async function reviewTask(outcome, argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const id = argv.find((a) => !a.startsWith('-'));
  const cmdName = outcome === 'pass' ? 'accept' : 'reject';
  if (!id) {
    stderr.write(`usage: roostr tasks ${cmdName} <task-id> [--file <path>] [--rework N]${outcome === 'pass' ? ' [--cost N]' : ''} [--note "<text>"] [--json]\n`);
    return 2;
  }
  const file = flagValue(argv, '--file') || deps.file || taskFile();
  const ledgerAppend = deps.ledgerAppend || ((entry) => ledger.append(entry, deps.ledgerFile));

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const rawTask = Array.isArray(raw.tasks) ? raw.tasks.find((t) => t && t.id === id) : null;
  if (!rawTask) {
    stderr.write(`roostr tasks: unknown task ${id}\n`);
    return 2;
  }

  const reworkRaw = flagValue(argv, '--rework');
  const costRaw = flagValue(argv, '--cost');
  const note = flagValue(argv, '--note') || null;
  const at = (deps.now ? deps.now() : new Date()).toISOString();

  if (outcome === 'pass') {
    markTaskStatus(raw, id, 'done');
  } else {
    markTaskStatus(raw, id, 'pending');
    rawTask.reworkCount = (rawTask.reworkCount || 0) + 1;
  }
  state.writeJson(file, raw);

  const rework = reworkRaw != null && Number.isFinite(Number(reworkRaw))
    ? Number(reworkRaw)
    : (rawTask.reworkCount || 0);
  const cost = outcome === 'pass' && costRaw != null && Number.isFinite(Number(costRaw))
    ? Number(costRaw)
    : null;

  if (rawTask.runId) {
    ledgerAppend({
      at,
      event: 'outcome',
      stage: 'review',
      runId: rawTask.runId,
      outcome,
      rework,
      cost,
      durationMs: null,
      note,
    });
  }

  if (json) {
    stdout.write(JSON.stringify({
      task: id,
      status: rawTask.status,
      outcome,
      runId: rawTask.runId || null,
      reworkCount: rawTask.reworkCount || 0,
    }, null, 2) + '\n');
  } else {
    stdout.write(`${cmdName} ${id}: ${rawTask.status}${rawTask.runId ? ` (runId ${rawTask.runId})` : ''}\n`);
  }
  return 0;
}

function acceptTask(argv = [], deps = {}) {
  return reviewTask('pass', argv, deps);
}

function rejectTask(argv = [], deps = {}) {
  return reviewTask('fail', argv, deps);
}

async function archiveTasks(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const file = flagValue(argv, '--file') || deps.file || taskFile();

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }

  const allTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const doneTasks = allTasks.filter((t) => t && t.status === 'done');
  const remaining = allTasks.filter((t) => !t || t.status !== 'done');

  if (doneTasks.length === 0) {
    if (json) {
      stdout.write(JSON.stringify({ archived: 0, remaining: remaining.length, archiveFile: null }, null, 2) + '\n');
    } else {
      stdout.write('archived 0 done task(s)\n');
    }
    return 0;
  }

  const now = deps.now ? deps.now() : new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const archiveDir = deps.archiveDir || path.join(path.dirname(file), 'archive');
  const archiveFile = path.join(archiveDir, `${dateStr}.json`);

  let archiveDoc = { version: 1, archivedAt: now.toISOString(), tasks: [] };
  if (fs.existsSync(archiveFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
      if (existing && typeof existing === 'object' && Array.isArray(existing.tasks)) {
        archiveDoc = existing;
      }
    } catch (e) {
      stderr.write(`roostr tasks: could not read archive ${archiveFile}: ${e.message}\n`);
      return 1;
    }
  }
  archiveDoc.archivedAt = now.toISOString();
  archiveDoc.tasks = [...archiveDoc.tasks, ...doneTasks];

  try {
    fs.mkdirSync(archiveDir, { recursive: true });
    state.writeJson(archiveFile, archiveDoc);
    raw.tasks = remaining;
    state.writeJson(file, raw);
  } catch (e) {
    stderr.write(`roostr tasks: could not write archive: ${e.message}\n`);
    return 1;
  }

  if (json) {
    stdout.write(JSON.stringify({ archived: doneTasks.length, remaining: remaining.length, archiveFile }, null, 2) + '\n');
  } else {
    stdout.write(`archived ${doneTasks.length} done task(s) to ${archiveFile} (${remaining.length} remaining)\n`);
  }
  return 0;
}

function main(argv = []) {
  const sub = argv[0];
  if (sub === 'dispatch') return dispatch(argv.slice(1));
  if (sub === 'approve') return approve(argv.slice(1));
  if (sub === 'verify') return verifyTask(argv.slice(1));
  if (sub === 'accept') return acceptTask(argv.slice(1));
  if (sub === 'reject') return rejectTask(argv.slice(1));
  if (sub === 'archive') return archiveTasks(argv.slice(1));
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const json = argv.includes('--json');
  const file = flagValue(argv, '--file') || taskFile();
  let raw;
  try {
    raw = load(file);
  } catch (e) {
    process.stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const checked = validate(raw, { index: skillsIndex.loadIndex() });
  if (checked.errors.length) {
    for (const e of checked.errors) process.stderr.write(`roostr tasks: ${e}\n`);
    return 2;
  }
  for (const wmsg of checked.warnings) process.stderr.write(`roostr tasks: warning: ${wmsg}\n`);
  const crewPath = flagValue(argv, '--crew') || crewfile.findCrewFile(process.cwd());
  const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
  const rows = enrich(checked, { crew });
  if (json) {
    process.stdout.write(JSON.stringify({ plan: checked.plan, tasks: rows }, null, 2) + '\n');
  } else {
    process.stdout.write(`${checked.plan ? `plan: ${checked.plan}\n` : ''}${formatTable(rows)}\n`);
  }
  return 0;
}

module.exports = {
  TASK_FILE, STATUSES, USAGE, taskFile, load, validate, planHash, approvalStatus, approve, markTaskStatus, applyOverrides, enrich, formatTable, flagValue, main,
  execFileP, normalizeOwn, checkOwns, changedFiles, resolveVerifyCwd, dispatch, verifyTask, acceptTask, rejectTask, archiveTasks, resolveAutoAccept, resolveSkills, buildTaskPrompt,
};

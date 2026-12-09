'use strict';
// Deterministic skill recommendation. Tag hits outrank description hits, a
// matching task kind counts like a tag, and a skill over its allowed byte
// budget is penalised by 1 point per extra 2 KB. The per-skill budget is the
// 64 KB hard cap unless an import set a lower one. No skill is dropped for its
// size: a total byte cap applies only when the caller or config sets one. No
// model call, so the same input always ranks the same way.

const skillsIndex = require('./skills-index');
const config = require('./config');
const evidence = require('./evidence');
const memory = require('./memory');
const skillLibrary = require('./skill-library');

const SKILLS_MAX = 5;
const MIN_SCORE = 3;
const DEFAULT_BYTE_BUDGET = Infinity; // no total cap unless one is configured
const LIFT_MIN_RUNS = 5;
const LIFT_WEIGHT = 10;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'you', 'your', 'that', 'this', 'from', 'into', 'are', 'was', 'were',
  'not', 'but', 'all', 'any', 'can', 'use', 'using', 'read', 'run', 'write', 'add', 'make', 'its',
  'has', 'have', 'will', 'when', 'then', 'than', 'over', 'under', 'also', 'one', 'two', 'per',
  'task', 'tasks', 'work', 'worktree', 'repo', 'report', 'brief', 'path', 'paths', 'file', 'files',
]);
const BYTE_LIMIT = 64 * 1024;
const USAGE = 'usage: roostr skills recommend --task "<text>" --kind <kind> [--project <name>] [--owns <p1,p2>] [--json]';

// A word and its plain inflections match each other: deploy, deploys, deployed
// and deploying share one stem. Only long words are cut, so short ones such as
// "css" or "bus" stay whole.
function stem(word) {
  if (word.length < 6) return word;
  return word.replace(/(ing|ed|es|s)$/, '');
}

function tokens(value) {
  const out = new Set();
  for (const m of String(value || '').toLowerCase().matchAll(/[a-z0-9][a-z0-9+#.-]{1,}/g)) {
    const word = m[0].replace(/[.]+$/, '');
    if (word.length < 3 || STOPWORDS.has(word)) continue;
    out.add(stem(word));
  }
  return out;
}

function tagTerms(skill) {
  return new Set((skill.tags || []).flatMap((t) => [...tokens(t)]));
}

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function matchesPath(filePath, pattern) {
  const f = normalizePath(filePath);
  const p = normalizePath(pattern);
  if (!f || !p) return false;
  if (p.includes('*') || p.includes('?')) {
    const escaped = p
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\u0000')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/\u0000/g, '.*');
    return new RegExp(`^${escaped}$`).test(f);
  }
  if (p.endsWith('/')) return f.startsWith(p);
  return f === p || f.startsWith(`${p}/`);
}

function resolveProject(options = {}) {
  if (typeof options.project === 'string') return options.project.trim();
  if (options.project === null) return '';
  if (typeof options.repo === 'string') return options.repo.trim();
  if (options.repo === null) return '';
  const dir = options.cwd || process.cwd();
  try {
    return memory.repoName(dir) || '';
  } catch {
    return '';
  }
}

// Unscoped skills (no projects and no paths) stay global. A scoped skill is
// eligible only when the repo name matches `projects` or an `owns` path matches
// `paths`.
function skillMatchesScope(skill, { project = '', owns = [] } = {}) {
  const skillProjects = Array.isArray(skill.projects) ? skill.projects.filter(Boolean) : [];
  const skillPaths = Array.isArray(skill.paths) ? skill.paths.filter(Boolean) : [];
  if (skillProjects.length === 0 && skillPaths.length === 0) return true;
  const targetProject = String(project || '').trim().toLowerCase();
  const projectMatch = Boolean(targetProject)
    && skillProjects.some((p) => String(p).trim().toLowerCase() === targetProject);
  const pathMatch = owns.some((own) => skillPaths.some((pat) => matchesPath(own, pat)));
  return projectMatch || pathMatch;
}

function scoreSkill(skill, taskTokens, kindToken, owns = []) {
  const tags = tagTerms(skill);
  const desc = tokens(skill.description);
  const skillPaths = Array.isArray(skill.paths) ? skill.paths : [];
  const reasons = [];
  let score = 0;
  for (const term of taskTokens) {
    if (tags.has(term)) {
      score += 3;
      reasons.push(`tag:${term}`);
    } else if (desc.has(term)) {
      score += 1;
      reasons.push(`description:${term}`);
    }
  }
  if (kindToken) {
    if (tags.has(kindToken)) {
      score += 3;
      reasons.push(`kind:${kindToken}`);
    } else if (desc.has(kindToken)) {
      score += 1;
      reasons.push(`kind:${kindToken}`);
    }
  }
  for (const own of owns) {
    const matched = skillPaths.find((pat) => matchesPath(own, pat));
    if (matched) {
      score += 3;
      reasons.push(`path:${matched}`);
    }
  }
  const budget = Number.isInteger(skill.maxBytes) && skill.maxBytes > 0 ? skill.maxBytes : BYTE_LIMIT;
  if (skill.bytes > budget) score -= Math.ceil((skill.bytes - budget) / 2048);
  return { score, reasons };
}

function buildRunSkillMap(complianceEntries) {
  const map = new Map();
  for (const entry of complianceEntries || []) {
    if (!entry || !entry.runId || !entry.name) continue;
    let set = map.get(entry.runId);
    if (!set) {
      set = new Set();
      map.set(entry.runId, set);
    }
    set.add(entry.name);
  }
  return map;
}

function computeSkillLift(skillName, kind, evidenceRows, runSkillMap) {
  if (!Array.isArray(evidenceRows) || !evidenceRows.length) return null;
  let loadedTotal = 0;
  let loadedPass = 0;
  let notLoadedTotal = 0;
  let notLoadedPass = 0;
  for (const row of evidenceRows) {
    if (!row || typeof row !== 'object') continue;
    if (kind && row.kind && row.kind !== kind) continue;
    const rowSkills = Array.isArray(row.skills)
      ? row.skills
      : (row.runId && runSkillMap.has(row.runId) ? [...runSkillMap.get(row.runId)] : []);
    const hasSkill = rowSkills.some((s) => (typeof s === 'string' ? s === skillName : Boolean(s && s.name === skillName)));
    const passed = evidence.isFirstTryPass(row);
    if (hasSkill) {
      loadedTotal += 1;
      if (passed) loadedPass += 1;
    } else {
      notLoadedTotal += 1;
      if (passed) notLoadedPass += 1;
    }
  }
  if (loadedTotal < LIFT_MIN_RUNS || notLoadedTotal === 0) return null;
  const lift = (loadedPass / loadedTotal) - (notLoadedPass / notLoadedTotal);
  return { lift, n: loadedTotal };
}

function recommend(task, kind, options = {}) {
  const index = options.index === undefined ? skillsIndex.loadIndex() : options.index;
  if (!index || !Array.isArray(index.skills) || !index.skills.length) return [];
  const cfg = options.config || config.loadConfig().config;
  const limit = Number.isInteger(options.maxPerTask)
    ? options.maxPerTask
    : (cfg && cfg.skills && Number.isInteger(cfg.skills.maxPerTask) ? cfg.skills.maxPerTask : 3);
  const cap = Math.max(0, Math.min(SKILLS_MAX, limit));
  if (cap === 0) return [];
  const byteBudget = Number.isInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : (cfg && cfg.skills && Number.isInteger(cfg.skills.maxBytes) && cfg.skills.maxBytes > 0
      ? cfg.skills.maxBytes
      : DEFAULT_BYTE_BUDGET);
  const owns = Array.isArray(options.owns) ? options.owns : (options.owns ? [options.owns] : []);
  const project = resolveProject(options);
  const minScore = Number.isFinite(options.minScore) && options.minScore >= 0 ? options.minScore : MIN_SCORE;
  const explicit = new Set(Array.isArray(options.explicit) ? options.explicit : []);
  const kindToken = tokens(kind).values().next().value || '';
  const taskTokens = tokens(task);
  let evidenceRows = options.evidenceRows;
  if (evidenceRows === undefined) {
    try {
      evidenceRows = evidence.loadRows();
    } catch {
      evidenceRows = [];
    }
  }
  let complianceEntries = options.complianceEntries;
  if (complianceEntries === undefined) {
    try {
      complianceEntries = skillLibrary.defaultLibrary.readCompliance();
    } catch {
      complianceEntries = [];
    }
  }
  const runSkillMap = buildRunSkillMap(complianceEntries);
  const scored = [];
  for (const skill of index.skills) {
    const isExplicit = explicit.has(skill.name);
    if (!isExplicit && !skillMatchesScope(skill, { project, owns })) continue;
    const { score: baseScore, reasons } = scoreSkill(skill, taskTokens, kindToken, owns);
    if (!isExplicit && baseScore < minScore) continue;
    let score = baseScore;
    const liftInfo = computeSkillLift(skill.name, kind, evidenceRows, runSkillMap);
    if (liftInfo) {
      score += LIFT_WEIGHT * liftInfo.lift;
      const pct = Math.round(liftInfo.lift * 100);
      reasons.push(`lift:${pct >= 0 ? '+' : ''}${pct}%(n=${liftInfo.n})`);
    }
    if (!isExplicit && score < minScore) continue;
    if (isExplicit && !reasons.length) reasons.push('explicit');
    scored.push({
      name: skill.name,
      hash: skill.hash || null,
      bytes: skill.bytes,
      path: skillsIndex.skillFile(skill),
      score,
      reason: reasons.slice(0, 5).join(', '),
    });
  }
  scored.sort((a, b) => b.score - a.score || a.bytes - b.bytes || a.name.localeCompare(b.name));
  const picked = [];
  let totalBytes = 0;
  for (const item of scored) {
    if (picked.length >= cap) break;
    if (totalBytes + item.bytes > byteBudget) continue;
    picked.push(item);
    totalBytes += item.bytes;
  }
  return picked;
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function main(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  if (argv.includes('-h') || argv.includes('--help')) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const task = flagValue(argv, '--task');
  const kind = flagValue(argv, '--kind');
  const project = flagValue(argv, '--project') ?? flagValue(argv, '--repo');
  const ownsRaw = flagValue(argv, '--owns');
  const owns = ownsRaw ? ownsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (!task) {
    stderr.write(`roostr skills recommend: --task is required\n${USAGE}\n`);
    return 2;
  }
  if (!kind) {
    stderr.write(`roostr skills recommend: --kind is required\n${USAGE}\n`);
    return 2;
  }
  const recOpts = {};
  if (project !== null) recOpts.project = project;
  if (owns.length) recOpts.owns = owns;
  const picks = recommend(task, kind, recOpts);
  if (argv.includes('--json')) {
    stdout.write(JSON.stringify({ task, kind, skills: picks }, null, 2) + '\n');
  } else if (!picks.length) {
    stdout.write('no matching skills\n');
  } else {
    for (const p of picks) stdout.write(`${p.name} (${p.bytes} bytes): ${p.reason}\n`);
  }
  return 0;
}

module.exports = { STOPWORDS, BYTE_LIMIT, SKILLS_MAX, MIN_SCORE, DEFAULT_BYTE_BUDGET, USAGE, tokens, resolveProject, skillMatchesScope, recommend, main };

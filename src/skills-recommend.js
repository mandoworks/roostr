'use strict';
// Deterministic skill recommendation. Tag hits outrank description hits, a
// matching task kind counts like a tag, and a skill over its allowed byte
// budget is penalised by 1 point per extra 2 KB. The budget defaults to 8 KB
// and can be raised at import time with --max-bytes. No model call, so the
// same input always ranks the same way.

const skillsIndex = require('./skills-index');
const config = require('./config');
const evidence = require('./evidence');
const skillLibrary = require('./skill-library');

const SKILLS_MAX = 5;
const DEFAULT_BYTE_BUDGET = 16384;
const LIFT_MIN_RUNS = 5;
const LIFT_WEIGHT = 10;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'you', 'your', 'that', 'this', 'from', 'into', 'are', 'was', 'were',
  'not', 'but', 'all', 'any', 'can', 'use', 'using', 'read', 'run', 'write', 'add', 'make', 'its',
  'has', 'have', 'will', 'when', 'then', 'than', 'over', 'under', 'also', 'one', 'two', 'per',
  'task', 'tasks', 'work', 'worktree', 'repo', 'report', 'brief', 'path', 'paths', 'file', 'files',
]);
const BYTE_LIMIT = 8 * 1024;
const USAGE = 'usage: roostr skills recommend --task "<text>" --kind <kind> [--json]';

function tokens(value) {
  const out = new Set();
  for (const m of String(value || '').toLowerCase().matchAll(/[a-z0-9][a-z0-9+#.-]{1,}/g)) {
    const word = m[0].replace(/[.]+$/, '');
    if (word.length < 3 || STOPWORDS.has(word)) continue;
    out.add(word);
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
    const hasSkill = rowSkills.includes(skillName);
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
    const { score: baseScore, reasons } = scoreSkill(skill, taskTokens, kindToken, owns);
    if (baseScore <= 0) continue;
    let score = baseScore;
    const liftInfo = computeSkillLift(skill.name, kind, evidenceRows, runSkillMap);
    if (liftInfo) {
      score += LIFT_WEIGHT * liftInfo.lift;
      const pct = Math.round(liftInfo.lift * 100);
      reasons.push(`lift:${pct >= 0 ? '+' : ''}${pct}%(n=${liftInfo.n})`);
    }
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
  if (!task) {
    stderr.write(`roostr skills recommend: --task is required\n${USAGE}\n`);
    return 2;
  }
  if (!kind) {
    stderr.write(`roostr skills recommend: --kind is required\n${USAGE}\n`);
    return 2;
  }
  const picks = recommend(task, kind);
  if (argv.includes('--json')) {
    stdout.write(JSON.stringify({ task, kind, skills: picks }, null, 2) + '\n');
  } else if (!picks.length) {
    stdout.write('no matching skills\n');
  } else {
    for (const p of picks) stdout.write(`${p.name} (${p.bytes} bytes): ${p.reason}\n`);
  }
  return 0;
}

module.exports = { STOPWORDS, BYTE_LIMIT, SKILLS_MAX, DEFAULT_BYTE_BUDGET, USAGE, tokens, recommend, main };

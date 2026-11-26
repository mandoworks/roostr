'use strict';
// Deterministic skill recommendation. Tag hits outrank description hits, a
// matching task kind counts like a tag, and a skill over its allowed byte
// budget is penalised by 1 point per extra 2 KB. The budget defaults to 8 KB
// and can be raised at import time with --max-bytes. No model call, so the
// same input always ranks the same way.

const skillsIndex = require('./skills-index');
const config = require('./config');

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

function scoreSkill(skill, taskTokens, kindToken) {
  const tags = tagTerms(skill);
  const desc = tokens(skill.description);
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
  const budget = Number.isInteger(skill.maxBytes) && skill.maxBytes > 0 ? skill.maxBytes : BYTE_LIMIT;
  if (skill.bytes > budget) score -= Math.ceil((skill.bytes - budget) / 2048);
  return { score, reasons };
}

function recommend(task, kind, options = {}) {
  const index = options.index === undefined ? skillsIndex.loadIndex() : options.index;
  if (!index || !Array.isArray(index.skills) || !index.skills.length) return [];
  const cfg = options.config || config.loadConfig().config;
  const limit = Number.isInteger(options.maxPerTask)
    ? options.maxPerTask
    : (cfg && cfg.skills && Number.isInteger(cfg.skills.maxPerTask) ? cfg.skills.maxPerTask : 3);
  const kindToken = tokens(kind).values().next().value || '';
  const taskTokens = tokens(task);
  const scored = [];
  for (const skill of index.skills) {
    const { score, reasons } = scoreSkill(skill, taskTokens, kindToken);
    if (score <= 0) continue;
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
  return scored.slice(0, Math.max(1, Math.min(3, limit)));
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

module.exports = { STOPWORDS, BYTE_LIMIT, USAGE, tokens, recommend, main };

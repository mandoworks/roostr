#!/usr/bin/env node
'use strict';
// Skill & workflow checker, overlap evaluator, and context indexer.
//
// Usage:
//   node scripts/skill-checker.js [--evaluate <dir>] [--sync-index] [--json] [--strict]
//
// Builds ~/.roostr/skills-context.json (mode 0600) from verified skills and
// workflows so agents and dispatchers can look up triggers, tags, paths, and
// tool pointers in one read. `--evaluate` also checks the always-loaded
// budgets: description length per item, SKILL.md size, and the root total.

const fs = require('node:fs');
const path = require('node:path');
const state = require('../src/state');
const stateDir = require('../src/state-dir');
const skillLibrary = require('../src/skill-library');
const workflowLibrary = require('../src/workflow-library');
const skillsIndex = require('../src/skills-index');

// A description is paid for on every session, so it gets a pointer budget.
// Depth belongs in the body or references/, not in the trigger line.
const DESCRIPTION_MAX_CHARS = 300;
const SKILL_SIZE_WARN_BYTES = 10 * 1024;
const CHARS_PER_TOKEN = 4;

function descriptionChars(description) {
  return String(description || '').length;
}

function stripQuotes(value) {
  const text = String(value || '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

// skills-index keeps descriptions to one line for routing, but real skill files
// use folded YAML (`description: >-`) with the trigger wrapped over 3-5 lines.
// The budget has to measure that whole value, not the indicator, so read it
// here before falling back to the shared parser.
function parseDescription(source) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(source));
  if (!block) return '';
  const lines = block[1].split(/\r?\n/);
  const header = /^description:\s*(.*)$/;
  const index = lines.findIndex((line) => header.test(line));
  if (index === -1) return '';
  const first = header.exec(lines[index])[1].trim();
  const isBlock = /^[>|][+-]?$/.test(first);
  if (!isBlock && first !== '') return stripQuotes(first);

  const body = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if (!/^\s/.test(line)) break;
    body.push(line);
  }
  while (body.length && body[body.length - 1].trim() === '') body.pop();
  if (!body.length) return '';
  const indents = body.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)[0].length);
  const indent = Math.min(...indents);
  const stripped = body.map((line) => (line.trim() === '' ? '' : line.slice(indent)));
  // A folded scalar joins wrapped lines with a space and keeps a blank line as
  // one line break, which is one character either way for the budget.
  const literal = first.startsWith('|');
  return (literal ? stripped.join('\n') : stripped.join(' ').replace(/ {2,}/g, ' ')).trim();
}

function budgetFor(description, bytes, options = {}) {
  const chars = descriptionChars(description);
  const size = Number(bytes) || 0;
  const fileName = options.fileName || 'SKILL.md';
  const checkSize = options.checkSize !== false;
  const descriptionOverBudget = chars > DESCRIPTION_MAX_CHARS;
  const sizeWarning = checkSize && size > SKILL_SIZE_WARN_BYTES;
  const warnings = [];
  if (descriptionOverBudget) {
    warnings.push(`description ${chars} chars > ${DESCRIPTION_MAX_CHARS}; it loads every session, trim it to a trigger`);
  }
  if (sizeWarning) {
    warnings.push(`${fileName} ${size} bytes > ${SKILL_SIZE_WARN_BYTES}; move depth into references/ and leave ${fileName} a pointer`);
  }
  return { descriptionChars: chars, descriptionOverBudget, sizeWarning, warnings };
}

function budgetSummary(items) {
  let chars = 0;
  let skills = 0;
  let overBudget = 0;
  let oversized = 0;
  for (const item of items) {
    const n = Number.isFinite(item.descriptionChars) ? item.descriptionChars : 0;
    if (n > 0) {
      chars += n;
      skills += 1;
    }
    if (item.descriptionOverBudget) overBudget += 1;
    if (item.sizeWarning) oversized += 1;
  }
  return {
    skills,
    descriptionChars: chars,
    estimatedTokens: Math.ceil(chars / CHARS_PER_TOKEN),
    descriptionLimit: DESCRIPTION_MAX_CHARS,
    sizeWarningLimit: SKILL_SIZE_WARN_BYTES,
    overBudget,
    oversized,
  };
}

function extractTools(text) {
  const found = new Set();
  const known = [
    'roostr', 't3', 'opencode', 'claude', 'agy', 'codex', 'kilo',
    'git', 'vercel', 'supabase', 'secra', 'tailscale', 'docker', 'caddy', 'octen',
  ];
  const lower = String(text || '').toLowerCase();
  for (const tool of known) {
    if (new RegExp(`\\b${tool}\\b`).test(lower)) found.add(tool);
  }
  return [...found];
}

function buildContextCatalog(opts = {}) {
  const sLib = skillLibrary.createLibrary({ dir: opts.dir });
  const wLib = workflowLibrary.createWorkflowLibrary({ dir: opts.dir });

  const skills = sLib.list().filter((s) => s.state === 'verified' && s.active);
  const workflows = wLib.list().filter((w) => w.state === 'verified' && w.active);

  const items = [];
  for (const s of skills) {
    let front = null;
    let body = '';
    try {
      body = fs.readFileSync(s.active.path, 'utf8');
      front = skillsIndex.parseFrontMatter(body);
    } catch {}
    items.push({
      name: s.name,
      type: 'skill',
      hash: s.active.hash,
      bytes: s.active.bytes,
      pointer: s.active.path,
      description: (front && front.description) || '',
      tags: (front && front.tags) || [],
      paths: (front && front.paths) || [],
      tools: extractTools(body),
    });
  }

  for (const w of workflows) {
    let front = null;
    let body = '';
    try {
      body = fs.readFileSync(w.active.path, 'utf8');
      if (w.kind === 'sop') front = skillsIndex.parseFrontMatter(body);
    } catch {}
    items.push({
      name: w.name,
      type: `workflow:${w.kind || 'sop'}`,
      hash: w.active.hash,
      bytes: w.active.bytes,
      pointer: w.active.path,
      description: (front && front.description) || `${w.kind} workflow`,
      tags: (front && front.tags) || [],
      paths: (front && front.paths) || [],
      tools: extractTools(body),
    });
  }

  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    counts: {
      total: items.length,
      skills: skills.length,
      workflows: workflows.length,
    },
    items,
  };
}

function evaluateCandidateDir(candidateRoot, opts = {}) {
  const catalog = buildContextCatalog(opts);
  const existingByName = new Map(catalog.items.map((i) => [i.name, i]));
  const existingTags = new Map();
  for (const item of catalog.items) {
    for (const tag of item.tags || []) {
      if (!existingTags.has(tag)) existingTags.set(tag, []);
      existingTags.get(tag).push(item.name);
    }
  }

  const root = path.resolve(candidateRoot);
  const candidates = [];

  function scanDir(dir, depth = 0) {
    if (depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasSkill = entries.some((e) => e.isFile() && e.name === 'SKILL.md');
    const hasWorkflow = entries.some((e) => e.isFile() && (e.name === 'WORKFLOW.md' || e.name === 'workflow.json'));
    if (hasSkill || hasWorkflow) {
      candidates.push({ dir, kind: hasWorkflow ? 'workflow' : 'skill' });
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      scanDir(path.join(dir, entry.name), depth + 1);
    }
  }

  scanDir(root);

  const report = [];
  for (const c of candidates) {
    const file = fs.existsSync(path.join(c.dir, 'SKILL.md'))
      ? path.join(c.dir, 'SKILL.md')
      : fs.existsSync(path.join(c.dir, 'WORKFLOW.md'))
        ? path.join(c.dir, 'WORKFLOW.md')
        : path.join(c.dir, 'workflow.json');
    const raw = fs.readFileSync(file, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');

    let name = path.basename(c.dir);
    let description = '';
    let tags = [];
    let valid = true;
    let reason = '';

    if (file.endsWith('.json')) {
      try {
        workflowLibrary.validateDag(raw);
        const parsed = JSON.parse(raw);
        name = parsed.name || parsed.id || name;
        description = parsed.description || `${(parsed.tasks || []).length}-task DAG`;
      } catch (e) {
        valid = false;
        reason = e.message;
      }
    } else {
      const front = skillsIndex.parseFrontMatter(raw);
      if (!front || !front.name || !front.description) {
        valid = false;
        reason = 'missing or incomplete front matter';
      } else {
        name = front.name;
        description = parseDescription(raw) || front.description;
        tags = front.tags || [];
      }
    }

    const sameName = existingByName.get(name);
    const overlappingTags = [];
    for (const t of tags) {
      for (const hit of existingTags.get(t) || []) {
        if (hit !== name && !overlappingTags.includes(hit)) overlappingTags.push(hit);
      }
    }

    let verdict = 'keep';
    if (!valid) {
      verdict = 'skip';
    } else if (sameName) {
      verdict = 'overlap';
      reason = `same name already verified (${sameName.type})`;
    } else if (bytes > skillLibrary.HARD_MAX_BYTES) {
      verdict = 'skip';
      reason = `oversized (${bytes} bytes > ${skillLibrary.HARD_MAX_BYTES})`;
    } else if (overlappingTags.length >= 2) {
      verdict = 'overlap';
      reason = `overlaps tags with: ${overlappingTags.slice(0, 3).join(', ')}`;
    } else {
      reason = bytes > skillLibrary.MAX_BYTES
        ? `worthwhile (${bytes}B - needs --max-bytes)`
        : 'passes checks, no overlap';
    }

    report.push({
      name,
      kind: c.kind,
      path: c.dir,
      bytes,
      valid,
      verdict,
      reason,
      tags,
      tools: extractTools(raw),
      description: description.slice(0, 200),
      ...budgetFor(description, bytes, {
        fileName: path.basename(file),
        checkSize: file.endsWith('SKILL.md'),
      }),
    });
  }

  return {
    root,
    evaluatedAt: new Date().toISOString(),
    summary: {
      total: report.length,
      keep: report.filter((r) => r.verdict === 'keep').length,
      overlap: report.filter((r) => r.verdict === 'overlap').length,
      skip: report.filter((r) => r.verdict === 'skip').length,
    },
    budget: budgetSummary(report),
    items: report,
  };
}

function syncContextIndex(opts = {}) {
  const catalog = buildContextCatalog(opts);
  const outFile = opts.dir
    ? path.join(opts.dir, 'skills-context.json')
    : stateDir.resolvePath('skills-context.json', ['ROOSTR_SKILLS_CONTEXT']);
  fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
  state.writeJson(outFile, catalog);
  try { fs.chmodSync(outFile, 0o600); } catch {}
  if (!opts.dir) {
    try {
      skillsIndex.writeIndex(skillsIndex.buildIndex());
    } catch {}
  }
  return { file: outFile, catalog };
}

function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  let evalDir = null;
  let sync = false;
  let json = false;
  let strict = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--evaluate') evalDir = argv[++i];
    else if (argv[i] === '--sync-index') sync = true;
    else if (argv[i] === '--json') json = true;
    else if (argv[i] === '--strict') strict = true;
  }

  const out = {};
  if (sync || !evalDir) {
    const synced = syncContextIndex();
    out.contextFile = synced.file;
    out.counts = synced.catalog.counts;
  }
  if (evalDir) {
    out.evaluation = evaluateCandidateDir(evalDir, deps.evaluateOptions || {});
  }
  const budget = out.evaluation ? out.evaluation.budget : null;
  const strictFailed = Boolean(strict && budget && budget.overBudget > 0);
  out.strict = strict;
  out.strictFailed = strictFailed;
  if (json) {
    stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    if (out.counts) {
      stdout.write(`indexed ${out.counts.skills} skills, ${out.counts.workflows} workflows -> ${out.contextFile}\n`);
    }
    if (out.evaluation) {
      const s = out.evaluation.summary;
      stdout.write(`evaluated ${s.total} item(s): ${s.keep} keep, ${s.overlap} overlap, ${s.skip} skip\n`);
      for (const item of out.evaluation.items) {
        stdout.write(`  [${item.verdict}] ${item.name} (${item.kind}, ${item.bytes}B) - ${item.reason}\n`);
        for (const warning of item.warnings || []) stdout.write(`    warning: ${warning}\n`);
      }
      stdout.write(`descriptions: ${budget.descriptionChars} chars total, ~${budget.estimatedTokens} tokens always loaded (${budget.skills} item(s); ${budget.overBudget} over ${budget.descriptionLimit} chars, ${budget.oversized} over ${budget.sizeWarningLimit} bytes)\n`);
      if (strictFailed) {
        stdout.write(`strict: ${budget.overBudget} description(s) over ${budget.descriptionLimit} chars\n`);
      }
    }
  }
  return strictFailed ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  DESCRIPTION_MAX_CHARS,
  SKILL_SIZE_WARN_BYTES,
  descriptionChars,
  parseDescription,
  budgetFor,
  budgetSummary,
  extractTools,
  buildContextCatalog,
  evaluateCandidateDir,
  syncContextIndex,
  main,
};

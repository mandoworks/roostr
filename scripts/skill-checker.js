#!/usr/bin/env node
'use strict';
// Skill & workflow checker, overlap evaluator, and context indexer.
//
// Usage:
//   node scripts/skill-checker.js [--evaluate <dir>] [--sync-index] [--json]
//
// Builds ~/.roostr/skills-context.json (mode 0600) from verified skills and
// workflows so agents and dispatchers can look up triggers, tags, paths, and
// tool pointers in one read.

const fs = require('node:fs');
const path = require('node:path');
const state = require('../src/state');
const stateDir = require('../src/state-dir');
const skillLibrary = require('../src/skill-library');
const workflowLibrary = require('../src/workflow-library');
const skillsIndex = require('../src/skills-index');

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
        description = front.description;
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

function main(argv = process.argv.slice(2)) {
  let evalDir = null;
  let sync = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--evaluate') evalDir = argv[++i];
    else if (argv[i] === '--sync-index') sync = true;
    else if (argv[i] === '--json') json = true;
  }

  const out = {};
  if (sync || !evalDir) {
    const synced = syncContextIndex();
    out.contextFile = synced.file;
    out.counts = synced.catalog.counts;
  }
  if (evalDir) {
    out.evaluation = evaluateCandidateDir(evalDir);
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    if (out.counts) {
      process.stdout.write(`indexed ${out.counts.skills} skills, ${out.counts.workflows} workflows -> ${out.contextFile}\n`);
    }
    if (out.evaluation) {
      const s = out.evaluation.summary;
      process.stdout.write(`evaluated ${s.total} item(s): ${s.keep} keep, ${s.overlap} overlap, ${s.skip} skip\n`);
      for (const item of out.evaluation.items) {
        process.stdout.write(`  [${item.verdict}] ${item.name} (${item.kind}, ${item.bytes}B) - ${item.reason}\n`);
      }
    }
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  extractTools,
  buildContextCatalog,
  evaluateCandidateDir,
  syncContextIndex,
  main,
};

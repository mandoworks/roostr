'use strict';
// The local skill index: every `<root>/*/SKILL.md` with front matter becomes a
// routing candidate. No package manager, no network, no skill bodies in the
// index: only the name, description, tags, byte size and where it lives.
//
// The index is regenerated on demand (`roostr skills index`) and read by the
// recommender, task validation and dispatch. A missing or corrupt index always
// degrades to "no skills"; it never blocks a dispatch.

const fs = require('fs');
const path = require('path');
const config = require('./config');
const state = require('./state');
const stateDir = require('./state-dir');
const log = require('./log');
const skillLibrary = require('./skill-library');

const REPO_ROOT = path.join(__dirname, '..');
const INDEX_ENV = ['ROOSTR_SKILLS_INDEX'];
const ROOTS_ENV = 'ROOSTR_SKILLS_ROOTS';
const USAGE = [
  'usage: roostr skills index [--json]',
  '       roostr skills list [--json]',
  '       roostr skills lint [--json]',
  '       roostr skills recommend --task "<text>" --kind <kind> [--project <name>] [--owns <p1,p2>] [--json]',
  '       roostr skills import|queue|verify|disable|enable|diff|trust|untrust|dry-run ...',
].join('\n');

// The library is the only production root. The repo skills/ dir is a seed: it
// is imported once, then read through the library like any other revision.
function libraryDir() {
  return stateDir.resolvePath('skills', ['ROOSTR_SKILLS_DIR']);
}

function text(v, max = 400) {
  return typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : '';
}

function indexPath() {
  return stateDir.resolvePath('skills-index.json', INDEX_ENV);
}

// ROOSTR_SKILLS_ROOTS is a colon list and wins over config. Relative roots are
// resolved from the repo root so a checked-in `./skills` stays portable. With
// no override the library comes first, then the configured extra roots.
function roots(cfg = null) {
  const env = text(process.env[ROOTS_ENV], 4000);
  if (env) {
    return env.split(':').map((r) => text(r, 400)).filter(Boolean).map((r) => (path.isAbsolute(r) ? r : path.resolve(REPO_ROOT, r)));
  }
  const source = cfg && cfg.skills ? cfg : config.loadConfig().config;
  const list = source && source.skills && Array.isArray(source.skills.roots) ? source.skills.roots.slice() : [];
  return [libraryDir(), ...list.map((r) => (path.isAbsolute(r) ? r : path.resolve(REPO_ROOT, r)))];
}

function unquote(v) {
  const s = text(v, 1000);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

function parseYamlList(block, key, { lowercase = false, max = 12 } = {}) {
  const lines = String(block || '').split(/\r?\n/);
  const re = new RegExp(`^${key}:\\s*(.*)$`);
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const rest = m[1].trim();
    if (rest) {
      const inner = rest.startsWith('[') && rest.endsWith(']') ? rest.slice(1, -1) : rest;
      for (const part of inner.split(',')) {
        const val = unquote(part);
        if (val) items.push(lowercase ? val.toLowerCase() : val);
      }
    } else {
      for (let j = i + 1; j < lines.length; j += 1) {
        const line = lines[j];
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const itemMatch = /^\s*-\s+(.+)$/.exec(line);
        if (!itemMatch) break;
        const val = unquote(itemMatch[1]);
        if (val) items.push(lowercase ? val.toLowerCase() : val);
      }
    }
    break;
  }
  return items.slice(0, max);
}

// One scalar value from a front matter block. A block scalar (`key: >-` or
// `key: |` followed by indented lines) is joined into a single line. Before this,
// 30 of the skills repo's 68 descriptions read as ">-" and could never match a task.
function frontMatterText(block, key) {
  const lines = String(block).split(/\r?\n/);
  const head = new RegExp(`^${key}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i += 1) {
    const m = head.exec(lines[i]);
    if (!m) continue;
    const rest = m[1].trim();
    if (!/^[>|][+-]?\d*$/.test(rest)) return unquote(rest);
    const parts = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === '') continue;
      if (!/^[ \t]/.test(lines[j])) break;
      parts.push(lines[j].trim());
    }
    return parts.join(' ');
  }
  return '';
}

// Front matter only counts when the file opens with a `---` fence and closes it.
// Returns null for a file without one, which the index then ignores.
function parseFrontMatter(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(source));
  if (!match) return null;
  const block = match[1];
  const name = /^name:\s*(.+)$/m.exec(block);
  const cleanName = unquote(name ? name[1] : '');
  const cleanDescription = frontMatterText(block, 'description');
  if (!cleanName || !cleanDescription) return null;
  const tagList = parseYamlList(block, 'tags', { lowercase: true, max: 12 });
  const projectList = parseYamlList(block, 'projects', { lowercase: false, max: 24 });
  const pathList = parseYamlList(block, 'paths', { lowercase: false, max: 24 });
  return { name: cleanName, description: cleanDescription, tags: tagList, projects: projectList, paths: pathList };
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function put(byName, entry) {
  if (byName.has(entry.name)) {
    const prev = byName.get(entry.name);
    if (path.basename(prev.dir) === entry.name) return;
    if (path.basename(entry.dir) !== entry.name) return;
    byName.delete(entry.name);
  }
  byName.set(entry.name, entry);
}

// Read only the active verified revision of each enabled skill. A new
// unverified revision therefore never reaches a spawn until a human verifies.
function addFromLibrary(byName, warn) {
  const lib = skillLibrary.defaultLibrary;
  let doc;
  try {
    lib.ensureSeeded();
    doc = lib.load();
  } catch (e) {
    warn(`skills library skipped: ${e.message}`);
    return 0;
  }
  for (const skill of doc.skills) {
    if (skill.state === 'disabled') continue;
    const rev = lib.activeRevision(skill);
    if (!rev) continue;
    let source;
    let bytes;
    try {
      bytes = fs.statSync(path.join(rev.path, 'SKILL.md')).size;
      source = fs.readFileSync(path.join(rev.path, 'SKILL.md'), 'utf8');
    } catch {
      continue;
    }
    const front = parseFrontMatter(source);
    if (!front) continue;
    put(byName, {
      name: front.name,
      description: front.description,
      tags: front.tags,
      projects: front.projects || [],
      paths: front.paths || [],
      bytes,
      maxBytes: Number.isInteger(rev.maxBytes) && rev.maxBytes > 0 ? rev.maxBytes : skillLibrary.HARD_MAX_BYTES,
      root: path.dirname(rev.path),
      dir: rev.path,
      hash: rev.hash,
    });
  }
  return doc.skills.length ? 1 : 0;
}

// Build the index from the library, then from any explicit or configured live
// roots. A root that cannot be listed is a warning; a single bad skill file is
// simply not indexed.
function buildIndex(options = {}) {
  const warn = options.warn || log.warn;
  const liveOnly = Boolean(options.roots || text(process.env[ROOTS_ENV], 4000));
  const list = options.roots || roots(options.config);
  const byName = new Map();
  const libraryNames = new Set();
  let scannedRoots = 0;
  if (!liveOnly) {
    scannedRoots += addFromLibrary(byName, warn);
    // The library is the reviewed copy. A live root with the same name is a
    // seed or a dev checkout, not an override: letting it win would silently
    // undo a verified revision.
    for (const name of byName.keys()) libraryNames.add(name);
  }
  const skip = liveOnly ? null : libraryDir();
  for (const root of list) {
    if (skip && path.resolve(root) === path.resolve(skip)) continue;
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
      scannedRoots += 1;
    } catch (e) {
      warn(`skills root skipped: ${root} (${e.message})`);
      continue;
    }
    for (const entry of entries) {
      const dir = path.join(root, entry.name);
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!isDirectory(dir)) continue;
      const file = path.join(dir, 'SKILL.md');
      let source;
      let bytes;
      try {
        const stat = fs.statSync(file);
        bytes = stat.size;
        source = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const front = parseFrontMatter(source);
      if (!front) continue;
      if (libraryNames.has(front.name)) continue;
      put(byName, {
        name: front.name,
        description: front.description,
        tags: front.tags,
        projects: front.projects || [],
        paths: front.paths || [],
        bytes,
        root,
        dir,
      });
    }
  }
  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { generatedAt: new Date().toISOString(), skills, roots: scannedRoots };
}

function writeIndex(index, file = indexPath()) {
  const doc = {
    generatedAt: index.generatedAt,
    skills: index.skills.map((s) => ({
      name: s.name,
      description: s.description,
      tags: s.tags,
      projects: Array.isArray(s.projects) ? s.projects : [],
      paths: Array.isArray(s.paths) ? s.paths : [],
      bytes: s.bytes,
      maxBytes: s.maxBytes,
      root: s.root,
      dir: s.dir,
      hash: s.hash || null,
    })),
  };
  state.writeJson(file, doc);
  return doc;
}

function loadIndex(file = indexPath()) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.skills)) return null;
  const skills = [];
  for (const s of doc.skills) {
    if (!s || typeof s !== 'object') continue;
    const name = text(s.name, 120);
    if (!name || skills.some((x) => x.name === name)) continue;
    skills.push({
      name,
      description: text(s.description, 2000),
      tags: Array.isArray(s.tags) ? s.tags.map((t) => text(t, 80).toLowerCase()).filter(Boolean) : [],
      projects: Array.isArray(s.projects) ? s.projects.map((p) => text(p, 120)).filter(Boolean) : [],
      paths: Array.isArray(s.paths) ? s.paths.map((p) => text(p, 200)).filter(Boolean) : [],
      bytes: Number.isFinite(Number(s.bytes)) ? Number(s.bytes) : 0,
      maxBytes: Number.isInteger(Number(s.maxBytes)) && Number(s.maxBytes) > 0
        ? Number(s.maxBytes)
        : skillLibrary.HARD_MAX_BYTES,
      root: text(s.root, 400),
      dir: text(s.dir, 400),
      hash: /^[0-9a-f]{64}$/.test(String(s.hash || '')) ? String(s.hash) : null,
    });
  }
  return { generatedAt: text(doc.generatedAt, 60), skills };
}

function skillFile(skill) {
  if (skill && skill.dir) return path.join(skill.dir, 'SKILL.md');
  if (skill && skill.root) return path.join(skill.root, skill.name, 'SKILL.md');
  return '';
}

function lintSkills(options = {}) {
  const warnings = [];
  const errors = [];
  const index = options.index || buildIndex(options);
  const rootList = options.roots || (options.index ? [] : roots(options.config));

  for (const s of index.skills) {
    if (!Array.isArray(s.tags) || s.tags.length === 0) {
      warnings.push({ level: 'warning', skill: s.name, code: 'missing_tags', message: 'missing tags' });
    }
    const limit = Number.isInteger(s.maxBytes) && s.maxBytes > 0 ? s.maxBytes : skillLibrary.HARD_MAX_BYTES;
    if (s.bytes > limit) {
      warnings.push({
        level: 'warning',
        skill: s.name,
        code: 'oversized',
        bytes: s.bytes,
        limit,
        message: `oversized (${s.bytes} > ${limit} bytes)`,
      });
    }
  }

  for (const root of rootList) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = path.join(root, entry.name);
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!isDirectory(dir)) continue;
      const file = path.join(dir, 'SKILL.md');
      let source;
      try {
        source = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      if (!parseFrontMatter(source)) {
        errors.push({
          level: 'error',
          skill: entry.name,
          path: file,
          code: 'invalid_front_matter',
          message: 'invalid or missing front matter',
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    skills: index.skills.length,
    warnings,
    errors,
    issues: [...errors, ...warnings],
  };
}

function formatList(index) {
  if (!index || !index.skills.length) return 'no skills indexed';
  const lines = ['name                      bytes  tags'];
  for (const s of index.skills) {
    lines.push(`${s.name.padEnd(25)} ${String(s.bytes).padStart(6)}  ${(s.tags || []).join(', ')}`);
  }
  return lines.join('\n');
}

function main(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const sub = argv[0] || 'list';
  if (argv.includes('-h') || argv.includes('--help')) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (sub === 'recommend') {
    return require('./skills-recommend').main(argv.slice(1), deps);
  }
  if (sub === 'index') {
    const built = buildIndex();
    let doc;
    try {
      doc = writeIndex(built);
    } catch (e) {
      stderr.write(`roostr skills: could not write index: ${e.message}\n`);
      return 1;
    }
    if (json) {
      stdout.write(JSON.stringify({ generatedAt: doc.generatedAt, skills: doc.skills.length, roots: built.roots }, null, 2) + '\n');
    } else {
      stdout.write(`indexed ${doc.skills.length} skill(s) from ${built.roots} root(s)\n`);
    }
    return 0;
  }
  if (sub === 'lint') {
    const result = lintSkills();
    if (json) {
      stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else if (!result.issues.length) {
      stdout.write(`lint ok: ${result.skills} skill(s)\n`);
    } else {
      for (const issue of result.issues) {
        stdout.write(`${issue.level}: ${issue.skill}: ${issue.message}\n`);
      }
    }
    return result.errors.length ? 1 : 0;
  }
  if (sub === 'list') {
    const index = loadIndex();
    if (!index) {
      if (json) stdout.write(JSON.stringify({ generatedAt: null, skills: [] }, null, 2) + '\n');
      else stdout.write('no skills indexed (run roostr skills index)\n');
      return 0;
    }
    if (json) stdout.write(JSON.stringify(index, null, 2) + '\n');
    else stdout.write(`${formatList(index)}\n`);
    return 0;
  }
  stderr.write(`roostr skills: unknown subcommand ${sub}\n${USAGE}\n`);
  return 2;
}

module.exports = {
  USAGE,
  REPO_ROOT,
  indexPath,
  roots,
  parseFrontMatter,
  buildIndex,
  writeIndex,
  loadIndex,
  skillFile,
  lintSkills,
  formatList,
  main,
};

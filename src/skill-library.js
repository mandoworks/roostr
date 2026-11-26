'use strict';
// The managed skill library and its review queue.
//
// An import copies a skill into ~/.roostr/skills/<name>/<hash>/ and records the
// source, the bytes and the mechanical checks in ~/.roostr/skills-library.json
// (schema 1, mode 0600). Each revision starts unverified. A human verify records
// the actor and note; a trusted source starts revisions verified instead. The
// index only ever reads the active verified revision and skips disabled skills,
// so a spawn never sees an arbitrary live path.
//
// Zero dependencies: git runs through execFile with an argv array.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const stateDirHelper = require('./state-dir');
const state = require('./state');
const log = require('./log');

const REPO_ROOT = path.join(__dirname, '..');
const REPO_SKILLS = path.join(REPO_ROOT, 'skills');
const MAX_BYTES = 8192;
const HARD_MAX_BYTES = 65536;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const LIBRARY_FILE = 'skills-library.json';
const COMPLIANCE_FILE = 'skills-compliance.jsonl';
const MAX_COMPLIANCE = 2000;
const SKILLS_DIR = 'skills';
const TASK_FILE = path.join('docs', 'orchestration', 'tasks.json');
const GIT_TIMEOUT_MS = 60000;

const USAGE = [
  'usage: roostr skills import <path|https-url> [subdir] [--actor <name>] [--max-bytes <n>] [--replace] [--json]',
  '       roostr skills queue [--json]',
  '       roostr skills verify <name> <hash> [--note <text>] [--actor <name>] [--json]',
  '       roostr skills verify --all <name...> [--note <text>] [--actor <name>] [--json]',
  '       roostr skills disable <name>',
  '       roostr skills enable <name>',
  '       roostr skills diff <name> <hash>',
  '       roostr skills trust <source>',
  '       roostr skills untrust <source>',
  '       roostr skills dry-run <task-id>',
  '       roostr skills list [--json]',
  '       roostr skills index [--json]',
  '       roostr skills recommend --task "<text>" --kind <kind> [--json]',
].join('\n');

function text(v, max = 400) {
  return typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : '';
}

function fail(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

// The default gate keeps a skill cheap to attach. An explicit --max-bytes
// raises it for a known large skill (design, review runbooks) without
// loosening every import. The hard cap stops a runaway file.
function resolveMaxBytes(value) {
  if (value === undefined || value === null || value === '') return MAX_BYTES;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw fail(`invalid max bytes: ${value}`);
  if (n > HARD_MAX_BYTES) throw fail(`max bytes ${n} exceeds the hard limit ${HARD_MAX_BYTES}`);
  return n;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hashBytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function emptyDoc() {
  return { schema: 1, trustedSources: [], skills: [] };
}

function normalizeDoc(raw) {
  const doc = emptyDoc();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return doc;
  if (Array.isArray(raw.trustedSources)) {
    doc.trustedSources = [...new Set(raw.trustedSources.map((s) => text(s, 2000)).filter(Boolean))];
  }
  for (const s of Array.isArray(raw.skills) ? raw.skills : []) {
    if (!s || typeof s !== 'object') continue;
    const name = text(s.name, 80);
    if (!name) continue;
    const revisions = [];
    for (const r of Array.isArray(s.revisions) ? s.revisions : []) {
      if (!r || typeof r !== 'object') continue;
      const hash = text(r.hash, 64).toLowerCase();
      if (!HASH_RE.test(hash)) continue;
      revisions.push({
        hash,
        path: text(r.path, 2000),
        bytes: Number.isFinite(Number(r.bytes)) ? Number(r.bytes) : 0,
        maxBytes: Number.isInteger(Number(r.maxBytes)) && Number(r.maxBytes) > 0
          ? Math.min(Number(r.maxBytes), HARD_MAX_BYTES)
          : MAX_BYTES,
        createdAt: text(r.createdAt, 40),
        checks: Array.isArray(r.checks)
          ? r.checks.map((c) => ({ id: text(c && c.id, 40), ok: Boolean(c && c.ok), detail: text(c && c.detail, 400) }))
          : [],
        state: ['unverified', 'verified', 'disabled'].includes(r.state) ? r.state : 'unverified',
        reviewNote: text(r.reviewNote, 1000),
        reviewedBy: text(r.reviewedBy, 120),
        reviewedAt: text(r.reviewedAt, 40),
      });
    }
    if (!revisions.length) continue;
    doc.skills.push({
      name,
      source: text(s.source, 2000),
      trustedSource: Boolean(s.trustedSource),
      state: ['unverified', 'verified', 'disabled'].includes(s.state) ? s.state : 'unverified',
      revisions,
    });
  }
  return doc;
}

// createLibrary scopes every path under one state dir. The CLI uses the default
// library from ~/.roostr; the Web bridge passes the dashboard's state dir.
function createLibrary(options = {}) {
  const optDir = typeof options.dir === 'string' && options.dir ? options.dir : '';
  const libraryFile = options.libraryFile
    || (optDir ? path.join(optDir, LIBRARY_FILE) : '');
  const skillsRoot = options.skillsDir
    || (optDir ? path.join(optDir, SKILLS_DIR) : '');
  const execFn = options.execFile || execFile;

  function resolvedLibraryFile() {
    return libraryFile || stateDirHelper.resolvePath(LIBRARY_FILE, ['ROOSTR_SKILLS_LIBRARY']);
  }

  function resolvedSkillsRoot() {
    return skillsRoot || stateDirHelper.resolvePath(SKILLS_DIR, ['ROOSTR_SKILLS_DIR']);
  }

  function resolvedComplianceFile() {
    return optDir
      ? path.join(optDir, COMPLIANCE_FILE)
      : stateDirHelper.resolvePath(COMPLIANCE_FILE, ['ROOSTR_SKILLS_COMPLIANCE']);
  }

  function revisionDir(name, hash) {
    return path.join(resolvedSkillsRoot(), name, hash);
  }

  function skillDir(name) {
    return path.join(resolvedSkillsRoot(), name);
  }

  function readDoc() {
    const file = resolvedLibraryFile();
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      raw = null;
    }
    return raw ? normalizeDoc(raw) : null;
  }

  function writeDoc(doc) {
    const file = resolvedLibraryFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.mkdirSync(resolvedSkillsRoot(), { recursive: true, mode: 0o700 });
    state.writeJson(file, doc);
    try { fs.chmodSync(file, 0o600); } catch {}
  }

  function mutate(fn) {
    const file = resolvedLibraryFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    return state.withFileLock(file, () => {
      const current = readDoc() || emptyDoc();
      const { doc, value } = fn(current);
      writeDoc(doc);
      return value;
    });
  }

  // Seed once from the repo skills. A symlinked duplicate is skipped and the
  // canonical name directory wins, matching the old index behaviour.
  function ensureSeeded() {
    const file = resolvedLibraryFile();
    if (fs.existsSync(file)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    state.withFileLock(file, () => {
      if (fs.existsSync(file)) return;
      const doc = emptyDoc();
      let entries = [];
      try {
        entries = fs.readdirSync(REPO_SKILLS, { withFileTypes: true });
      } catch {
        entries = [];
      }
      const seen = new Set();
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(REPO_SKILLS, entry.name);
        let front = null;
        try {
          front = require('./skills-index').parseFrontMatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'));
        } catch {
          front = null;
        }
        if (!front || seen.has(front.name)) continue;
        seen.add(front.name);
        try {
          const imported = stageImport(dir, doc, { seed: true, source: dir, maxBytes: HARD_MAX_BYTES });
          if (imported) applyImport(doc, imported);
        } catch (e) {
          log.warn(`skills seed skipped ${dir}: ${e.message}`);
        }
      }
      writeDoc(doc);
    });
  }

  function load() {
    ensureSeeded();
    const raw = readDoc();
    return raw || emptyDoc();
  }

  function findSkill(doc, name) {
    return doc.skills.find((s) => s.name === name) || null;
  }

  function findRevision(skill, hashOrPrefix) {
    const wanted = text(hashOrPrefix, 64).toLowerCase();
    if (!wanted) throw fail('revision hash is required');
    const matches = skill.revisions.filter((r) => r.hash.startsWith(wanted));
    if (matches.length === 0) throw fail(`unknown revision ${wanted}`, 404);
    if (matches.length > 1) throw fail(`ambiguous revision ${wanted}`, 400);
    return matches[0];
  }

  function activeRevision(skill) {
    if (!skill) return null;
    for (let i = skill.revisions.length - 1; i >= 0; i -= 1) {
      if (skill.revisions[i].state === 'verified') return skill.revisions[i];
    }
    return null;
  }

  function latestRevision(skill) {
    return skill && skill.revisions.length ? skill.revisions[skill.revisions.length - 1] : null;
  }

  function pointer(rev) {
    return path.join(rev.path, 'SKILL.md');
  }

  function refreshChecks(name, bytes, front, source, maxBytes = MAX_BYTES) {
    return [
      { id: 'front-matter', ok: Boolean(front && front.name && front.description), detail: front ? 'name and description parsed' : 'missing or incomplete front matter' },
      { id: 'name', ok: Boolean(name && NAME_RE.test(name)), detail: name || 'name missing' },
      { id: 'size', ok: bytes <= maxBytes, detail: `${bytes}/${maxBytes} bytes` },
      { id: 'source', ok: Boolean(source), detail: source },
    ];
  }

  // Walk the source tree. Symlinks must resolve inside it and a nested .git is
  // a submodule. Returns { files: [{abs, rel}], root }.
  function collectTree(root) {
    const realRoot = fs.realpathSync(root);
    const files = [];
    function walk(dir, relBase, depth) {
      if (depth > 24) throw fail('skill directory is too deep');
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        throw fail(`cannot read ${dir}: ${e.message}`);
      }
      for (const entry of entries) {
        if (entry.name === '.git') continue;
        const abs = path.join(dir, entry.name);
        const rel = relBase ? path.join(relBase, entry.name) : entry.name;
        let st = entry;
        let target = abs;
        if (entry.isSymbolicLink()) {
          let real;
          try {
            real = fs.realpathSync(abs);
          } catch {
            throw fail(`broken symlink ${rel}`);
          }
          if (!isInside(realRoot, real)) throw fail(`symlink escapes the skill directory: ${rel}`);
          st = fs.statSync(real);
          target = real;
        }
        if (st.isDirectory()) {
          if (path.resolve(target) !== realRoot && fs.existsSync(path.join(target, '.git'))) {
            throw fail(`submodules are not supported: ${rel}`);
          }
          walk(target, rel, depth + 1);
        } else if (st.isFile()) {
          files.push({ abs: target, rel });
        }
      }
    }
    walk(realRoot, '', 0);
    return { files, root: realRoot };
  }

  function runGit(args) {
    return new Promise((resolve, reject) => {
      execFn('git', args, { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const detail = text(stderr || stdout || err.message, 600);
          return reject(fail(`git ${args[0]} failed: ${detail}`, 502));
        }
        resolve(String(stdout || ''));
      });
    });
  }

  function parseSubdir(raw) {
    const value = text(raw, 600);
    if (!value) return '';
    if (value.startsWith('/') || value.includes('\\')) throw fail('subdirectory must be a relative path');
    const parts = value.split('/').filter(Boolean);
    if (parts.includes('..')) throw fail('subdirectory must not contain ..');
    return parts.join('/');
  }

  // Parse an import argument: a local path or an https URL plus an optional
  // subdirectory (fragment or positional, the fragment wins).
  function parseImportSpec(input, explicitSubdir = '') {
    const raw = text(input, 4000);
    if (!raw) throw fail('import path or https URL is required');
    if (/^git@/i.test(raw) || /^ssh:\/\//i.test(raw)) throw fail('only https git URLs are supported');
    if (/^http:\/\//i.test(raw)) throw fail('only https URLs are supported');
    if (/^https:\/\//i.test(raw)) {
      let url;
      try {
        url = new URL(raw);
      } catch {
        throw fail('invalid URL');
      }
      if (!url.hostname) throw fail('URL has no host');
      let frag = '';
      try {
        frag = url.hash ? decodeURIComponent(url.hash.slice(1)) : '';
      } catch {
        throw fail('invalid URL fragment');
      }
      url.hash = '';
      const clean = url.toString().replace(/\/$/, '');
      const subdir = parseSubdir(frag || explicitSubdir);
      return { type: 'url', url: clean, source: clean, subdir };
    }
    let stat;
    try {
      stat = fs.statSync(raw);
    } catch {
      throw fail(`path does not exist: ${raw}`, 404);
    }
    let root;
    if (stat.isDirectory()) {
      root = path.resolve(raw);
    } else if (stat.isFile() && path.basename(raw) === 'SKILL.md') {
      root = path.dirname(path.resolve(raw));
    } else {
      throw fail('import path must be a directory or a SKILL.md file');
    }
    return { type: 'local', root, source: root, subdir: parseSubdir(explicitSubdir) };
  }

  function readFront(root) {
    const file = path.join(root, 'SKILL.md');
    let source;
    try {
      source = fs.readFileSync(file);
    } catch {
      throw fail('SKILL.md is missing');
    }
    const front = require('./skills-index').parseFrontMatter(source.toString('utf8'));
    return { bytes: source, front };
  }

  // Stage an import in memory without touching the document. Throws on every
  // mechanical failure so nothing enters the queue unless it is well formed.
  // The revision hash covers the whole tree, not just SKILL.md: a changed
  // helper script or reference file is a new revision and loses verification.
  function treeDigest(tree) {
    const h = crypto.createHash('sha256');
    const files = tree.files.slice().sort((a, b) => a.rel.localeCompare(b.rel));
    for (const file of files) {
      h.update(file.rel);
      h.update('\0');
      h.update(fs.readFileSync(file.abs));
      h.update('\0');
    }
    return h.digest('hex');
  }

  function stageImport(root, doc, meta = {}) {
    const tree = collectTree(root);
    const { bytes, front } = readFront(tree.root);
    if (!front) throw fail('SKILL.md must start with a --- front matter block with name and description');
    const name = text(front.name, 80);
    if (!NAME_RE.test(name)) throw fail(`invalid skill name: ${name || '(missing)'}`);
    const dir = revisionDir(name, '');
    if (!isInside(resolvedSkillsRoot(), dir)) throw fail('skill name escapes the library');
    const maxBytes = resolveMaxBytes(meta.maxBytes);
    if (bytes.length > maxBytes) throw fail(`SKILL.md is ${bytes.length} bytes, over the ${maxBytes} byte limit`);
    const treeHash = treeDigest(tree);
    const hash = hashBytes(Buffer.concat([bytes, Buffer.from(`\n${treeHash}`, 'utf8')]));
    const existing = findSkill(doc, name);
    const sameSource = existing && existing.source === meta.source;
    if (existing && !sameSource && !meta.seed && !meta.replace) throw fail(`skill already exists from another source: ${name}`, 409);
    if (existing && sameSource && existing.revisions.some((r) => r.hash === hash)) {
      return { existing: true, name, hash, revision: existing.revisions.find((r) => r.hash === hash) };
    }
    const checks = refreshChecks(name, bytes.length, front, meta.source, maxBytes);
    const failed = checks.filter((c) => !c.ok);
    if (failed.length) throw fail(`mechanical checks failed: ${failed.map((c) => c.id).join(', ')}`);
    return { existing: false, name, hash, treeHash, bytes, front, checks, tree, source: meta.source, seed: Boolean(meta.seed), maxBytes };
  }

  function applyImport(doc, staged) {
    if (staged.existing) return staged.revision;
    const dest = revisionDir(staged.name, staged.hash);
    fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const file of staged.tree.files) {
      const out = path.join(dest, file.rel);
      fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
      fs.copyFileSync(file.abs, out);
      try { fs.chmodSync(out, 0o600); } catch {}
    }
    const normalizedDest = fs.realpathSync(dest);
    if (!isInside(fs.realpathSync(resolvedSkillsRoot()), normalizedDest)) {
      throw fail('copied revision escaped the library');
    }
    const trusted = staged.seed || doc.trustedSources.includes(staged.source);
    const createdAt = new Date().toISOString();
    const revision = {
      hash: staged.hash,
      treeHash: staged.treeHash || null,
      path: normalizedDest,
      bytes: staged.bytes.length,
      maxBytes: staged.maxBytes || MAX_BYTES,
      createdAt,
      checks: staged.checks,
      state: trusted ? 'verified' : 'unverified',
      reviewNote: staged.seed ? 'seeded from repo' : '',
      reviewedBy: trusted ? 'seed' : '',
      reviewedAt: trusted ? createdAt : '',
    };
    let skill = findSkill(doc, staged.name);
    if (!skill) {
      skill = {
        name: staged.name,
        source: staged.source,
        trustedSource: trusted,
        state: trusted ? 'verified' : 'unverified',
        revisions: [],
      };
      doc.skills.push(skill);
    }
    skill.source = staged.source;
    skill.trustedSource = doc.trustedSources.includes(staged.source);
    if (skill.state !== 'disabled') skill.state = revision.state;
    skill.revisions.push(revision);
    doc.skills.sort((a, b) => a.name.localeCompare(b.name));
    return revision;
  }

  async function cloneUrl(spec) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-skill-'));
    try {
      await runGit(['clone', '--filter=blob:none', '--no-checkout', spec.url, tmp]);
      const sha = text(await runGit(['-C', tmp, 'rev-parse', 'HEAD']), 64);
      if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw fail('could not resolve the commit sha', 502);
      await runGit(['-C', tmp, 'checkout', '--detach', sha]);
      const treeRoot = spec.subdir ? path.join(tmp, spec.subdir) : tmp;
      if (!fs.existsSync(treeRoot) || !fs.statSync(treeRoot).isDirectory()) {
        throw fail(`subdirectory not found in the repository: ${spec.subdir}`, 404);
      }
      const listed = await runGit(['-C', tmp, 'ls-files', '-s', '--', spec.subdir || '.']);
      if (/^160000\s/m.test(listed)) throw fail('submodules are not supported');
      return { root: treeRoot, sha, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
    } catch (e) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      throw e;
    }
  }

  async function importSkill(input, opts = {}) {
    const spec = parseImportSpec(input, opts.subdir);
    let root = spec.root;
    const source = spec.source;
    let cleanup = null;
    if (spec.type === 'url') {
      const cloned = await cloneUrl(spec);
      root = cloned.root;
      cleanup = cloned.cleanup;
    }
    const actor = text(opts.actor, 120) || 'cli';
    try {
      const value = mutate((doc) => {
        const staged = stageImport(root, doc, { source, maxBytes: opts.maxBytes, replace: Boolean(opts.replace) });
        if (staged.existing) return { doc, value: { skill: findSkill(doc, staged.name), revision: staged.revision, existing: true } };
        const revision = applyImport(doc, staged);
        const skill = findSkill(doc, staged.name);
        return { doc, value: { skill, revision, existing: false } };
      });
      return { ...value, actor };
    } finally {
      if (cleanup) cleanup();
    }
  }

  // --- compliance -----------------------------------------------------------
  // Every check is appended to a small JSONL audit trail: the pointer path and
  // the revision hash are stored with the read flag, so a false stays as
  // provable as a true. Only the latest check per (run, skill) counts.
  function readCompliance() {
    let raw;
    try {
      raw = fs.readFileSync(resolvedComplianceFile(), 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const name = text(entry.name, 80);
      const hash = text(entry.hash, 64).toLowerCase();
      if (!name || !HASH_RE.test(hash)) continue;
      out.push({
        at: text(entry.at, 40),
        runId: text(entry.runId, 128),
        name,
        hash,
        path: text(entry.path, 2000),
        read: entry.read === true,
        final: entry.final === true,
      });
    }
    return out;
  }

  function recordCompliance(entry = {}) {
    const name = text(entry.name, 80);
    const hash = text(entry.hash, 64).toLowerCase();
    if (!name || !HASH_RE.test(hash)) return null;
    const row = {
      at: text(entry.at, 40) || new Date().toISOString(),
      runId: text(entry.runId, 128),
      name,
      hash,
      path: text(entry.path, 2000),
      read: entry.read === true,
      final: entry.final === true,
    };
    const file = resolvedComplianceFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    // Trim by whole rows; the file is small enough to read at this cap.
    const all = readCompliance();
    if (all.length > MAX_COMPLIANCE) {
      const kept = all.slice(-MAX_COMPLIANCE);
      fs.writeFileSync(file, kept.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    }
    return row;
  }

  function skillLiftStats(entries = readCompliance()) {
    const latest = new Map();
    for (const entry of entries || []) {
      if (!entry || !entry.name) continue;
      latest.set(`${entry.runId || ''}\u0000${entry.name}`, entry);
    }
    const stats = {};
    for (const entry of latest.values()) {
      const row = stats[entry.name] || { runs: 0, reads: 0, readRate: 0, runIds: [] };
      row.runs += 1;
      if (entry.read) row.reads += 1;
      if (entry.runId && !row.runIds.includes(entry.runId)) row.runIds.push(entry.runId);
      row.readRate = row.runs ? Math.round((row.reads / row.runs) * 1000) / 1000 : 0;
      stats[entry.name] = row;
    }
    return stats;
  }

  function complianceSummary() {
    const latest = new Map();
    for (const entry of readCompliance()) {
      latest.set(`${entry.runId}\u0000${entry.name}`, entry);
    }
    const summary = {};
    for (const entry of latest.values()) {
      const row = summary[entry.name] || {
        checks: 0,
        reads: 0,
        unread: 0,
        readRate: 0,
        lastUsedAt: '',
        lastReadAt: '',
      };
      row.checks += 1;
      if (entry.read) row.reads += 1;
      else row.unread += 1;
      if (entry.at && entry.at > row.lastUsedAt) row.lastUsedAt = entry.at;
      if (entry.read && entry.at > row.lastReadAt) row.lastReadAt = entry.at;
      summary[entry.name] = row;
    }
    for (const row of Object.values(summary)) {
      row.readRate = row.checks ? Math.round((row.reads / row.checks) * 10000) / 10000 : 0;
    }
    return summary;
  }

  function listSkills() {
    const doc = load();
    const compliance = complianceSummary();
    return doc.skills.map((s) => {
      const latest = latestRevision(s);
      const active = activeRevision(s);
      return {
        name: s.name,
        source: s.source,
        trustedSource: Boolean(s.trustedSource),
        state: s.state,
        compliance: compliance[s.name] || {
          checks: 0,
          reads: 0,
          unread: 0,
          readRate: 0,
          lastUsedAt: '',
          lastReadAt: '',
        },
        active: active ? { hash: active.hash, bytes: active.bytes, path: pointer(active) } : null,
        latest: latest ? {
          hash: latest.hash,
          bytes: latest.bytes,
          state: latest.state,
          createdAt: latest.createdAt,
          checks: latest.checks,
          reviewNote: latest.reviewNote,
          reviewedBy: latest.reviewedBy,
          path: pointer(latest),
        } : null,
        revisions: s.revisions.map((r) => ({
          hash: r.hash,
          bytes: r.bytes,
          state: r.state,
          createdAt: r.createdAt,
          reviewNote: r.reviewNote,
          reviewedBy: r.reviewedBy,
        })),
      };
    });
  }

  function queue() {
    const doc = load();
    const items = [];
    for (const skill of doc.skills) {
      if (skill.state === 'disabled') continue;
      for (const rev of skill.revisions) {
        if (rev.state !== 'unverified') continue;
        items.push({
          name: skill.name,
          source: skill.source,
          trustedSource: Boolean(skill.trustedSource),
          hash: rev.hash,
          bytes: rev.bytes,
          createdAt: rev.createdAt,
          checks: rev.checks,
          path: pointer(rev),
        });
      }
    }
    return items.sort((a, b) => a.name.localeCompare(b.name) || a.createdAt.localeCompare(b.createdAt));
  }

  function verify(name, hash, opts = {}) {
    const actor = text(opts.actor, 120);
    if (!actor) throw fail('an actor is required to verify');
    const note = text(opts.note, 1000);
    return mutate((doc) => {
      const skill = findSkill(doc, text(name, 80));
      if (!skill) throw fail(`unknown skill: ${name}`, 404);
      const revision = findRevision(skill, hash);
      const failed = (revision.checks || []).filter((c) => !c.ok);
      if (failed.length) throw fail(`mechanical checks failed: ${failed.map((c) => c.id).join(', ')}`);
      revision.state = 'verified';
      revision.reviewedBy = actor;
      revision.reviewNote = note;
      revision.reviewedAt = new Date().toISOString();
      if (latestRevision(skill) === revision && skill.state !== 'disabled') skill.state = 'verified';
      return { doc, value: { name: skill.name, revision } };
    });
  }

  function verifyBulk(names, opts = {}) {
    const actor = text(opts.actor, 120);
    if (!actor) throw fail('an actor is required to verify');
    const note = text(opts.note, 1000);
    const results = [];
    const errors = [];
    for (const name of names) {
      try {
        const doc = load();
        const skill = findSkill(doc, text(name, 80));
        if (!skill) throw fail(`unknown skill: ${name}`, 404);
        const pending = [...skill.revisions].reverse().find((r) => r.state === 'unverified');
        const latest = latestRevision(skill);
        if (!pending) {
          if (latest && latest.state === 'verified') {
            results.push({ name: skill.name, hash: latest.hash });
            continue;
          }
          throw fail(`no pending revision for ${name}`, 404);
        }
        const verified = verify(skill.name, pending.hash, { actor, note });
        results.push({ name: skill.name, hash: verified.revision.hash });
      } catch (e) {
        errors.push({ name, error: e.message });
      }
    }
    return { verified: results, errors };
  }

  function setEnabled(name, enabled) {
    return mutate((doc) => {
      const skill = findSkill(doc, text(name, 80));
      if (!skill) throw fail(`unknown skill: ${name}`, 404);
      skill.state = enabled ? (activeRevision(skill) ? 'verified' : 'unverified') : 'disabled';
      return { doc, value: { name: skill.name, state: skill.state } };
    });
  }

  function diff(name, hash) {
    const doc = load();
    const skill = findSkill(doc, text(name, 80));
    if (!skill) throw fail(`unknown skill: ${name}`, 404);
    const revision = findRevision(skill, hash);
    const index = skill.revisions.indexOf(revision);
    const previous = index > 0 ? skill.revisions[index - 1] : null;
    const before = previous ? safeRead(pointer(previous)) : '';
    const after = safeRead(pointer(revision));
    return unifiedDiff(before, after, `a/${skill.name}/SKILL.md`, `b/${skill.name}/${revision.hash}/SKILL.md`);
  }

  function safeRead(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  }

  function trust(source) {
    const value = text(source, 2000);
    if (!value) throw fail('source is required');
    return mutate((doc) => {
      if (!doc.trustedSources.includes(value)) doc.trustedSources.push(value);
      for (const skill of doc.skills) {
        if (skill.source !== value) continue;
        skill.trustedSource = true;
        const latest = latestRevision(skill);
        if (latest && latest.state === 'unverified') {
          latest.state = 'verified';
          latest.reviewedBy = 'trusted-source';
          latest.reviewNote = 'trusted source';
          latest.reviewedAt = new Date().toISOString();
          if (skill.state !== 'disabled') skill.state = 'verified';
        }
      }
      return { doc, value: { source: value, trusted: true } };
    });
  }

  function untrust(source) {
    const value = text(source, 2000);
    if (!value) throw fail('source is required');
    return mutate((doc) => {
      doc.trustedSources = doc.trustedSources.filter((s) => s !== value);
      for (const skill of doc.skills) {
        if (skill.source === value) skill.trustedSource = false;
      }
      return { doc, value: { source: value, trusted: false } };
    });
  }

  function tasksFile(cwd = process.cwd()) {
    return path.resolve(process.env.ROOSTR_TASKS_FILE || path.join(cwd, TASK_FILE));
  }

  function readTasks() {
    const file = tasksFile();
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw fail(`task list not found: ${file}`, 404);
    }
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tasks)) throw fail('invalid tasks.json');
    return { file, raw };
  }

  function pendingTasks() {
    try {
      const { raw } = readTasks();
      return raw.tasks
        .filter((t) => t && typeof t.id === 'string' && t.status === 'pending')
        .map((t) => ({ id: t.id, title: text(t.title, 200), kind: text(t.kind, 40), skills: Array.isArray(t.skills) ? t.skills : [] }));
    } catch {
      return [];
    }
  }

  function usedBy() {
    const map = {};
    try {
      const { raw } = readTasks();
      for (const t of raw.tasks) {
        for (const name of Array.isArray(t && t.skills) ? t.skills : []) {
          if (!map[name]) map[name] = [];
          if (t.id) map[name].push(t.id);
        }
      }
    } catch {}
    return map;
  }

  function attach(name, taskId, opts = {}) {
    const doc = load();
    const skill = findSkill(doc, text(name, 80));
    if (!skill) throw fail(`unknown skill: ${name}`, 404);
    const active = activeRevision(skill);
    const latest = latestRevision(skill);
    if (!active && !opts.allowUnverified) throw fail(`skill ${name} has no verified revision`);
    if (latest && latest.state === 'unverified' && !opts.allowUnverified) {
      throw fail(`skill ${name} has an unverified revision; verify it or attach with the unverified override`);
    }
    const { file, raw } = readTasks();
    const task = raw.tasks.find((t) => t && t.id === text(taskId, 120));
    if (!task) throw fail(`unknown task: ${taskId}`, 404);
    const skills = Array.isArray(task.skills) ? task.skills.slice() : [];
    if (!skills.includes(skill.name)) {
      if (skills.length >= 3) throw fail('a task accepts at most 3 skills');
      skills.push(skill.name);
    }
    task.skills = skills;
    fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    return { taskId: task.id, skills, state: skill.state };
  }

  function dryRun(taskId) {
    const doc = load();
    const { raw } = readTasks();
    const task = raw.tasks.find((t) => t && t.id === text(taskId, 120));
    if (!task) throw fail(`unknown task: ${taskId}`, 404);
    const names = Array.isArray(task.skills) ? task.skills.slice(0, 3) : [];
    const lines = [];
    const unverified = [];
    for (const name of names) {
      const skill = findSkill(doc, name);
      const active = activeRevision(skill);
      const rev = active || latestRevision(skill);
      if (!rev) continue;
      lines.push(`Skills: read ${pointer(rev)} for ${name}`);
      if (!active) unverified.push(name);
    }
    return { taskId: task.id, lines, unverified };
  }

  return {
    libraryFile: resolvedLibraryFile,
    complianceFile: resolvedComplianceFile,
    skillsRoot: resolvedSkillsRoot,
    load,
    ensureSeeded,
    importSkill,
    parseImportSpec,
    list: listSkills,
    recordCompliance,
    skillLiftStats,
    complianceSummary,
    queue,
    verify,
    verifyBulk,
    disable: (name) => setEnabled(name, false),
    enable: (name) => setEnabled(name, true),
    diff,
    trust,
    untrust,
    attach,
    dryRun,
    pendingTasks,
    usedBy,
    activeRevision,
    latestRevision,
    pointer,
  };
}

// ------------------------------------------------------------------ unified diff
// A small LCS diff; skills usually fit inside the byte gate so the quadratic
// table is tiny. Output follows the `diff -u` shape so a reviewer sees hunks.
function unifiedDiff(before, after, oldLabel, newLabel, context = 3) {
  const a = String(before).split('\n');
  const b = String(after).split('\n');
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push([' ', a[i]]); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a[i]]); i += 1; }
    else { ops.push(['+', b[j]]); j += 1; }
  }
  while (i < n) { ops.push(['-', a[i]]); i += 1; }
  while (j < m) { ops.push(['+', b[j]]); j += 1; }

  const firstChange = ops.findIndex((op) => op[0] !== ' ');
  if (firstChange === -1) return '';
  const hunks = [];
  let k = firstChange;
  while (k < ops.length) {
    let end = k;
    while (end < ops.length && ops[end][0] === ' ') end += 1;
    const start = Math.max(0, k - context);
    let stop = Math.min(ops.length, end + context);
    // Merge a following hunk when the gap is within twice the context.
    let probe = stop;
    while (probe < ops.length) {
      let next = probe;
      while (next < ops.length && ops[next][0] === ' ') next += 1;
      if (next >= ops.length) break;
      if (next - probe <= context * 2) {
        let e = next;
        while (e < ops.length && ops[e][0] === ' ') e += 1;
        stop = Math.min(ops.length, e + context);
        probe = stop;
      } else break;
    }
    hunks.push([start, stop]);
    k = stop;
  }

  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  let oldLine = 1;
  let newLine = 1;
  let cursor = 0;
  for (const [start, stop] of hunks) {
    while (cursor < start) {
      if (ops[cursor][0] === ' ') { oldLine += 1; newLine += 1; }
      else if (ops[cursor][0] === '-') oldLine += 1;
      else newLine += 1;
      cursor += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body = [];
    for (let p = start; p < stop; p += 1) {
      const [type, line] = ops[p];
      body.push(`${type}${line}`);
      if (type === ' ' || type === '-') oldCount += 1;
      if (type === ' ' || type === '+') newCount += 1;
    }
    out.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`);
    out.push(...body);
    oldLine += oldCount;
    newLine += newCount;
    cursor = stop;
  }
  return out.join('\n');
}

// ------------------------------------------------------------------------ CLI

const defaultLibrary = createLibrary();

function pair(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--note' || arg === '--actor' || arg === '--subdir' || arg === '--max-bytes') {
      flags[arg.slice(2)] = args[i + 1] === undefined ? '' : args[i + 1];
      i += 1;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--replace') {
      flags.replace = true;
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printList(items, stdout) {
  if (!items.length) {
    stdout.write('no skills in the library\n');
    return;
  }
  for (const s of items) {
    const hash = s.latest ? s.latest.hash.slice(0, 10) : '-';
    stdout.write(`${s.name.padEnd(24)} ${s.state.padEnd(10)} ${hash}  ${s.source}\n`);
  }
}

function printQueue(items, stdout) {
  if (!items.length) {
    stdout.write('review queue is empty\n');
    return;
  }
  for (const item of items) {
    stdout.write(`${item.name} ${item.hash.slice(0, 10)} ${item.bytes}b  ${item.source}\n`);
  }
}

function main(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const lib = deps.library || defaultLibrary;
  const sub = argv[0] || 'list';
  if (argv.includes('-h') || argv.includes('--help')) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const { flags, positional } = pair(argv.slice(1));
  if (sub === 'index') return require('./skills-index').main(argv, deps);
  if (sub === 'recommend') return require('./skills-index').main(argv, deps);
  if (sub === 'lint') return require('./skills-index').main(argv, deps);
  try {
    if (sub === 'import') {
      const value = lib.importSkill(positional[0], {
        subdir: positional[1] || flags.subdir,
        actor: flags.actor || 'cli',
        maxBytes: flags['max-bytes'],
        replace: Boolean(flags.replace),
      });
      if (value && typeof value.then === 'function') {
        return value.then((out) => {
          if (flags.json) {
            stdout.write(JSON.stringify({ name: out.skill.name, hash: out.revision.hash, state: out.skill.state }, null, 2) + '\n');
          } else {
            stdout.write(`${out.skill.name} ${out.revision.hash} ${out.skill.state}${out.existing ? ' (already imported)' : ''}\n`);
          }
          return 0;
        }, (e) => {
          stderr.write(`roostr skills: ${e.message}\n`);
          return e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409 ? 1 : 1;
        });
      }
    }
    if (sub === 'queue') {
      const items = lib.queue();
      if (flags.json) stdout.write(JSON.stringify({ items }, null, 2) + '\n');
      else printQueue(items, stdout);
      return 0;
    }
    if (sub === 'verify') {
      const actor = flags.actor || process.env.ROOSTR_ACTOR || 'cli';
      if (argv.includes('--all')) {
        const names = positional;
        if (!names.length) throw fail('verify --all needs at least one name');
        const out = lib.verifyBulk(names, { note: flags.note || '', actor });
        for (const v of out.verified) stdout.write(`verified ${v.name} ${v.hash}\n`);
        for (const e of out.errors) stderr.write(`failed ${e.name}: ${e.error}\n`);
        return out.errors.length ? 1 : 0;
      }
      const out = lib.verify(positional[0], positional[1], { note: flags.note || '', actor });
      if (flags.json) stdout.write(JSON.stringify({ name: out.name, hash: out.revision.hash, state: 'verified' }, null, 2) + '\n');
      else stdout.write(`verified ${out.name} ${out.revision.hash} by ${actor}\n`);
      return 0;
    }
    if (sub === 'disable' || sub === 'enable') {
      const out = lib[sub](positional[0]);
      stdout.write(`${out.name} ${out.state}\n`);
      return 0;
    }
    if (sub === 'diff') {
      const out = lib.diff(positional[0], positional[1]);
      stdout.write(out ? `${out}\n` : '(no changes)\n');
      return 0;
    }
    if (sub === 'trust' || sub === 'untrust') {
      const out = lib[sub](positional[0]);
      stdout.write(`${out.source} ${out.trusted ? 'trusted' : 'untrusted'}\n`);
      return 0;
    }
    if (sub === 'dry-run') {
      const out = lib.dryRun(positional[0]);
      if (flags.json) stdout.write(JSON.stringify(out, null, 2) + '\n');
      else stdout.write(`${out.lines.length ? out.lines.join('\n') : 'no skills attached'}\n`);
      return 0;
    }
    if (sub === 'list') {
      const items = lib.list();
      if (flags.json) stdout.write(JSON.stringify({ skills: items }, null, 2) + '\n');
      else printList(items, stdout);
      return 0;
    }
  } catch (e) {
    stderr.write(`roostr skills: ${e.message}\n`);
    return 1;
  }
  stderr.write(`roostr skills: unknown subcommand ${sub}\n${USAGE}\n`);
  return 2;
}

module.exports = {
  USAGE,
  MAX_BYTES,
  HARD_MAX_BYTES,
  REPO_SKILLS,
  createLibrary,
  unifiedDiff,
  main,
  defaultLibrary,
};
